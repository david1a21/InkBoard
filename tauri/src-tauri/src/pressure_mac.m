/*
 * InkBoard macOS 原生压感监听（WKWebView 对部分数位板不通过 Pointer Events 给压力）
 *
 * 用 AppKit 本地事件监听器在事件进入 NSWindow / WKWebView 前读 NSEvent.pressure，
 * 再通过 Rust 回调转发给页面。监听器不修改、不吞事件，处理完原样 return event。
 *
 * 关键兼容点：
 *   - 真正的 tablet point 事件直接读 pressure；
 *   - 有些驱动把笔报成 leftMouseDragged，但 subtype 仍是 TabletPoint；
 *   - proximity 进入/离开时维护笔状态，避免把普通鼠标恒为 1 的 pressure 当成压感。
 */
#import <AppKit/AppKit.h>
#include <stdbool.h>

extern void inkboard_pressure_cb(float value, double x, double y);
extern void inkboard_pen_proximity_cb(int active);

static id _monitor = nil;
static bool _penNear = false;

static bool ib_is_tablet_point(NSEvent *e) {
    if (e.type == NSEventTypeTabletPoint) return true;
    if (e.subtype == NSEventSubtypeTabletPoint) return true;
    return false;
}

static bool ib_is_pen_device(NSEvent *e) {
    if (ib_is_tablet_point(e)) return true;
    /* 笔在感应区内时，部分驱动会把拖拽降级成普通鼠标事件；proximity 状态兜底。 */
    return _penNear && (e.type == NSEventTypeLeftMouseDown ||
                        e.type == NSEventTypeLeftMouseDragged ||
                        e.type == NSEventTypeLeftMouseUp);
}

void inkboard_install_pressure_monitor(void) {
    if (_monitor) return;
    @autoreleasepool {
        NSEventMask mask = NSEventMaskLeftMouseDown |
                           NSEventMaskLeftMouseUp |
                           NSEventMaskLeftMouseDragged |
                           NSEventMaskTabletPoint |
                           NSEventMaskTabletProximity;
        _monitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                        handler:^NSEvent *(NSEvent *event) {
            @try {
                if (event.type == NSEventTypeTabletProximity ||
                    event.subtype == NSEventSubtypeTabletProximity) {
                    NSPointingDeviceType dev = event.pointingDeviceType;
                    bool isPenKind = (dev == NSPointingDeviceTypePen ||
                                      dev == NSPointingDeviceTypeEraser);
                    /* 离开感应区时 pointingDeviceType 可能仍报告 Pen，
                       必须结合 enteringProximity，否则会永久误判成笔。 */
                    _penNear = isPenKind && event.enteringProximity;
                    inkboard_pen_proximity_cb(_penNear ? 1 : 0);
                } else if (ib_is_pen_device(event)) {
                    /* 抬笔事件 pressure 可能为 0，也照常送，JS 会映射成最小起笔压力。 */
                    float pressure = event.pressure;
                    if (pressure >= 0.0f && pressure <= 2.0f) {
                        NSPoint loc = event.locationInWindow;
                        inkboard_pressure_cb(pressure, (double)loc.x, (double)loc.y);
                    }
                }
            } @catch (NSException *ex) {
                (void)ex;
            }
            return event;
        }];
    }
}

int inkboard_pressure_available(void) {
    return _monitor != nil ? 1 : 0;
}

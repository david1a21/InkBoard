/*
 * InkBoard macOS 原生压感监听（WKWebView 本身不把数位板压力交给 Pointer Events）
 *
 * 用 AppKit 的本地事件监听器（addLocalMonitorForEventsMatchingMask）在事件进入
 * NSWindow / WKWebView 之前读一次 NSEvent.pressure，再通过 Rust 回调转发给页面。
 * 根据 NSEvent.h：
 *   - pressure 对所有 mouse down/up/drag 事件有效；对 NSEventTypeTabletPoint 也有效
 *   - 数位板产生的鼠标事件 subtype == NSEventSubtypeTabletPoint，带 deviceID / absoluteX/Y
 *   - NSEventTypeTabletProximity 能提前告知当前是笔还是橡皮（悬停阶段就能知道）
 * 监听器不修改也不吞事件：处理完原样 return event。
 */
#import <AppKit/AppKit.h>
#include <stdbool.h>

extern void inkboard_pressure_cb(float value, double x, double y);
extern void inkboard_pen_proximity_cb(int active);

static id _monitor = nil;

static bool ib_is_tablet_point(NSEvent *e) {
    if (e.type == NSEventTypeTabletPoint) return true;
    if (e.subtype == NSEventSubtypeTabletPoint) return true;
    return false;
}

void inkboard_install_pressure_monitor(void) {
    if (_monitor) return;
    @autoreleasepool {
        NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp | NSEventMaskLeftMouseDragged |
                           NSEventMaskRightMouseDown | NSEventMaskRightMouseUp | NSEventMaskRightMouseDragged |
                           NSEventMaskOtherMouseDown | NSEventMaskOtherMouseUp | NSEventMaskOtherMouseDragged |
                           NSEventMaskTabletPoint | NSEventMaskTabletProximity;
        _monitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask handler:^NSEvent *(NSEvent *event) {
            @try {
                if (event.type == NSEventTypeTabletProximity ||
                    event.subtype == NSEventSubtypeTabletProximity) {
                    NSPointingDeviceType dev = event.pointingDeviceType;
                    inkboard_pen_proximity_cb(dev == NSPointingDeviceTypePen ||
                                              dev == NSPointingDeviceTypeEraser);
                } else if (ib_is_tablet_point(event)) {
                    NSPoint loc = event.locationInWindow;
                    inkboard_pressure_cb((float)event.pressure, (double)loc.x, (double)loc.y);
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

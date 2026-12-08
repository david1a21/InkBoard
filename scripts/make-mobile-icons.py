#!/usr/bin/env python3
"""InkBoard 手机端图标生成（android mipmap + iOS AppIcon）

    python3 scripts/make-mobile-icons.py

源图：build/icon.png（1024×1024，深色圆角底 + 白色手写笔触）
- iOS：图标必须不透明，把内部方形区域放大铺满整幅
- Android：adaptive icon 需要「透明前景 + 纯色背景」，前景取白色笔触的亮度做 alpha
"""
import os
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'build', 'icon.png')
ANDROID_RES = os.path.join(ROOT, 'apps', 'mobile', 'android', 'app', 'src', 'main', 'res')
IOS_ICON = os.path.join(ROOT, 'apps', 'mobile', 'ios', 'App', 'App', 'Assets.xcassets', 'AppIcon.appiconset')

BG = (27, 32, 41)          # #1B2029 与桌面端图标底色一致
DENSITIES = {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}


def flat_square(im, inset=104):
    """裁掉圆角外圈再放大铺满，得到不透明方图"""
    w, h = im.size
    inner = im.crop((inset, inset, w - inset, h - inset)).convert('RGB')
    return inner.resize((w, h), Image.LANCZOS)


def ink_alpha(im):
    """把白笔触抠成透明底（用亮度当 alpha）"""
    im = im.convert('RGB')
    w, h = im.size
    out = Image.new('RGBA', (w, h), (255, 255, 255, 0))
    src = im.load()
    dst = out.load()
    for y in range(h):
        for x in range(w):
            r, g, b = src[x, y]
            lum = max(r, g, b)
            a = int(max(0, min(255, (lum - 42) * 255 / 200)))
            if a:
                dst[x, y] = (255, 255, 255, a)
    return out


def make_round(im):
    from PIL import ImageDraw
    w, h = im.size
    mask = Image.new('L', (w, h), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, w - 1, h - 1), fill=255)
    out = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    out.paste(im, (0, 0), mask)
    return out


def main():
    src = Image.open(SRC)
    flat = flat_square(src)

    # ---- iOS ----
    os.makedirs(IOS_ICON, exist_ok=True)
    flat.resize((1024, 1024), Image.LANCZOS).save(os.path.join(IOS_ICON, 'AppIcon-512@2x.png'))
    print('iOS 1024 ✓')

    # ---- Android ----
    ink = ink_alpha(flat_square(src, inset=150))   # 只留笔触
    for name, size in DENSITIES.items():
        d = os.path.join(ANDROID_RES, 'mipmap-' + name)
        os.makedirs(d, exist_ok=True)
        full = flat.resize((size, size), Image.LANCZOS)
        full.save(os.path.join(d, 'ic_launcher.png'))
        make_round(full).save(os.path.join(d, 'ic_launcher_round.png'))

        # 前景：内容缩到 62% 居中（adaptive icon 安全区）
        fsz = int(size * 1.5)                        # 108dp 画布里前景是 108dp
        fg = Image.new('RGBA', (fsz, fsz), (0, 0, 0, 0))
        inner = int(fsz * 0.62)
        fg.paste(ink.resize((inner, inner), Image.LANCZOS), ((fsz - inner) // 2, (fsz - inner) // 2), ink.resize((inner, inner), Image.LANCZOS))
        fg.save(os.path.join(d, 'ic_launcher_foreground.png'))
    print('android mipmap ✓')

    # 背景色
    bgxml = os.path.join(ANDROID_RES, 'values', 'ic_launcher_background.xml')
    with open(bgxml, 'w') as f:
        f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
                '    <color name="ic_launcher_background">#%02X%02X%02X</color>\n</resources>\n' % BG)
    print('adaptive 背景色 ✓')


if __name__ == '__main__':
    main()
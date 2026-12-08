#!/usr/bin/env bash
# 在非 macOS 机器上组装可运行的 macOS .app 并打成 zip。
# 原理：直接复用 Electron 官方的 darwin 发行包（其二进制自带签名，不做改动），
#      只替换 Resources/app.asar、改写 Info.plist、补一个 icon.icns，然后再签名封包之外不做任何事。
# 产物：release/InkBoard-<version>-mac-<arch>.zip（未签名/未公证，首次打开需去隔离属性）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ELECTRON_VERSION="$(node -p "require('./node_modules/electron/package.json').version")"
VERSION="$(node -p "require('./package.json').version")"
ARCH="${1:-arm64}"          # arm64 | x64
WORK="/tmp/inkboard-mac-$ARCH"
APP="$WORK/electron/InkBoard.app"
OUT="$ROOT/release"
ZIPNAME="InkBoard-$VERSION-mac-$ARCH.zip"

echo "==> Electron $ELECTRON_VERSION / darwin-$ARCH"
rm -rf "$WORK"; mkdir -p "$WORK" "$OUT"

CACHE="/tmp/electron-darwin-$ELECTRON_VERSION-$ARCH.zip"
if [ ! -f "$CACHE" ]; then
  curl -fL --retry 3 -o "$CACHE" \
    "https://github.com/electron/electron/releases/download/v$ELECTRON_VERSION/electron-v$ELECTRON_VERSION-darwin-$ARCH.zip"
fi
unzip -q "$CACHE" -d "$WORK/electron"

# 1) 应用包骨架
mv "$WORK/electron/Electron.app" "$APP"
mkdir -p "$APP/Contents/MacOS"
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/InkBoard"
rm -f "$APP/Contents/Resources/default_app.asar"

# 2) 打进 app.asar（与 package.json 的 build.files 保持一致）
rm -f "$WORK/app.asar"
npx --no-install asar pack . "$WORK/app.asar" \
  --unpack "**/*.node" >/dev/null 2>&1 || npx --no-install asar pack . "$WORK/app.asar" >/dev/null
# asar pack 会带上整个仓库，这里改为白名单重建，避免把 node_modules/release 塞进去
rm -rf "$WORK/stage"; mkdir -p "$WORK/stage"
cp main.js preload.js package.json "$WORK/stage/"
cp -R src vendor "$WORK/stage/"
mkdir -p "$WORK/stage/build" && cp build/icon.png "$WORK/stage/build/"
rm -f "$WORK/app.asar"
npx --no-install asar pack "$WORK/stage" "$WORK/app.asar" >/dev/null
cp "$WORK/app.asar" "$APP/Contents/Resources/app.asar"

# 3) icon.icns（ic07/ic08/ic09/ic10 四档，PNG 载荷）
python3 - "$ROOT/build/icon.png" "$APP/Contents/Resources/icon.icns" <<'PY'
import struct, sys, subprocess, tempfile, os
src, dst = sys.argv[1], sys.argv[2]
entries = []
for typ, size in (("ic07", 128), ("ic08", 256), ("ic09", 512), ("ic10", 1024)):
    tmp = tempfile.mktemp(suffix=".png")
    subprocess.run(["convert", src, "-resize", f"{size}x{size}", "-strip", tmp], check=True)
    data = open(tmp, "rb").read()
    entries.append(typ.encode() + struct.pack(">I", len(data) + 8) + data)
    os.unlink(tmp)
body = b"".join(entries)
open(dst, "wb").write(b"icns" + struct.pack(">I", len(body) + 8) + body)
print("icns bytes:", len(body) + 8)
PY

# 4) Info.plist
python3 - "$APP/Contents/Info.plist" "$VERSION" <<'PY'
import plistlib, sys
path, version = sys.argv[1], sys.argv[2]
with open(path, "rb") as f:
    p = plistlib.load(f)
p.update({
    "CFBundleName": "InkBoard",
    "CFBundleDisplayName": "InkBoard",
    "CFBundleExecutable": "InkBoard",
    "CFBundleIdentifier": "app.inkboard.notes",
    "CFBundleIconFile": "icon.icns",
    "CFBundleShortVersionString": version,
    "CFBundleVersion": version,
    "CFBundleInfoDictionaryVersion": "6.0",
    "LSApplicationCategoryType": "public.app-category.productivity",
    "LSMinimumSystemVersion": "10.15.0",
    "NSHighResolutionCapable": True,
    "NSSupportsAutomaticGraphicsSwitching": True,
    "NSHumanReadableCopyright": "MIT Licensed",
})
for k in ("CFBundleIconName", "NSRequiresAquaSystemAppearance"):
    p.pop(k, None)
with open(path, "wb") as f:
    plistlib.dump(p, f)
print("plist ok:", p["CFBundleExecutable"], p["CFBundleIdentifier"])
PY

# 5) 打包 zip（保留符号链接与可执行位）
rm -f "$OUT/$ZIPNAME"
( cd "$WORK/electron" && zip -qry "$OUT/$ZIPNAME" InkBoard.app )

echo "==> $OUT/$ZIPNAME"
ls -lh "$OUT/$ZIPNAME"
echo "==> 结构检查"
unzip -l "$OUT/$ZIPNAME" | grep -E "MacOS/InkBoard$|Resources/app.asar$|Resources/icon.icns$|Info.plist$" || true
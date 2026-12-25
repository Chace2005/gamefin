#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DIR="${ROOT_DIR}/dist-appimage"
APPDIR="${BUILD_DIR}/GameFinDuo.AppDir"
OUT_APPIMAGE="${BUILD_DIR}/GameFin-Duo-x86_64.AppImage"

rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/share/gamefin/launcher" "$APPDIR/usr/share/gamefin/client" "$BUILD_DIR"

echo "1. Bundling portable Node.js binary..."
NODE_PATH="$(which node)"
cp -L "$NODE_PATH" "$APPDIR/usr/bin/node"
chmod +x "$APPDIR/usr/bin/node"

echo "2. Copying GameFin Duo launcher & client..."
cp "$ROOT_DIR/launcher/gamefin-launcher.mjs" "$APPDIR/usr/share/gamefin/launcher/"
cp "$ROOT_DIR/client/"*.mjs "$APPDIR/usr/share/gamefin/client/"
cp "$ROOT_DIR/client/package.json" "$APPDIR/usr/share/gamefin/client/"
cp -r "$ROOT_DIR/client/node_modules" "$APPDIR/usr/share/gamefin/client/"
mkdir -p "$APPDIR/usr/share/gamefin/appimage"
cp "$ROOT_DIR/appimage/gamefin-duo.png" "$APPDIR/usr/share/gamefin/appimage/gamefin-duo.png"

echo "3. Copying AppRun, desktop entry, and icon..."
cp "$ROOT_DIR/appimage/AppRun" "$APPDIR/AppRun"
chmod +x "$APPDIR/AppRun"
cp "$ROOT_DIR/appimage/gamefin-duo.desktop" "$APPDIR/gamefin-duo.desktop"
cp "$ROOT_DIR/appimage/gamefin-duo.png" "$APPDIR/gamefin-duo.png"
cp "$ROOT_DIR/appimage/gamefin-duo.png" "$APPDIR/.DirIcon"

echo "4. Fetching appimagetool if not present..."
TOOL="${BUILD_DIR}/appimagetool-x86_64.AppImage"
if [ ! -f "$TOOL" ]; then
  curl -fsSL -o "$TOOL" "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage"
  chmod +x "$TOOL"
fi

echo "5. Building AppImage (with Gear Lever / AppImageUpdate zsync metadata)..."
UPDATE_INFO="gh-releases-zsync|Chace2005|gamefin|latest|GameFin-Duo-*x86_64.AppImage.zsync"
(
  cd "$BUILD_DIR"
  ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$TOOL" -u "$UPDATE_INFO" "$APPDIR" "$OUT_APPIMAGE"
)
chmod +x "$OUT_APPIMAGE"
ls -lh "$OUT_APPIMAGE" "${OUT_APPIMAGE}.zsync" 2>/dev/null || ls -lh "$OUT_APPIMAGE"
echo "✓ Built: $OUT_APPIMAGE"

#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-macos-app.sh only runs on macOS." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
STUDIO_NEXT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd "$STUDIO_NEXT_ROOT/.." && pwd -P)"

OPEN_APP=0
INSTALL_APP=0
OUT_BUNDLE="$STUDIO_NEXT_ROOT/dist/DataClinic Next.app"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --open) OPEN_APP=1; shift ;;
    --install) INSTALL_APP=1; shift ;;
    --no-install) INSTALL_APP=0; shift ;;
    *) shift ;;
  esac
done

TMP_DIR="$(mktemp -d "/tmp/dataclinic-next-app.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

ICONSET_DIR="$TMP_DIR/AppIcon.iconset"
ICNS_PATH="$TMP_DIR/AppIcon.icns"
BIN_PATH="$TMP_DIR/DataClinicNext"
STAGE_BUNDLE="$TMP_DIR/DataClinic Next.app"
ARCH="$(uname -m)"
SWIFT_TARGET="${ARCH}-apple-macosx12.0"

LOGO_SOURCE="$REPO_ROOT/docs/showcase/media/logo-512-gallery.png"
FALLBACK_ICNS="$TMP_DIR/AppIcon-fallback.icns"
if [[ -f "$REPO_ROOT/desktop/macos/gen-icon.swift" ]]; then
  if [[ -f "$LOGO_SOURCE" ]]; then
    swift "$REPO_ROOT/desktop/macos/gen-icon.swift" "$ICONSET_DIR" "$LOGO_SOURCE" "$FALLBACK_ICNS"
  else
    swift "$REPO_ROOT/desktop/macos/gen-icon.swift" "$ICONSET_DIR" "" "$FALLBACK_ICNS"
  fi
  if ! iconutil -c icns "$ICONSET_DIR" -o "$ICNS_PATH" >/dev/null 2>&1; then
    cp "$FALLBACK_ICNS" "$ICNS_PATH"
  fi
fi

swiftc -O \
  -target "$SWIFT_TARGET" \
  -framework Cocoa \
  -framework WebKit \
  "$STUDIO_NEXT_ROOT/desktop/macos/DataClinicNextApp.swift" \
  -o "$BIN_PATH"

mkdir -p "$STAGE_BUNDLE/Contents/MacOS" "$STAGE_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$STAGE_BUNDLE/Contents/MacOS/DataClinicNext"
chmod +x "$STAGE_BUNDLE/Contents/MacOS/DataClinicNext"
if [[ -f "$ICNS_PATH" ]]; then
  cp "$ICNS_PATH" "$STAGE_BUNDLE/Contents/Resources/AppIcon.icns"
fi

cat > "$STAGE_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>DataClinic Next</string>
  <key>CFBundleExecutable</key>
  <string>DataClinicNext</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>io.dataclinic.studio.next</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>DataClinic Next</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.4.0</string>
  <key>CFBundleVersion</key>
  <string>0.4.0</string>
  <key>DataClinicStudioNextRoot</key>
  <string>${STUDIO_NEXT_ROOT}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

mkdir -p "$(dirname "$OUT_BUNDLE")"
rm -rf "$OUT_BUNDLE"
mv "$STAGE_BUNDLE" "$OUT_BUNDLE"

codesign --force --deep --sign - "$OUT_BUNDLE" >/dev/null 2>&1
codesign --verify --deep --strict "$OUT_BUNDLE"
touch "$OUT_BUNDLE"

echo "Built macOS desktop app: $OUT_BUNDLE"

LAUNCH_TARGET="$OUT_BUNDLE"
if [[ "$INSTALL_APP" -eq 1 ]]; then
  TARGET_DIR="/Applications"
  if [[ ! -w "$TARGET_DIR" ]]; then
    TARGET_DIR="$HOME/Applications"
    mkdir -p "$TARGET_DIR"
  fi
  rm -rf "$TARGET_DIR/DataClinic Next.app"
  ditto "$OUT_BUNDLE" "$TARGET_DIR/DataClinic Next.app"
  codesign --verify --deep --strict "$TARGET_DIR/DataClinic Next.app"
  LAUNCH_TARGET="$TARGET_DIR/DataClinic Next.app"
  echo "Installed macOS desktop app: $LAUNCH_TARGET"
fi

if [[ "$OPEN_APP" -eq 1 ]]; then
  open "$LAUNCH_TARGET"
fi

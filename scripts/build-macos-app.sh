#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '%s\n' "scripts/build-macos-app.sh only runs on macOS (Darwin)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"

OPEN_APP=0
OUT_PATH="$REPO_ROOT/dist/DataClinic.app"

usage() {
  cat <<'EOF'
Usage: bash scripts/build-macos-app.sh [--out <path>] [--open]

Options:
  --out <path>   Output .app bundle path or parent directory (default: dist/DataClinic.app)
  --open         Launch the built DataClinic.app after signing
  -h, --help     Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --open)
      OPEN_APP=1
      shift
      ;;
    --out)
      if [[ $# -lt 2 ]]; then
        printf '%s\n' "Missing value for --out" >&2
        exit 2
      fi
      OUT_PATH="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf '%s\n' "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

for tool in swift swiftc iconutil codesign; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf '%s\n' "Required macOS tool not found: $tool (install Xcode Command Line Tools)." >&2
    exit 1
  fi
done

if [[ "$OUT_PATH" != *.app ]]; then
  OUT_PATH="${OUT_PATH%/}/DataClinic.app"
fi

# Resolve output path to an absolute path even if parent directories do not exist yet.
OUT_PARENT="$(dirname "$OUT_PATH")"
OUT_NAME="$(basename "$OUT_PATH")"
mkdir -p "$OUT_PARENT"
APP_BUNDLE="$(cd "$OUT_PARENT" && pwd -P)/$OUT_NAME"

# Stage temporary iconset & build artifacts in CRAFT_CACHE_ROOT when available.
if [[ -n "${CRAFT_CACHE_ROOT:-}" && -d "${CRAFT_CACHE_ROOT}" ]]; then
  CACHE_BASE="$CRAFT_CACHE_ROOT/DataClinic"
  mkdir -p "$CACHE_BASE"
  TMP_DIR="$(mktemp -d "$CACHE_BASE/desktop-build.XXXXXX")"
else
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dataclinic-desktop-build.XXXXXX")"
fi
trap 'rm -rf "$TMP_DIR"' EXIT

APP_VERSION="$(awk -F'"' '/"version"[[:space:]]*:/ { print $4; exit }' "$REPO_ROOT/package.json")"
APP_VERSION="${APP_VERSION:-0.3.0}"

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "$s"
}

ICONSET_DIR="$TMP_DIR/AppIcon.iconset"
ICNS_PATH="$TMP_DIR/AppIcon.icns"
BIN_PATH="$TMP_DIR/DataClinic"
STAGE_BUNDLE="$TMP_DIR/DataClinic.app"

ARCH="$(uname -m)"
SWIFT_TARGET="${ARCH}-apple-macosx12.0"

swift "$REPO_ROOT/desktop/macos/gen-icon.swift" "$ICONSET_DIR"
iconutil -c icns "$ICONSET_DIR" -o "$ICNS_PATH"

swiftc -O \
  -target "$SWIFT_TARGET" \
  -framework Cocoa \
  -framework WebKit \
  "$REPO_ROOT/desktop/macos/DataClinicApp.swift" \
  -o "$BIN_PATH"

mkdir -p "$STAGE_BUNDLE/Contents/MacOS" "$STAGE_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$STAGE_BUNDLE/Contents/MacOS/DataClinic"
chmod +x "$STAGE_BUNDLE/Contents/MacOS/DataClinic"
cp "$ICNS_PATH" "$STAGE_BUNDLE/Contents/Resources/AppIcon.icns"

ESCAPED_ROOT="$(xml_escape "$REPO_ROOT")"
ESCAPED_VERSION="$(xml_escape "$APP_VERSION")"

cat > "$STAGE_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>DataClinic 数诊</string>
  <key>CFBundleExecutable</key>
  <string>DataClinic</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>io.dataclinic.studio</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>DataClinic</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${ESCAPED_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${ESCAPED_VERSION}</string>
  <key>DataClinicRepoRoot</key>
  <string>${ESCAPED_ROOT}</string>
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
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
</dict>
</plist>
EOF

rm -rf "$APP_BUNDLE"
mv "$STAGE_BUNDLE" "$APP_BUNDLE"

codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1
codesign --verify --deep --strict "$APP_BUNDLE"

printf '%s\n' "Built macOS desktop bundle: $APP_BUNDLE"

if [[ "$OPEN_APP" -eq 1 ]]; then
  open "$APP_BUNDLE"
fi

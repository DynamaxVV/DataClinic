#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '%s\n' "scripts/build-macos-app.sh only runs on macOS (Darwin)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"

OPEN_APP=0
CUSTOM_OUT=0
INSTALL_MODE="auto"
INSTALL_DIR=""
OUT_PATH=""
BUILD_NEXT=0

usage() {
  cat <<'EOF'
Usage: bash scripts/build-macos-app.sh [--out <path>] [--install | --no-install] [--install-dir <dir>] [--open]

Options:
  --next               Build DataClinic Next.app
  --out <path>          Output .app bundle path or parent directory (default: dist/DataClinic.app)
  --install             Install the built app into Applications
  --no-install          Skip installing into Applications (build only)
  --install-dir <dir>   Target Applications directory for install (default: /Applications, fallback ~/Applications)
  --open                Launch the built DataClinic.app after signing
  -h, --help            Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --next)
      BUILD_NEXT=1
      shift
      ;;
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
      CUSTOM_OUT=1
      shift 2
      ;;
    --install)
      INSTALL_MODE="yes"
      shift
      ;;
    --no-install)
      INSTALL_MODE="no"
      shift
      ;;
    --install-dir)
      if [[ $# -lt 2 ]]; then
        printf '%s\n' "Missing value for --install-dir" >&2
        exit 2
      fi
      INSTALL_DIR="$2"
      INSTALL_MODE="yes"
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

APP_NAME="DataClinic"
APP_DISPLAY_NAME="DataClinic 数诊"
APP_IDENTIFIER="io.dataclinic.studio"
APP_SOURCE="$REPO_ROOT/desktop/macos/DataClinicApp.swift"
APP_ROOT_KEY="DataClinicRepoRoot"
APP_ROOT_DIR="$REPO_ROOT"
DEFAULT_OUT_DIR="$REPO_ROOT/dist"

if [[ "$BUILD_NEXT" -eq 1 ]]; then
  APP_NAME="DataClinicNext"
  APP_DISPLAY_NAME="DataClinic Next"
  APP_IDENTIFIER="io.dataclinic.studio.next"
  APP_SOURCE="$REPO_ROOT/studio-next/desktop/macos/DataClinicNextApp.swift"
  APP_ROOT_KEY="DataClinicStudioNextRoot"
  APP_ROOT_DIR="$REPO_ROOT/studio-next"
  DEFAULT_OUT_DIR="$APP_ROOT_DIR/dist"
fi

DEFAULT_BUNDLE_NAME="$APP_DISPLAY_NAME.app"
if [[ "$BUILD_NEXT" -eq 0 ]]; then
  DEFAULT_BUNDLE_NAME="DataClinic.app"
fi
OUT_PATH="${OUT_PATH:-$DEFAULT_OUT_DIR/$DEFAULT_BUNDLE_NAME}"

for tool in swift swiftc iconutil codesign ditto; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf '%s\n' "Required macOS tool not found: $tool (install Xcode Command Line Tools)." >&2
    exit 1
  fi
done

if [[ "$OUT_PATH" != *.app ]]; then
  OUT_PATH="${OUT_PATH%/}/$DEFAULT_BUNDLE_NAME"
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
APP_VERSION="${APP_VERSION:-0.4.1}"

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
BIN_PATH="$TMP_DIR/$APP_NAME"
STAGE_BUNDLE="$TMP_DIR/$DEFAULT_BUNDLE_NAME"

ARCH="$(uname -m)"
SWIFT_TARGET="${ARCH}-apple-macosx12.0"

LOGO_SOURCE="$REPO_ROOT/docs/showcase/media/logo-512-gallery.png"
FALLBACK_ICNS="$TMP_DIR/AppIcon-fallback.icns"
if [[ -f "$LOGO_SOURCE" ]]; then
  swift "$REPO_ROOT/desktop/macos/gen-icon.swift" "$ICONSET_DIR" "$LOGO_SOURCE" "$FALLBACK_ICNS"
else
  swift "$REPO_ROOT/desktop/macos/gen-icon.swift" "$ICONSET_DIR" "" "$FALLBACK_ICNS"
fi
if ! iconutil -c icns "$ICONSET_DIR" -o "$ICNS_PATH" >/dev/null 2>&1; then
  cp "$FALLBACK_ICNS" "$ICNS_PATH"
fi

swiftc -O \
  -target "$SWIFT_TARGET" \
  -framework Cocoa \
  -framework WebKit \
  "$APP_SOURCE" \
  -o "$BIN_PATH"

mkdir -p "$STAGE_BUNDLE/Contents/MacOS" "$STAGE_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$STAGE_BUNDLE/Contents/MacOS/$APP_NAME"
chmod +x "$STAGE_BUNDLE/Contents/MacOS/$APP_NAME"
cp "$ICNS_PATH" "$STAGE_BUNDLE/Contents/Resources/AppIcon.icns"

ESCAPED_ROOT="$(xml_escape "$APP_ROOT_DIR")"
ESCAPED_VERSION="$(xml_escape "$APP_VERSION")"

cat > "$STAGE_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${APP_IDENTIFIER}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${DEFAULT_BUNDLE_NAME%.app}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${ESCAPED_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${ESCAPED_VERSION}</string>
  <key>${APP_ROOT_KEY}</key>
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
touch "$APP_BUNDLE"

printf '%s\n' "Built macOS desktop bundle: $APP_BUNDLE"

SHOULD_INSTALL=0
if [[ "$INSTALL_MODE" == "yes" ]] || [[ "$INSTALL_MODE" == "auto" && "$CUSTOM_OUT" -eq 0 ]]; then
  SHOULD_INSTALL=1
fi

LAUNCH_BUNDLE="$APP_BUNDLE"
if [[ "$SHOULD_INSTALL" -eq 1 ]]; then
  if [[ -z "$INSTALL_DIR" ]]; then
    if [[ -d "/Applications" && -w "/Applications" ]]; then
      INSTALL_DIR="/Applications"
    else
      INSTALL_DIR="$HOME/Applications"
      mkdir -p "$INSTALL_DIR"
    fi
  else
    mkdir -p "$INSTALL_DIR"
  fi

  INSTALL_DIR_ABS="$(cd "$INSTALL_DIR" && pwd -P)"
  INSTALL_BUNDLE="$INSTALL_DIR_ABS/$OUT_NAME"

  if [[ "$OUT_NAME" != *.app || "$INSTALL_BUNDLE" == "/" || "$INSTALL_BUNDLE" == "$INSTALL_DIR_ABS" ]]; then
    printf '%s\n' "Refusing unsafe install bundle path: $INSTALL_BUNDLE" >&2
    exit 1
  fi

  if [[ "$INSTALL_BUNDLE" != "$APP_BUNDLE" ]]; then
    rm -rf "$INSTALL_BUNDLE"
    ditto "$APP_BUNDLE" "$INSTALL_BUNDLE"
    codesign --verify --deep --strict "$INSTALL_BUNDLE"
    touch "$INSTALL_BUNDLE"
  fi
  LAUNCH_BUNDLE="$INSTALL_BUNDLE"
  printf '%s\n' "Installed macOS desktop bundle: $INSTALL_BUNDLE"
fi

if [[ "$OPEN_APP" -eq 1 ]]; then
  open "$LAUNCH_BUNDLE"
fi

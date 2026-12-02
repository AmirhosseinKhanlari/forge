#!/usr/bin/env bash
# Build Forge.app and install it to /Applications/Forge.app (or ~/Applications when /Applications isn't writable).
# The app keeps using this source tree's python/ (and .venv) via Resources/forge-home.json.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

npm run build
[ -f build/icon.icns ] || node scripts/make-icon.mjs
node -e 'require("fs").writeFileSync("build/forge-home.json", JSON.stringify({ root: process.argv[1] }, null, 2) + "\n")' "$ROOT"

rm -rf dist-app/mac-arm64
npx electron-builder --mac dir --arm64 --config electron-builder.yml

APP="dist-app/mac-arm64/Forge.app"
[ -d "$APP" ] || { echo "electron-builder did not produce $APP" >&2; exit 1; }
rm -f "$APP/Contents/Resources/default_app.asar"
# Sign the whole bundle. macOS remembers Screen Recording and Accessibility permission by the app's signature.
# An ad-hoc signature is a hash of each build, so every rebuild looked like a new app and lost those
# permissions. A stable identity ("Forge Local Signing", a self-signed certificate in the login keychain;
# override with FORGE_SIGN_IDENTITY) keeps the permission across rebuilds.
# codesign refuses Finder info and other extended attributes. A synced folder (iCloud Desktop) puts them back
# as soon as they're cleared, so sign a clean copy in a temporary folder outside it.
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/forge-sign.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT
STAGE="$STAGE_DIR/Forge.app"
ditto --norsrc --noextattr --noqtn "$APP" "$STAGE"
find "$STAGE" -exec xattr -c {} + 2>/dev/null || true
IDENTITY="${FORGE_SIGN_IDENTITY:-Forge Local Signing}"
if security find-identity -p codesigning 2>/dev/null | grep -q "\"$IDENTITY\""; then
  codesign --force --deep --sign "$IDENTITY" "$STAGE" >/dev/null 2>&1 || {
    echo "error: signing with '$IDENTITY' failed:" >&2
    codesign --force --deep --sign "$IDENTITY" "$STAGE" 2>&1 | tail -3 >&2
    exit 1
  }
  echo "Signed with '$IDENTITY' (permissions survive rebuilds)"
else
  codesign --force --deep --sign - "$STAGE" >/dev/null 2>&1 || echo "warning: ad-hoc signing failed; the app may still run" >&2
  echo "warning: no '$IDENTITY' certificate; signed ad-hoc, so macOS will ask for Screen Recording/Accessibility again after each rebuild" >&2
fi

if [ -w /Applications ]; then DEST="/Applications/Forge.app"; else DEST="$HOME/Applications/Forge.app"; mkdir -p "$HOME/Applications"; fi
OLD="$HOME/Applications/Forge.app"  # where earlier versions were installed
for running in "$DEST" "$OLD"; do
  if pgrep -f "$running/Contents/MacOS/Forge" >/dev/null 2>&1; then
    osascript -e 'quit app "Forge"' >/dev/null 2>&1 || true
    sleep 2
  fi
done
rm -rf "$DEST"
ditto --norsrc --noextattr --noqtn "$STAGE" "$DEST"
find "$DEST" -exec xattr -c {} + 2>/dev/null || true  # Finder/file-provider tags added on copy fail strict signature checks
codesign --verify --deep --strict "$DEST" 2>/dev/null || echo "warning: the installed app's signature does not verify" >&2
# one copy only: drop the old home-folder install once it isn't running
if [ "$DEST" != "$OLD" ] && [ -d "$OLD" ] && ! pgrep -f "$OLD/Contents/MacOS/Forge" >/dev/null 2>&1; then rm -rf "$OLD"; fi
echo ""
echo "Forge installed: $DEST"

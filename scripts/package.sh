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
# Ad-hoc sign the whole bundle so macOS accepts the modified Electron app on Apple silicon
# (extended attributes such as Finder info must be cleared first or codesign refuses).
find "$APP" -exec xattr -cs {} + 2>/dev/null || true
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || echo "warning: ad-hoc signing failed; the app may still run" >&2

if [ -w /Applications ]; then DEST="/Applications/Forge.app"; else DEST="$HOME/Applications/Forge.app"; mkdir -p "$HOME/Applications"; fi
OLD="$HOME/Applications/Forge.app"  # where earlier versions were installed
for running in "$DEST" "$OLD"; do
  if pgrep -f "$running/Contents/MacOS/Forge" >/dev/null 2>&1; then
    osascript -e 'quit app "Forge"' >/dev/null 2>&1 || true
    sleep 2
  fi
done
rm -rf "$DEST"
ditto "$APP" "$DEST"
# one copy only: drop the old home-folder install once it isn't running
if [ "$DEST" != "$OLD" ] && [ -d "$OLD" ] && ! pgrep -f "$OLD/Contents/MacOS/Forge" >/dev/null 2>&1; then rm -rf "$OLD"; fi
echo ""
echo "Forge installed: $DEST"

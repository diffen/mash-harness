#!/usr/bin/env bash
# Build the desktop app from a copy of the working tree, install it as
# ~/Applications/mash.app, and open it.
#
# The installed app contains its own copy of the mash Python code. Changes to
# this repository have no effect on it until you run this script again.
#
# Usage: scripts/copy_to_applications.sh [--skip-tests] [--no-open]
#   --skip-tests  Do not run the tests before the build.
#   --no-open     Do not open the app after the installation.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/snapshot.sh"

[ "$(uname)" = Darwin ] || fail "This script is for macOS. On Linux, run 'npm run desktop:build' in gui/."

TESTS=1
OPEN=1
for arg in "$@"; do
  case "$arg" in
    --skip-tests) TESTS=0 ;;
    --no-open) OPEN=0 ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) fail "Unknown option: $arg. See --help." ;;
  esac
done

APP="$HOME/Applications/mash.app"
DEST="$COPY_ROOT/app-build"

# The running app uses the files in its bundle. Do not replace them.
if pgrep -f "$APP/Contents/" >/dev/null; then
  fail "mash is open. Quit it (Command-Q), then run this script again. Mash saves the tasks; continue them in the new app."
fi

snapshot "$DEST"
# Mark both build paths. Cargo tracks this value when it compiles the desktop app.
export MASH_LOCAL_BUILD=1
if [ "$TESTS" = 1 ]; then
  check "$DEST" app
else
  say "Building the app"
  # beforeBuildCommand in gui/src-tauri/tauri.conf.json builds mash.pyz and the GUI.
  # Incremental release compilation speeds up local rebuilds without changing release CI builds.
  (cd "$DEST/gui" && CARGO_PROFILE_RELEASE_INCREMENTAL="${CARGO_PROFILE_RELEASE_INCREMENTAL:-true}" npm run --silent desktop:build -- --bundles app) || fail "The app build failed."
fi
BUILT="$DEST/gui/src-tauri/target/release/bundle/macos/mash.app"
[ -d "$BUILT" ] || fail "The build did not make $BUILT."

say "Installing $APP"
mkdir -p "$HOME/Applications"
rm -rf "$APP.new"
ditto "$BUILT" "$APP.new"
rm -rf "$APP"
mv "$APP.new" "$APP"
echo "Installed mash from $(source_description)."

if [ "$OPEN" = 1 ]; then
  say "Opening mash"
  open "$APP"
fi

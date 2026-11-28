# Shared functions for run_dev_copy.sh and copy_to_applications.sh.
# Source this file. Do not run it.
#
# The scripts build and run mash from a copy of the working tree. Agents that
# work on this repository can then change files without effect on the app
# that runs them.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The copies stay between runs, so later runs reuse node_modules and the
# compiled Rust code. Set MASH_COPY_ROOT to use another folder.
COPY_ROOT="${MASH_COPY_ROOT:-$HOME/Library/Caches/mash}"

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }

# Show which source the copy contains.
source_description() {
  local commit
  commit="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  if [ -n "$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null)" ]; then
    echo "commit $commit with uncommitted changes"
  else
    echo "commit $commit"
  fi
}

# Copy the working tree to $1. Keep its node_modules and Rust build output.
snapshot() {
  local dest="$1"
  say "Copying the working tree ($(source_description)) to $dest"
  mkdir -p "$dest"
  # --delete does not remove excluded paths, so node_modules and target stay.
  rsync -a --delete \
    --exclude .git --exclude node_modules --exclude target --exclude __pycache__ --exclude .DS_Store \
    --exclude /.mash --exclude /gui/dist --exclude /gui/src-tauri/gen --exclude /gui/src-tauri/resources \
    "$REPO_ROOT/" "$dest/"

  # On the first run, clone the dependencies and the compiled Rust code from
  # the repository. On APFS, cp -c makes clones that use no extra disk space.
  if [ ! -d "$dest/gui/node_modules" ] && [ -d "$REPO_ROOT/gui/node_modules" ]; then
    cp -cR "$REPO_ROOT/gui/node_modules" "$dest/gui/node_modules" 2>/dev/null || rm -rf "$dest/gui/node_modules"
  fi
  if [ ! -d "$dest/gui/src-tauri/target" ] && [ -d "$REPO_ROOT/gui/src-tauri/target" ]; then
    cp -cR "$REPO_ROOT/gui/src-tauri/target" "$dest/gui/src-tauri/target" 2>/dev/null || rm -rf "$dest/gui/src-tauri/target"
  fi

  say "Installing the GUI dependencies"
  (cd "$dest/gui" && npm install --no-audit --no-fund --loglevel=error) || fail "npm install failed."
}

# Run the Python tests, the GUI tests, the type check, and the Rust tests in the copy at $1.
check() {
  local dest="$1"
  say "Running the Python tests"
  (cd "$dest" && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -q) \
    || fail "The Python tests failed. Correct them, or use --skip-tests."
  say "Running the GUI tests and the type check"
  (cd "$dest/gui" && npm test --silent && npm run --silent typecheck) \
    || fail "The GUI tests or the type check failed. Correct them, or use --skip-tests."
  say "Running the Rust tests"
  (cd "$dest/gui/src-tauri" && cargo test --lib --quiet) \
    || fail "The Rust tests failed. Correct them, or use --skip-tests."
}

# Build the zipapp that the Tauri build includes as a resource.
build_backend() {
  (cd "$1/gui" && npm run --silent build:backend) || fail "Cannot build the bundled backend (mash.pyz)."
}

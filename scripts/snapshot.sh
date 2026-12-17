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

# Run the Python tests in parallel across CPU cores. Keep the same discovery
# and pass/fail rules as `python3 -m unittest discover -s tests -q`.
run_python_tests() {
  local dest="$1"
  (
    cd "$dest" && exec env PYTHONDONTWRITEBYTECODE=1 python3 - "$dest" <<'PY'
import json
import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

dest = sys.argv[1]
tests_dir = os.path.join(dest, "tests")
sys.path.insert(0, tests_dir)
sys.path.insert(0, dest)

worker_code = r"""
import io, json, os, sys, traceback, unittest

res_out = os.fdopen(int(sys.argv[1]), "w", encoding="utf-8", buffering=1)
loader = unittest.defaultTestLoader
for line in sys.stdin:
    unit = line.strip()
    if not unit:
        continue
    buf = io.StringIO()
    try:
        suite = loader.loadTestsFromName(unit)
        result = unittest.TextTestRunner(stream=buf, verbosity=0).run(suite)
        payload = {
            "unit": unit,
            "run": result.testsRun,
            "ok": result.wasSuccessful(),
            "skipped": len(result.skipped),
            "output": buf.getvalue() if not result.wasSuccessful() else "",
        }
    except Exception:
        payload = {
            "unit": unit,
            "run": 0,
            "ok": False,
            "skipped": 0,
            "output": traceback.format_exc(),
        }
    res_out.write(json.dumps(payload) + "\n")
res_out.close()
"""

t0 = time.monotonic()
suite = unittest.defaultTestLoader.discover(tests_dir, top_level_dir=tests_dir)

units = []
seen = set()
failed_discovery = []
discovered_count = 0


def collect(item):
    global discovered_count
    if isinstance(item, unittest.TestSuite):
        for child in item:
            collect(child)
        return
    if isinstance(item, unittest.loader._FailedTest):
        failed_discovery.append(item)
        return
    discovered_count += 1
    cls = item.__class__
    mod = sys.modules.get(cls.__module__)
    has_mod_fixture = bool(mod and (
        hasattr(mod, "setUpModule")
        or hasattr(mod, "tearDownModule")
        or hasattr(mod, "load_tests")
    ))
    has_cls_fixture = (
        getattr(cls.setUpClass, "__func__", cls.setUpClass) is not unittest.TestCase.setUpClass.__func__
        or getattr(cls.tearDownClass, "__func__", cls.tearDownClass) is not unittest.TestCase.tearDownClass.__func__
    )
    if has_mod_fixture or "<locals>" in cls.__qualname__:
        key = cls.__module__
    elif has_cls_fixture:
        key = f"{cls.__module__}.{cls.__qualname__}"
    else:
        key = item.id()
    if key not in seen:
        seen.add(key)
        mod_file = getattr(mod, "__file__", None) if mod else None
        try:
            size = os.path.getsize(mod_file) if mod_file else 0
        except OSError:
            size = 0
        units.append((size, len(units), key))


collect(suite)

if failed_discovery:
    runner = unittest.TextTestRunner(stream=sys.stderr, verbosity=1)
    runner.run(unittest.TestSuite(failed_discovery))
    raise SystemExit(1)

if not units:
    print("Ran 0 tests in 0.00s.")
    raise SystemExit(0)

# Start tests from the largest files first to reduce tail latency.
units.sort(key=lambda entry: (-entry[0], entry[1]))
work = queue.Queue()
for _, _, key in units:
    work.put(key)

env_workers = os.environ.get("MASH_TEST_WORKERS")
if env_workers is not None:
    try:
        workers = int(env_workers)
    except ValueError:
        sys.stderr.write(f"Invalid MASH_TEST_WORKERS value: {env_workers}\n")
        raise SystemExit(2)
    if workers < 1:
        sys.stderr.write(f"MASH_TEST_WORKERS must be at least 1: {env_workers}\n")
        raise SystemExit(2)
else:
    ncpu = os.cpu_count() or 4
    # Reserve two cores when possible for the GUI and Rust checks that run in parallel.
    workers = ncpu - 2 if ncpu >= 4 else max(1, ncpu)
workers = max(1, min(workers, len(units)))

worker_env = os.environ.copy()
worker_env["PYTHONDONTWRITEBYTECODE"] = "1"
existing_pp = worker_env.get("PYTHONPATH", "")
worker_env["PYTHONPATH"] = f"{dest}{os.pathsep}{tests_dir}" + (f"{os.pathsep}{existing_pp}" if existing_pp else "")

lock = threading.Lock()
stop_event = threading.Event()
active_procs = []
total_run = 0
total_skipped = 0
failures = []


def terminate_workers(_signum, _frame):
    stop_event.set()
    for proc in list(active_procs):
        try:
            proc.terminate()
        except OSError:
            pass
    raise SystemExit(143)


signal.signal(signal.SIGTERM, terminate_workers)
signal.signal(signal.SIGINT, terminate_workers)


def run_worker():
    global total_run, total_skipped
    r_fd, w_fd = os.pipe()
    with tempfile.TemporaryFile(mode="w+b") as log_file:
        proc = subprocess.Popen(
            [sys.executable, "-c", worker_code, str(w_fd)],
            cwd=dest,
            env=worker_env,
            stdin=subprocess.PIPE,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            pass_fds=(w_fd,),
            text=True,
        )
        os.close(w_fd)
        with lock:
            active_procs.append(proc)
        res_in = os.fdopen(r_fd, "r", encoding="utf-8")
        try:
            while not stop_event.is_set():
                try:
                    unit = work.get_nowait()
                except queue.Empty:
                    break
                try:
                    proc.stdin.write(unit + "\n")
                    proc.stdin.flush()
                except OSError as exc:
                    with lock:
                        failures.append((unit, f"Worker stdin closed: {exc}\n"))
                    break
                line = res_in.readline()
                if not line:
                    log_file.seek(0)
                    extra = log_file.read().decode("utf-8", errors="replace")
                    with lock:
                        failures.append((unit, f"Worker exited before it returned a result.\n{extra}"))
                    break
                data = json.loads(line)
                with lock:
                    total_run += data["run"]
                    total_skipped += data["skipped"]
                    if not data["ok"]:
                        failures.append((unit, data["output"]))
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass
            res_in.close()
            rc = proc.wait()
            with lock:
                if proc in active_procs:
                    active_procs.remove(proc)
            if rc != 0 and not stop_event.is_set():
                log_file.seek(0)
                extra = log_file.read().decode("utf-8", errors="replace")
                with lock:
                    failures.append(("<worker>", f"Worker exited with status {rc}.\n{extra}"))


threads = [threading.Thread(target=run_worker) for _ in range(workers)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()

elapsed = time.monotonic() - t0
if not failures and total_run != discovered_count:
    failures.append(("<runner>", f"Expected {discovered_count} tests, but ran {total_run}.\n"))

if failures:
    for unit, output in failures:
        sys.stderr.write(f"--- {unit} ---\n{output.rstrip()}\n")
    sys.stderr.write(f"FAILED: ran {total_run} tests in {elapsed:.2f}s ({len(failures)} failed unit(s)).\n")
    raise SystemExit(1)

skip_note = f", {total_skipped} skipped" if total_skipped else ""
print(f"Ran {total_run} tests in {elapsed:.2f}s ({workers} workers{skip_note}).")
PY
  )
}

# Run the independent checks in parallel. In app mode, build the inputs
# once and reuse the release dependencies for the Rust tests and bundle.
check() (
  local dest="$1" mode="${2:-dev}"
  say "Running the Python, GUI, and Rust checks in parallel"
  log_dir="$(mktemp -d "${TMPDIR:-/tmp}/mash-check.XXXXXX")" || fail "Cannot create the check directory."
  cleanup() {
    local pid
    for pid in $(jobs -pr); do
      kill "$pid" 2>/dev/null || true
    done
    rm -rf "$log_dir"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  local failed=0
  finish_check() {
    local pid="$1" name="$2" log="$3"
    if wait "$pid"; then
      if [ "$log" = python ]; then
        printf '  [ok] %s: %s\n' "$name" "$(tail -n 1 "$log_dir/$log")"
      else
        printf '  [ok] %s\n' "$name"
      fi
    else
      printf '  [FAIL] %s\n' "$name" >&2
      cat "$log_dir/$log" >&2
      failed=1
    fi
  }

  run_python_tests "$dest" >"$log_dir/python" 2>&1 &
  local py_pid=$!
  (cd "$dest/gui" && exec npm test --silent) >"$log_dir/gui-test" 2>&1 &
  local gui_test_pid=$!

  if [ "$mode" = app ]; then
    (cd "$dest/gui" && exec npm run --silent build:backend) >"$log_dir/backend" 2>&1 &
    local backend_pid=$!
    # npm run build includes the TypeScript check.
    (cd "$dest/gui" && exec npm run --silent build) >"$log_dir/gui-build" 2>&1 &
    local gui_build_pid=$!
    finish_check "$backend_pid" "Bundled backend build" backend
    finish_check "$gui_build_pid" "GUI type check and build" gui-build
    if [ "$failed" = 0 ]; then
      export CARGO_PROFILE_RELEASE_INCREMENTAL="${CARGO_PROFILE_RELEASE_INCREMENTAL:-true}"
      local min_macos
      min_macos="$(cd "$dest/gui/src-tauri" && node -p 'require("./tauri.conf.json").bundle.macOS.minimumSystemVersion')"
      (cd "$dest/gui/src-tauri" && exec env MACOSX_DEPLOYMENT_TARGET="$min_macos" \
        cargo test --lib --release --features tauri/custom-protocol,local-build --quiet) >"$log_dir/rust" 2>&1 &
      finish_check "$!" "Rust tests" rust
    fi
  else
    (cd "$dest/gui" && exec npm run --silent typecheck) >"$log_dir/gui-type" 2>&1 &
    local gui_type_pid=$!
    (cd "$dest/gui/src-tauri" && exec cargo test --lib --quiet) >"$log_dir/rust" 2>&1 &
    local rust_pid=$!
    finish_check "$gui_type_pid" "GUI type check" gui-type
    finish_check "$rust_pid" "Rust tests" rust
  fi

  finish_check "$py_pid" "Python tests" python
  finish_check "$gui_test_pid" "GUI tests" gui-test
  [ "$failed" = 0 ] || fail "One or more checks failed. Correct them, or use --skip-tests."

  if [ "$mode" = app ]; then
    say "Building the app"
    (cd "$dest/gui" && npm run --silent desktop:build -- --bundles app --features local-build \
      --config '{"build":{"beforeBuildCommand":""}}') || fail "The app build failed."
  fi
)

# Build the zipapp that the Tauri build includes as a resource.
build_backend() {
  (cd "$1/gui" && npm run --silent build:backend) || fail "Cannot build the bundled backend (mash.pyz)."
}

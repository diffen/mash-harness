"""Find files for task descriptions."""
import os
import stat
import subprocess
import threading
import time
from pathlib import Path


INTERNAL_NAMES = {".git", ".mash"}
# One scan serves the successive queries of one search. A new scan finds new files.
CACHE_SECONDS = 5
# Limits for one scan of a very large folder. The search result can then be incomplete.
MAX_PATHS = 50_000
SCAN_SECONDS = 3
GIT_SECONDS = 2
MAX_NESTED_DEPTH = 8

_cache = {}
_cache_lock = threading.Lock()


def git_paths(folder, deadline, limit):
    """Return at most limit paths from the Git list of project paths in folder.

    Return None when Git cannot list the files, when Git ignores the folder,
    or when Git does not complete before the deadline.
    """
    try:
        ignored = subprocess.run(
            ["git", "check-ignore", "-q", "."],
            cwd=folder, capture_output=True, timeout=max(0.1, min(GIT_SECONDS, deadline - time.monotonic())),
        )
        if ignored.returncode == 0:
            return None
        process = subprocess.Popen(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
            cwd=folder, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    # Read the output in parts. Stop Git when the limit is reached, so a very
    # large repository does not put its complete list in memory.
    timer = threading.Timer(max(0.1, min(GIT_SECONDS, deadline - time.monotonic())), process.kill)
    timer.start()
    names = []
    pending = b""
    complete = False
    try:
        with process.stdout:
            while len(names) < limit:
                chunk = process.stdout.read1(65536)
                if not chunk:
                    complete = True
                    break
                *parts, pending = (pending + chunk).split(b"\0")
                names.extend(os.fsdecode(part) for part in parts if part)
        if not complete:
            process.kill()
        returncode = process.wait()
    finally:
        timer.cancel()
    # A complete output with an error exit code is a Git failure or a stop at the deadline.
    if complete and returncode != 0:
        return None
    return names[:limit]


def walk_paths(folder, prefix, state_dir, deadline, paths):
    for directory, dirs, files in os.walk(folder):
        if time.monotonic() > deadline:
            return
        here = Path(directory)
        dirs[:] = [name for name in dirs if name not in INTERNAL_NAMES and here / name != state_dir]
        relative = here.relative_to(folder)
        for name in files:
            if len(paths) >= MAX_PATHS or time.monotonic() > deadline:
                return
            paths.append(prefix + (relative / name).as_posix())


def is_folder(path):
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def collect_paths(folder, prefix, state_dir, deadline, paths, depth=0):
    names = git_paths(folder, deadline, MAX_PATHS - len(paths))
    if names is None:
        walk_paths(folder, prefix, state_dir, deadline, paths)
        return
    for name in names:
        if len(paths) >= MAX_PATHS or time.monotonic() > deadline:
            return
        # Git lists a nested repository or a submodule as one folder entry.
        # Search its files with the Git exclusions of that repository.
        if is_folder(folder / name):
            name = name.rstrip("/")
            nested = folder / name
            if (depth < MAX_NESTED_DEPTH and name and not INTERNAL_NAMES.intersection(Path(name).parts)
                    and nested != state_dir):
                collect_paths(nested, prefix + name + "/", state_dir, deadline, paths, depth + 1)
            continue
        paths.append(prefix + name)


def project_paths(workspace, state_dir):
    """List project paths. Reuse a recent list for the same workspace."""
    key = (str(workspace), str(state_dir))
    with _cache_lock:
        # Release the lists that are too old to use again. Keep an entry while
        # a search uses it or waits for it, so that all its searches share one scan.
        now = time.monotonic()
        for old in [k for k, e in _cache.items()
                    if k != key and not e["users"] and e["time"] is not None and now - e["time"] > CACHE_SECONDS]:
            del _cache[old]
        entry = _cache.setdefault(key, {"lock": threading.Lock(), "time": None, "paths": [], "users": 0})
        entry["users"] += 1
    try:
        # Concurrent searches in one workspace wait for one scan and then use its result.
        with entry["lock"]:
            now = time.monotonic()
            if entry["time"] is None or now - entry["time"] > CACHE_SECONDS:
                paths = []
                collect_paths(Path(workspace), "", state_dir, now + SCAN_SECONDS, paths)
                entry["paths"] = paths
                entry["time"] = time.monotonic()
            return entry["paths"]
    finally:
        with _cache_lock:
            entry["users"] -= 1


def find_files(workspace, query, state_dir):
    """Return up to 20 matching paths with the best matches first."""
    query = query.removeprefix("./").casefold()
    matches = []
    for name in set(project_paths(workspace, state_dir)):
        if not name:
            continue
        folded = name.casefold()
        if query not in folded:
            continue
        basename = folded.rsplit("/", 1)[-1]
        if basename == query:
            rank = 0
        elif basename.startswith(query):
            rank = 1
        elif folded.startswith(query):
            rank = 2
        elif query in basename:
            rank = 3
        else:
            rank = 4
        matches.append((rank, name.count("/"), folded, name))

    result = []
    for _, _, _, name in sorted(matches):
        relative = Path(name)
        path = workspace / relative
        if (relative.is_absolute() or INTERNAL_NAMES.intersection(relative.parts)
                or path.is_relative_to(state_dir)):
            continue
        try:
            if path.resolve() == path and path.is_file():
                result.append(name)
        except (OSError, RuntimeError):
            continue
        if len(result) == 20:
            break
    return result

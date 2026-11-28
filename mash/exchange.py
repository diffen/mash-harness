"""Workspace directories and regular files used for log exchange."""
import stat
from pathlib import Path


def regular_file(path, *, missing=False):
    path = Path(path)
    try:
        info = path.lstat()
    except FileNotFoundError:
        if missing:
            return False
        raise
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError(f"Expected an independent regular file: {path}")
    return True


def ensure_directory(path):
    path = Path(path)
    try:
        path.mkdir(mode=0o700)
    except FileExistsError:
        pass
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError(f"Expected a directory without a symlink: {path}")
    return path


def initialize_workspace(workspace):
    from .state import atomic_write
    root = ensure_directory(Path(workspace) / ".mash")
    ignore = root / ".gitignore"
    body = ignore.read_bytes() if regular_file(ignore, missing=True) else b""
    rules = [line for line in body.splitlines()
             if line and not line.startswith(b"#")]
    if not rules or rules[-1] != b"*":
        atomic_write(ignore, body + (b"\n" if body and not body.endswith(b"\n") else b"") + b"*\n")
    return root


def exchange_root(workspace, identifier):
    if not identifier or Path(identifier).name != identifier or identifier in {".", ".."}:
        raise ValueError("Invalid exchange identifier.")
    return Path(workspace) / ".mash" / "exchange" / identifier


def prepare_exchange(workspace, identifier):
    exchange_root(workspace, identifier)
    root = initialize_workspace(workspace)
    parent = ensure_directory(root / "exchange")
    folder = ensure_directory(parent / identifier)
    ensure_directory(folder / "history")
    return folder


def check_exchange(workspace, identifier):
    """Check existing path components without creating or repairing files."""
    target = exchange_root(workspace, identifier)
    for path in (Path(workspace) / ".mash", target.parent, target, target / "history"):
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError(f"Unsafe exchange directory: {path}")
    return target

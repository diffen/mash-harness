"""Provider support and exact file-write targets."""
import os
import re
import shlex
from pathlib import Path
from .exchange import exchange_root


def grok_support_error(version):
    match = re.search(r"(?:grok\s+)?(\d+)\.(\d+)\.(\d+)", str(version or ""))
    if not match or tuple(map(int, match.groups())) < (1, 0, 30):
        return "Update Grok to 1.0.30 or later for session permission control. Then retry, or select another provider."
    return None


def grok_auth_error(error, command="grok"):
    """Return a sign-in instruction for the ACP "Authentication required" error, or None.

    Grok Build 2.x has its own sign-in. Before it, session/new and
    session/load fail with code -32000 and this message.
    """
    if (isinstance(error, dict) and error.get("code") == -32000
            and str(error.get("message") or "").strip().lower() == "authentication required"):
        # Quote the path, so that a path with spaces stays one shell argument.
        return f"Grok is not signed in. Run `{shlex.quote(command)} login` in a terminal. Then retry."
    return None


# A mash support choice: OpenCode 2.4.6 is the oldest version that passed the mash live checks.
OPENCODE_MIN_VERSION = (2, 4, 6)


def opencode_support_error(version):
    match = re.search(r"(\d+)\.(\d+)\.(\d+)", str(version or ""))
    if not match or tuple(map(int, match.groups())) < OPENCODE_MIN_VERSION:
        minimum = ".".join(map(str, OPENCODE_MIN_VERSION))
        return (f"Mash supports OpenCode {minimum} or later. Update OpenCode. "
                "Then retry, or select another provider.")
    return None


_PATCH_FILE = re.compile(r"^\*\*\* (Add|Update) File: (.+)$")


def _single_patch_target(text, changes):
    """Return the file of an OpenCode patch that adds or updates exactly one file.

    A delete, a move, several files, or any other patch header returns None.
    The one diff that OpenCode sends must be for the same file.
    """
    if not isinstance(text, str) or len(changes) != 1 or not isinstance(changes[0], dict):
        return None
    diff_path = changes[0].get("path")
    if changes[0].get("type") != "diff" or not isinstance(diff_path, str) or not os.path.isabs(diff_path):
        return None
    lines = text.strip().splitlines()
    if len(lines) < 3 or lines[0].strip() != "*** Begin Patch" or lines[-1].strip() != "*** End Patch":
        return None
    files = []
    for line in lines[1:-1]:
        if not line.startswith("***"):
            continue  # Hunk lines start with "+", "-", " ", or "@@".
        match = _PATCH_FILE.match(line.strip())
        if match:
            files.append(match.group(2).strip())
        elif line.strip() != "*** End of File":
            return None  # Delete File, Move to, and unknown headers need the user.
    # Only an absolute patch path is exact. A relative path depends on a base
    # directory that mash cannot verify, so it needs the user.
    if len(files) != 1 or files[0] != diff_path:
        return None
    return diff_path


def _locations_match(tool, path):
    """Return True when every file location in the ACP tool call is `path`."""
    locations = tool.get("locations") or []
    return isinstance(locations, list) and all(
        isinstance(location, dict) and location.get("path") == path for location in locations)


def file_write_path(req):
    """Return one explicit file target. Never infer a target from shell text."""
    if req.kind == "fs_write":
        return req.target
    if req.name in {"Write", "Edit"}:
        return req.raw.get("input", {}).get("file_path")
    if req.name == "session/request_permission":
        tool = req.raw.get("params", {}).get("toolCall", {})
        raw = tool.get("rawInput") or {}
        # Antigravity write_file uses "Path". OpenCode write uses "path".
        path_key = {"write_file": "Path", "write": "path"}.get(tool.get("name"))
        if path_key and tool.get("kind") == "edit":
            # ACP reports the write target in both the arguments and the diff.
            changes = tool.get("content") or []
            if len(changes) == 1 and isinstance(changes[0], dict) and changes[0].get("type") == "diff":
                path = raw.get(path_key)
                if (isinstance(path, str) and path == changes[0].get("path")
                        and (path_key != "path" or _locations_match(tool, path))):
                    return path
        if tool.get("name") in {"patch", "apply_patch"} and tool.get("kind") == "edit":
            path = _single_patch_target(raw.get("patchText"), tool.get("content") or [])
            return path if path and _locations_match(tool, path) else None
        if raw.get("variant") in {"Write", "SearchReplace"}:
            return raw.get("file_path")
    if req.name == "item/fileChange/requestApproval":
        # A request to expand access is not just a file write.
        if req.raw.get("params", {}).get("grantRoot"):
            return None
        changes = req.raw.get("item", {}).get("changes", [])
        if len(changes) == 1 and isinstance(changes[0], dict):
            change = changes[0]
            kind = change.get("kind") or {}
            # The Codex app-server schema names the move target `move_path`.
            # Also refuse `movePath`, so that a change of the name keeps a move out.
            if (not isinstance(kind, dict) or kind.get("type") not in {"add", "update"}
                    or kind.get("move_path") or kind.get("movePath")):
                return None
            return change.get("path")
    if req.name == "approval/request":
        subject = req.raw.get("subject") or {}
        if isinstance(subject, dict) and subject.get("kind") == "fileAccess" and subject.get("path"):
            return subject["path"]
    return None


def is_assigned_log(req, data, directory):
    assigned = data.get("assigned_log_path")
    target = file_write_path(req)
    if data.get("turn_phase") != "running" or not assigned or not isinstance(target, str):
        return False
    role_name = {"implementer": "implementation", "reviewer": "review"}.get(data.get("current_role"))
    if role_name is None:
        return False
    root = exchange_root(Path(data["workspace"]), data["id"])
    expected = root / "history" / f"turn-{data['turn_number']:03d}-{role_name}-log.md"
    path = Path(target)
    if not path.is_absolute():
        path = Path(data["workspace"]) / path
    try:
        # Do not exempt aliases, symlinks, past logs, or another role's log.
        return (Path(assigned) == expected and not expected.is_symlink()
                and Path(os.path.abspath(path)) == expected
                and path.resolve() == expected)
    except (OSError, ValueError):
        return False

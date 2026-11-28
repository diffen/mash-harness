"""Provider support and exact file-write targets."""
import os
import re
from pathlib import Path
from .exchange import exchange_root


def grok_support_error(version):
    match = re.search(r"(?:grok\s+)?(\d+)\.(\d+)\.(\d+)", str(version or ""))
    if not match or tuple(map(int, match.groups())) < (1, 0, 30):
        return "Update Grok to 1.0.30 or later for session permission control. Then retry, or select another provider."
    return None


def file_write_path(req):
    """Return one explicit file target. Never infer a target from shell text."""
    if req.kind == "fs_write":
        return req.target
    if req.name in {"Write", "Edit"}:
        return req.raw.get("input", {}).get("file_path")
    if req.name == "session/request_permission":
        tool = req.raw.get("params", {}).get("toolCall", {})
        raw = tool.get("rawInput") or {}
        if tool.get("name") == "write_file" and tool.get("kind") == "edit":
            # ACP reports the write target in both the arguments and the diff.
            changes = tool.get("content") or []
            if len(changes) == 1 and isinstance(changes[0], dict) and changes[0].get("type") == "diff":
                path = raw.get("Path")
                if path == changes[0].get("path"):
                    return path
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
            if not isinstance(kind, dict) or kind.get("type") not in {"add", "update"} or kind.get("movePath"):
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

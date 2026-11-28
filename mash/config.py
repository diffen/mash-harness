"""Personal settings and local provider checks."""
import contextlib
import fcntl
import json
import os
import re
import shutil
import subprocess
import tomllib
from pathlib import Path
from .permissions import grok_support_error

PROVIDERS = ("claude", "codex", "grok", "muse", "antigravity", "test")
PRESETS = {"claude": "claude-code", "codex": "codex-cli", "grok": "grok",
           "muse": "muse", "antigravity": "antigravity", "test": "test"}
# The reviewer value for "no reviewer" in the configuration and on the command line.
NO_REVIEWER = "none"


def config_path():
    return Path.home() / ".mash" / "config.toml"


def positive(value):
    if isinstance(value, bool) or not str(value).isdigit() or int(value) <= 0:
        raise ValueError("Enter a positive integer.")
    return int(value)


def read_config(path=None):
    path = path or config_path()
    if not path.exists():
        return {}
    with path.open("rb") as f:
        data = tomllib.load(f)
    allowed = {"schema_version", "conversation", "agents", "roles", "permissions"}
    if set(data) - allowed:
        raise ValueError(f"Unknown configuration keys: {set(data) - allowed}")
    sections = {"conversation": {"max_reviews", "ctrl_c_cleanup_seconds"},
                "roles": {"implementer", "reviewer", "implementer_model", "reviewer_model", "implementer_effort", "reviewer_effort"},
                "permissions": {"mode"}, "agents": set(PROVIDERS)}
    for section, keys in sections.items():
        value = data.get(section, {})
        if not isinstance(value, dict) or set(value) - keys:
            raise ValueError(f"Invalid configuration section: {section}")
    if type(data.get("schema_version", 1)) is not int or data.get("schema_version", 1) != 1:
        raise ValueError("Unsupported configuration schema.")
    for name, agent in data.get("agents", {}).items():
        if not isinstance(agent, dict) or set(agent) - {"preset", "model", "effort"}:
            raise ValueError(f"Invalid agent settings: {name}")
        if agent.get("preset", PRESETS[name]) != PRESETS[name]:
            raise ValueError(f"Invalid preset for {name}.")
        if not isinstance(agent.get("model", ""), str) or not isinstance(agent.get("effort", ""), str):
            raise ValueError(f"Invalid model for {name}.")
    for role, value in data.get("roles", {}).items():
        # reviewer = "none": new conversations are chats with the implementer only.
        allowed = PROVIDERS + ((NO_REVIEWER,) if role == "reviewer" else ())
        if not isinstance(value, str) or (not role.endswith(("_model", "_effort")) and value not in allowed):
            raise ValueError(f"Invalid role setting: {role}")
    for value in data.get("conversation", {}).values():
        if type(value) is not int:
            raise ValueError("Conversation limits must be integers.")
        positive(value)
    if data.get("permissions", {}).get("mode", "relay") != "relay":
        raise ValueError("Configuration cannot enable yolo. Use --yolo or /yolo.")
    return data


@contextlib.contextmanager
def config_locked(path):
    """Hold an exclusive lock for a read, change, and replacement of the configuration.

    All mash writers of the file (the first-run save, /save-defaults, and the
    GUI) use it, also in other processes. atomic_write() replaces the file, so
    the lock is on a separate file.
    """
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path.with_name(path.name + ".lock"), os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        # Closing the descriptor releases the lock.
        os.close(fd)


def save_roles(roles, path=None):
    path = path or config_path()
    with config_locked(path):
        _save_roles(roles, path)


def _save_roles(roles, path):
    text = path.read_text() if path.exists() else "schema_version = 1\n"
    try:
        tomllib.loads(text)
    except ValueError as exc:
        raise OSError("The configuration file is not valid TOML. It was not changed.") from exc
    # Replace only role values. Keep all comments and unrelated text.
    match = re.search(r"(?m)^\[roles\][^\n]*(?:\n|$)", text)
    if match:
        start = match.end()
        next_section = re.search(r"(?m)^\[", text[start:])
        end = start + next_section.start() if next_section else len(text)
        section = text[start:end]
    else:
        text = text.rstrip() + "\n\n[roles]\n"
        start = end = len(text)
        section = ""
    for role, value in roles.items():
        pattern = rf'(?m)^(\s*{role}\s*=\s*)("(?:[^"\\]|\\.)*"|\x27[^\x27]*\x27)([^\n]*)$'
        if re.search(pattern, section):
            section = re.sub(pattern, lambda m: m[1] + json.dumps(value) + m[3], section)
        else:
            section = section.rstrip() + f"\n{role} = {json.dumps(value)}\n"
    from .state import atomic_write
    updated = text[:start] + section + text[end:]
    try:
        parsed = tomllib.loads(updated)
        if any(parsed.get("roles", {}).get(key) != value for key, value in roles.items()):
            raise ValueError("Role values did not match.")
    except ValueError as exc:
        raise OSError("Cannot preserve this TOML layout when saving roles. Edit [roles] by hand.") from exc
    atomic_write(path, updated.encode())


def save_defaults(roles, path=None):
    """Save the six current role settings. Keep other settings and comments."""
    values = {}
    for role in ("implementer", "reviewer"):
        if role == "reviewer" and roles.get(role, {}) is None:
            # No reviewer: new conversations are chats.
            values.update(reviewer=NO_REVIEWER, reviewer_model="", reviewer_effort="")
            continue
        choice = roles.get(role) or {}
        if choice.get("provider") not in PROVIDERS:
            raise ValueError("Select both providers with /roles before /save-defaults.")
        values[role] = choice["provider"]
        for key in ("model", "effort"):
            value = choice.get(key)
            if value is not None and not isinstance(value, str):
                raise ValueError(f"Invalid {role} {key}.")
            values[f"{role}_{key}"] = value or ""
    save_roles(values, path)


def probe(provider):
    if provider == "test":
        return {"provider": provider, "available": True, "command": "built-in", "detail": "Offline test agent.", "relay": True}
    executable = "agy" if provider == "antigravity" else provider
    command = shutil.which(executable)
    detail = "Command not found."
    available = False
    if command:
        try:
            result = subprocess.run([command, "--version"], capture_output=True, text=True, timeout=15)
            available = result.returncode == 0
            detail = (result.stdout or result.stderr).strip() or f"Exit {result.returncode}"
            if available and provider == "antigravity":
                acp = subprocess.run([command, "acp", "--help"], capture_output=True,
                                     text=True, timeout=15)
                available = acp.returncode == 0 and "Start the Agent Client Protocol" in (acp.stdout + acp.stderr)
                if not available:
                    detail += ". Update Antigravity to a version with ACP support."
        except (OSError, subprocess.TimeoutExpired) as exc:
            available = False
            detail = str(exc)
    relay_error = grok_support_error(detail) if provider == "grok" and available else None
    if relay_error:
        detail += " " + relay_error
    return {"provider": provider, "command": command or executable,
            "available": available, "relay": available and not relay_error, "detail": detail}


def settings(args, config):
    roles = {}
    for role in ("implementer", "reviewer"):
        provider = getattr(args, role) or config.get("roles", {}).get(role)
        key = role + "_model"
        model = getattr(args, key)
        if model is None:
            model = config.get("roles", {}).get(key)
        if model is None:
            model = config.get("agents", {}).get(provider, {}).get("model")
        key = role + "_effort"
        effort = getattr(args, key, None)
        if effort is None:
            effort = config.get("roles", {}).get(key)
        if effort is None:
            effort = config.get("agents", {}).get(provider, {}).get("effort")
        roles[role] = {"provider": provider, "model": model or None, "effort": effort or None}
        if role == "reviewer" and provider == NO_REVIEWER:
            roles[role] = None
    yolo = args.yolo or args.permission_mode == "bypass"
    return dict(roles=roles, max_reviews=positive(args.max_reviews if args.max_reviews is not None else config.get("conversation", {}).get("max_reviews", 7)),
        ctrl_c_cleanup_seconds=config.get("conversation", {}).get("ctrl_c_cleanup_seconds", 10),
        permission_mode="bypass" if yolo else "relay", yolo=yolo)

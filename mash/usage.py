"""Read provider subscription usage summaries without a model turn."""
from __future__ import annotations

import datetime
import json
import math
import re
import shlex
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from . import __version__
from .protocol import CLAUDE_CONTROL_TYPES, claude_control_parts, send_claude_control_error
from .transport import JsonRpc, spawn
from .ui import safe_text

_CLAUDE_USAGE_LINE = re.compile(
    r"^(?P<label>[^:\n]+?):\s+(?P<pct>\d+(?:\.\d+)?)%\s+used(?:\s*[·•\-]\s*(?P<reset>.+))?$",
    re.IGNORECASE,
)
_CLAUDE_BREAKDOWN_HEADING = "what's contributing"
# Claude Code does not request plan limits while this variable is truthy. Users
# often set it in settings.json to stop other traffic. The usage check exists
# only to make that request, so mash clears the variable for the check process
# only. Organization-managed settings outrank --settings and still apply.
_CLAUDE_TRAFFIC_ENV = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"
# The windows that Claude Code shows in /usage, in the same order.
_CLAUDE_WINDOWS = (
    ("five_hour", "Current session"),
    ("seven_day", "Current week (all models)"),
    ("seven_day_sonnet", "Current week (Sonnet only)"),
)
# Claude Code shows the Sonnet-only window only for these plans.
_CLAUDE_SONNET_PLANS = {"max", "team", None}
_CODEX_PLAN_LABELS = {
    "free": "Free",
    "plus": "Plus",
    "pro": "Pro",
    "team": "Team",
    "business": "Business",
    "enterprise": "Enterprise",
    "edu": "Edu",
}


def _now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clean_text(value: Any, limit: int = 240) -> str | None:
    if not isinstance(value, str):
        return None
    text = safe_text(value).strip()
    if not text:
        return None
    if len(text) > limit:
        text = text[: limit - 1].rstrip() + "…"
    return text


def _clean_number(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value):
        return None
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return round(value, 1) if isinstance(value, float) else value


def _epoch_seconds(value: Any, *, milliseconds: bool = False) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value <= 0:
        return None
    if milliseconds or value > 10_000_000_000:
        return int(value // 1000)
    return int(value)


def _iso_epoch_seconds(value: Any) -> int | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        moment = datetime.datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    # Antigravity sends the Unix epoch when a limit has no reset time.
    return _epoch_seconds(moment.timestamp())


def _window_label(minutes: Any, fallback: str) -> str:
    if isinstance(minutes, bool) or not isinstance(minutes, int) or minutes <= 0:
        return fallback
    if minutes == 10080:
        return "Weekly"
    if minutes % 1440 == 0:
        days = minutes // 1440
        return "Daily" if days == 1 else f"{days}-day window"
    if minutes % 60 == 0:
        hours = minutes // 60
        return f"{hours}-hour window"
    return f"{minutes}-minute window"


def _make_window(label: str, used_percent: int | float, resets_at: int | None = None,
                 resets_text: str | None = None) -> dict[str, Any]:
    return {
        "label": _clean_text(label, 80) or "Window",
        "used_percent": used_percent,
        "resets_at": resets_at,
        "resets_text": _clean_text(resets_text, 120),
    }


def _record(provider: str, status: str, *, plan: str | None = None,
            windows: list[dict[str, Any]] | None = None,
            detail: str | None = None) -> dict[str, Any]:
    return {
        "provider": provider,
        "status": status,
        "plan": _clean_text(plan, 80),
        "windows": windows or [],
        "detail": _clean_text(detail, 240),
        "checked_at": _now_iso(),
    }


def _parse_claude_usage(text: str, *, plan: str | None = None,
                        is_error: bool = False) -> dict[str, Any]:
    """Parse the text returned by Claude Code's built-in /usage command."""
    cleaned = safe_text(text or "")
    lines = [line.strip() for line in cleaned.splitlines()]
    windows: list[dict[str, Any]] = []
    extra_notes: list[str] = []
    meaningful: list[str] = []
    for line in lines:
        if not line:
            continue
        if line.lower().startswith(_CLAUDE_BREAKDOWN_HEADING):
            break
        meaningful.append(line)
        match = _CLAUDE_USAGE_LINE.match(line)
        if match:
            pct_raw = float(match.group("pct"))
            pct = _clean_number(pct_raw)
            if pct is not None:
                windows.append(_make_window(
                    match.group("label").strip(),
                    pct,
                    resets_text=match.group("reset"),
                ))
            continue
        if line.lower().startswith("extra usage:"):
            extra_notes.append(line)
    if is_error:
        detail = meaningful[0] if meaningful else "Claude Code returned a usage error."
        return _record("claude", "error", plan=plan, detail=detail)
    if windows:
        detail = " · ".join(extra_notes) if extra_notes else None
        return _record("claude", "ok", plan=plan, windows=windows, detail=detail)
    lowered = "\n".join(meaningful).lower()
    if any(word in lowered for word in ("failed", "error", "unable", "sign in", "log in", "not logged in")):
        detail = meaningful[0] if meaningful else "Cannot read Claude usage."
        return _record("claude", "error", plan=plan, detail=detail)
    non_header = [
        line for line in meaningful
        if not line.lower().startswith("you are currently using your subscription")
    ]
    if non_header:
        return _record("claude", "ok" if extra_notes else "empty", plan=plan, detail=non_header[0])
    return _record("claude", "empty", plan=plan, detail="No usage data returned.")


def _claude_window(label: str, data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    pct = _clean_number(data.get("utilization"))
    if pct is None:
        return None
    return _make_window(label, pct, resets_at=_iso_epoch_seconds(data.get("resets_at")))


def _parse_claude_get_usage(data: Any, *, plan: str | None = None) -> dict[str, Any]:
    """Parse the reply to Claude Code's get_usage control request."""
    if not isinstance(data, dict):
        return _record("claude", "error", plan=plan, detail="Claude returned an invalid usage reply.")
    subscription = data.get("subscription_type")
    subscription = subscription.strip().lower() if isinstance(subscription, str) and subscription.strip() else None
    if not plan and subscription:
        plan = f"Claude {subscription.title()}"
    if data.get("rate_limits_available") is False:
        return _record(
            "claude",
            "unsupported",
            plan=plan,
            detail="Plan limits do not apply to this sign-in, for example an API key or a cloud provider.",
        )
    limits = data.get("rate_limits")
    if not isinstance(limits, dict):
        return _record(
            "claude",
            "error",
            plan=plan,
            detail="Claude Code did not return plan limits. Check the network and any "
                   "organization-managed Claude settings.",
        )
    windows: list[dict[str, Any]] = []
    for key, label in _CLAUDE_WINDOWS:
        if key == "seven_day_sonnet" and subscription not in _CLAUDE_SONNET_PLANS:
            continue
        window = _claude_window(label, limits.get(key))
        if window:
            windows.append(window)
    scoped = limits.get("model_scoped") if isinstance(limits.get("model_scoped"), list) else []
    for item in scoped:
        if not isinstance(item, dict):
            continue
        name = _clean_text(item.get("display_name"), 40)
        window = _claude_window(f"Current week ({name})" if name else "Current week", item)
        if window:
            windows.append(window)
    notes: list[str] = []
    extra = limits.get("extra_usage")
    if isinstance(extra, dict) and extra.get("is_enabled") is True:
        extra_pct = _clean_number(extra.get("utilization"))
        if extra.get("spend_limit_reached") is True:
            notes.append("Extra usage limit reached.")
        elif extra_pct is not None:
            notes.append(f"Extra usage: {extra_pct}% of the monthly limit used.")
        else:
            notes.append("Extra usage is on.")
    detail = " · ".join(notes) if notes else None
    if windows:
        return _record("claude", "ok", plan=plan, windows=windows, detail=detail)
    if detail:
        return _record("claude", "ok", plan=plan, detail=detail)
    return _record("claude", "empty", plan=plan, detail="No usage data for the current windows.")


def _format_credits(balance: Any) -> str | None:
    if isinstance(balance, bool) or balance is None:
        return None
    try:
        amount = float(balance)
    except (TypeError, ValueError):
        return _clean_text(str(balance), 40)
    if not math.isfinite(amount):
        return None
    return f"{amount:.2f}"


def _format_codex_plan(plan_type: Any) -> str | None:
    if not isinstance(plan_type, str) or not plan_type.strip():
        return None
    key = plan_type.strip().lower()
    return _CODEX_PLAN_LABELS.get(key, plan_type.strip().title())


def _codex_windows_from_bucket(bucket: dict[str, Any], prefix: str = "") -> list[dict[str, Any]]:
    windows: list[dict[str, Any]] = []
    for key, fallback in (("primary", "Primary window"), ("secondary", "Secondary window")):
        item = bucket.get(key)
        if not isinstance(item, dict):
            continue
        pct = _clean_number(item.get("usedPercent"))
        if pct is None:
            continue
        label = _window_label(item.get("windowDurationMins"), fallback)
        if prefix:
            label = f"{prefix} · {label}"
        windows.append(_make_window(label, pct, resets_at=_epoch_seconds(item.get("resetsAt"))))
    return windows


def _parse_codex_usage(result: Any) -> dict[str, Any]:
    """Parse the result of Codex app-server account/rateLimits/read."""
    if not isinstance(result, dict):
        return _record("codex", "error", detail="Codex returned an invalid usage reply.")
    primary_bucket = result.get("rateLimits")
    if not isinstance(primary_bucket, dict):
        primary_bucket = {}
    plan = _format_codex_plan(primary_bucket.get("planType"))
    windows = _codex_windows_from_bucket(primary_bucket)
    primary_id = primary_bucket.get("limitId")
    by_id = result.get("rateLimitsByLimitId")
    if isinstance(by_id, dict):
        for limit_id, bucket in by_id.items():
            if not isinstance(bucket, dict):
                continue
            if primary_bucket and (limit_id == primary_id or bucket.get("limitId") == primary_id):
                continue
            if not plan:
                plan = _format_codex_plan(bucket.get("planType"))
            bucket_name = _clean_text(bucket.get("limitName"), 40) or (
                _clean_text(str(limit_id), 40) if primary_bucket else ""
            )
            windows.extend(_codex_windows_from_bucket(bucket, prefix=bucket_name or ""))
    notes: list[str] = []
    if result.get("ordinaryUsageAllowed") is False or primary_bucket.get("rateLimitReachedType"):
        notes.append("Rate limit reached.")
    if primary_bucket.get("spendControlReached"):
        notes.append("Spend limit reached.")
    credits = primary_bucket.get("credits")
    if isinstance(credits, dict):
        if credits.get("unlimited"):
            notes.append("Unlimited credits")
        elif credits.get("hasCredits") and credits.get("balance") is not None:
            formatted = _format_credits(credits.get("balance"))
            if formatted:
                notes.append(f"Credits: {formatted}")
    detail = " · ".join(notes) if notes else None
    if windows or detail or plan:
        return _record("codex", "ok", plan=plan, windows=windows, detail=detail)
    return _record("codex", "empty", detail="No usage data returned.")


def _muse_window(data: Any, fallback: str) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    pct = _clean_number(data.get("usedPercent") if "usedPercent" in data else data.get("used_percent"))
    if pct is None:
        return None
    mins = data.get("windowDurationMins") if "windowDurationMins" in data else data.get("window_duration_mins")
    resets_at = None
    for key, is_ms in (("resetsAtMs", True), ("resets_at_ms", True), ("resetsAt", False), ("resets_at", False)):
        if key in data and data.get(key) is not None:
            resets_at = _epoch_seconds(data.get(key), milliseconds=is_ms)
            break
    return _make_window(_window_label(mins, fallback), pct, resets_at=resets_at)


def _parse_muse_usage(data: Any) -> dict[str, Any]:
    """Parse the JSON object from `muse usage --json`."""
    if not isinstance(data, dict):
        return _record("muse", "error", detail="Muse returned an invalid usage reply.")
    allowance = data.get("allowance")
    if allowance is None and isinstance(data.get("usage"), dict):
        allowance = data.get("usage")
    if isinstance(allowance, dict):
        plan = _clean_text(allowance.get("tier") or allowance.get("plan"), 80)
        windows: list[dict[str, Any]] = []
        current = _muse_window(allowance.get("window") or allowance.get("primary"), "Current window")
        if current:
            windows.append(current)
        weekly = _muse_window(allowance.get("weekly") or allowance.get("secondary"), "Weekly")
        if weekly:
            windows.append(weekly)
        if windows or plan:
            return _record("muse", "ok", plan=plan, windows=windows)
        return _record("muse", "empty", detail="No usage data returned.")
    reason = str(data.get("reason") or "").strip().lower()
    hint = _clean_text(data.get("hint"), 200)
    if reason in {"server_sent_no_usage", "no_usage"}:
        return _record("muse", "empty", detail="No usage data yet for this window.")
    if reason in {"not_logged_in", "unauthenticated", "no_credentials", "auth_required"}:
        return _record("muse", "error", detail=hint or "Not signed in.")
    if reason in {"unsupported", "not_supported", "api_key"}:
        return _record("muse", "unsupported", detail=hint or "Subscription usage is not available for this account.")
    if hint:
        return _record("muse", "empty", detail=hint[0].upper() + hint[1:])
    return _record("muse", "empty", detail="No usage data available.")


def _fetch_claude_usage(command: str, timeout: float, cwd: Path) -> dict[str, Any]:
    args = [
        command,
        "-p",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--mcp-config", '{"mcpServers":{}}',
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        # The --settings layer outranks user, project, and local settings. An
        # empty value is false in Claude Code. The child environment value
        # covers a variable that the user exported in the shell.
        "--settings", json.dumps({"env": {_CLAUDE_TRAFFIC_ENV: ""}}),
    ]
    proc = spawn(args, cwd=cwd, env={_CLAUDE_TRAFFIC_ENV: ""})
    rpc = JsonRpc(proc)
    deadline = time.monotonic() + timeout

    def read_until(matches):
        while time.monotonic() < deadline:
            remaining = max(0.01, deadline - time.monotonic())
            msg = rpc.read_message(min(0.25, remaining))
            if msg is not None:
                if msg.get("type") in CLAUDE_CONTROL_TYPES:
                    _, req_rid, req_sub = claude_control_parts(msg)
                    send_claude_control_error(proc, req_rid, req_sub)
                    continue
                if matches(msg):
                    return msg
            if proc.poll() is not None and proc.stdout_q.empty():
                stderr = " ".join(line.strip() for line in proc.drain_stderr()[-3:] if line.strip())
                raise RuntimeError(stderr or "Claude stopped before it returned usage.")
        raise TimeoutError("The Claude usage check timed out.")

    try:
        proc.send_line({
            "type": "control_request",
            "request_id": "mash-usage-init",
            "request": {"subtype": "initialize"},
        })
        init_msg = read_until(
            lambda m: m.get("type") == "control_response"
            and (m.get("response") or {}).get("request_id") == "mash-usage-init"
        )
        response = init_msg.get("response") or {}
        if response.get("subtype") != "success":
            return _record("claude", "error", detail="Claude rejected the usage check.")
        payload = response.get("response") or {}
        account = payload.get("account") if isinstance(payload.get("account"), dict) else {}
        plan = _clean_text(account.get("subscriptionType"), 80)
        # Prefer the structured reply. It has exact reset times and does not
        # change when Claude Code changes the /usage text.
        proc.send_line({
            "type": "control_request",
            "request_id": "mash-usage-read",
            "request": {"subtype": "get_usage", "skip_behaviors": True},
        })
        usage_msg = read_until(
            lambda m: m.get("type") == "control_response"
            and (m.get("response") or {}).get("request_id") == "mash-usage-read"
        )
        usage_reply = usage_msg.get("response") or {}
        if usage_reply.get("subtype") == "success":
            return _parse_claude_get_usage(usage_reply.get("response"), plan=plan)
        error_text = str(usage_reply.get("error") or "")
        if usage_reply.get("error_code") != "unsupported_request" \
                and "unsupported" not in error_text.lower() \
                and "not supported" not in error_text.lower():
            return _record("claude", "error", plan=plan, detail=error_text or "Claude could not read usage.")
        # An older Claude Code has no get_usage request. Use the /usage text.
        commands = payload.get("commands") if isinstance(payload.get("commands"), list) else []
        # Verify that /usage is a built-in local command before sending it, so
        # an older CLI never sends "/usage" to a model turn.
        has_builtin_usage = any(
            isinstance(cmd, dict) and cmd.get("name") == "usage" and cmd.get("builtin") is True
            for cmd in commands
        )
        if not has_builtin_usage:
            return _record(
                "claude",
                "unsupported",
                plan=plan,
                detail="This Claude Code version does not support non-interactive /usage.",
            )
        proc.send_line({
            "type": "user",
            "message": {"role": "user", "content": [{"type": "text", "text": "/usage"}]},
        })
        synthetic_chunks: list[str] = []
        while True:
            msg = read_until(lambda m: m.get("type") in {"assistant", "result"})
            if msg.get("type") == "assistant":
                message = msg.get("message") or {}
                if message.get("model") == "<synthetic>":
                    for block in message.get("content") or []:
                        if isinstance(block, dict) and block.get("type") == "text":
                            synthetic_chunks.append(str(block.get("text") or ""))
                continue
            text = msg.get("result") if isinstance(msg.get("result"), str) else ""
            if not text and synthetic_chunks:
                text = "\n".join(synthetic_chunks)
            return _parse_claude_usage(text, plan=plan, is_error=bool(msg.get("is_error")))
    finally:
        proc.terminate(cleanup_seconds=0.2)


def _fetch_codex_usage(command: str, timeout: float, cwd: Path) -> dict[str, Any]:
    proc = spawn([command, "app-server", "--listen", "stdio://"], cwd=cwd)
    rpc = JsonRpc(proc)
    deadline = time.monotonic() + timeout

    def request(method: str, params: dict[str, Any]) -> dict[str, Any]:
        rid = rpc.request(method, params, jsonrpc=False)
        while time.monotonic() < deadline:
            remaining = max(0.01, deadline - time.monotonic())
            msg = rpc.read_message(min(0.25, remaining))
            if msg is not None and msg.get("id") == rid and ("result" in msg or "error" in msg):
                return msg
            if proc.poll() is not None and proc.stdout_q.empty():
                stderr = " ".join(line.strip() for line in proc.drain_stderr()[-3:] if line.strip())
                raise RuntimeError(stderr or "Codex stopped before it returned usage.")
        raise TimeoutError("The Codex usage check timed out.")

    try:
        init = request("initialize", {"clientInfo": {"name": "mash", "version": __version__}})
        if "error" in init:
            return _record("codex", "error", detail="Codex rejected initialization.")
        rpc.notify("initialized", {}, jsonrpc=False)
        reply = request("account/rateLimits/read", {})
        if "error" in reply:
            err = reply.get("error")
            code = err.get("code") if isinstance(err, dict) else None
            message = err.get("message") if isinstance(err, dict) else str(err)
            if code == -32601:
                return _record("codex", "unsupported", detail="Update Codex to check subscription usage.")
            return _record("codex", "error", detail=message or "Cannot read Codex usage.")
        return _parse_codex_usage(reply.get("result"))
    finally:
        proc.terminate(cleanup_seconds=0.2)


_ANTIGRAVITY_WINDOWS = {"5h": "5-hour window", "weekly": "Weekly"}


def _parse_antigravity_usage(data: Any) -> dict[str, Any]:
    """Parse the JSON object from `agy usage --json`."""
    if not isinstance(data, dict):
        return _record("antigravity", "error", detail="Antigravity returned an invalid usage reply.")
    if data.get("status") != "SUCCESS":
        response = data.get("response")
        first = response.strip().splitlines()[0] if isinstance(response, str) and response.strip() else None
        return _record("antigravity", "error", detail=first or "Cannot read Antigravity usage.")
    command = data.get("command") if isinstance(data.get("command"), dict) else {}
    payload = command.get("data") if isinstance(command.get("data"), dict) else {}
    groups = payload.get("groups") if isinstance(payload.get("groups"), list) else []
    windows: list[dict[str, Any]] = []
    for group in groups:
        if not isinstance(group, dict):
            continue
        group_name = _clean_text(group.get("name"), 60)
        buckets = group.get("buckets") if isinstance(group.get("buckets"), list) else []
        for bucket in buckets:
            if not isinstance(bucket, dict):
                continue
            # Check the exact value. _clean_number rounds, so it can move a
            # value such as 1.04 into the range.
            fraction = bucket.get("remaining_fraction")
            if (isinstance(fraction, bool) or not isinstance(fraction, (int, float))
                    or not math.isfinite(fraction) or not 0 <= fraction <= 1):
                continue
            window_id = bucket.get("window")
            window = (_ANTIGRAVITY_WINDOWS.get(window_id) if isinstance(window_id, str) else None) \
                or _clean_text(bucket.get("name"), 40) or "Window"
            label = f"{group_name}: {window}" if group_name else window
            used = _clean_number(round((1 - fraction) * 100, 1))
            windows.append(_make_window(label, used, resets_at=_iso_epoch_seconds(bucket.get("reset_time"))))
    if windows:
        return _record("antigravity", "ok", windows=windows)
    return _record("antigravity", "empty", detail="No usage data returned.")


def _fetch_antigravity_usage(command: str, timeout: float, cwd: Path) -> dict[str, Any]:
    # agy reads a prompt from stdin, so never give it the stdin of mash.
    result = subprocess.run(
        [command, "usage", "--json"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        cwd=str(cwd),
        start_new_session=True,
    )
    if result.returncode != 0:
        err = (result.stderr or result.stdout or "").strip()
        first = err.splitlines()[0] if err else f"Exit {result.returncode}"
        lowered = err.lower()
        # agy 1.5.25 reports an unknown subcommand as an unexpected argument.
        if any(text in lowered for text in ("unexpected argument", "unknown command", "unknown subcommand", "unrecognized")):
            return _record("antigravity", "unsupported", detail="Update Antigravity to check subscription usage.")
        return _record("antigravity", "error", detail=first)
    try:
        data = json.loads(result.stdout)
    except ValueError:
        return _record("antigravity", "error", detail="Antigravity returned invalid usage JSON.")
    return _parse_antigravity_usage(data)


def _fetch_muse_usage(command: str, timeout: float, cwd: Path) -> dict[str, Any]:
    result = subprocess.run(
        [command, "usage", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        cwd=str(cwd),
        start_new_session=True,
    )
    if result.returncode != 0:
        err = (result.stderr or result.stdout or "").strip()
        first = err.splitlines()[0] if err else f"Exit {result.returncode}"
        lowered = err.lower()
        if "unrecognized subcommand" in lowered or "unknown command" in lowered or "unexpected argument" in lowered:
            return _record("muse", "unsupported", detail="Update Muse to check subscription usage.")
        return _record("muse", "error", detail=first)
    try:
        data = json.loads(result.stdout)
    except ValueError:
        return _record("muse", "error", detail="Muse returned invalid usage JSON.")
    return _parse_muse_usage(data)


_GROK_PERIODS = {"daily": "Daily", "weekly": "Weekly", "monthly": "Monthly"}
# `grok usage --json` statuses that have no plan limit for mash to show.
_GROK_NO_LIMIT = {
    "managedByTeam": ("unsupported", "Usage limits are managed by your team."),
    "apiKey": ("unsupported", "Plan limits do not apply to an API key sign-in."),
    "modelEndpoint": ("unsupported", "Plan limits do not apply to a custom model endpoint."),
    "selfMetered": ("unsupported", "This deployment meters its own usage."),
    "noBillingData": ("empty", "No billing data available."),
}


def _grok_dollars(cents: Any) -> str | None:
    value = _clean_number(cents)
    return None if value is None or value < 0 else f"${value / 100:.2f}"


def _grok_pay_as_you_go(data: Any) -> str | None:
    if not isinstance(data, dict):
        return None
    mode = data.get("mode")
    used = _grok_dollars(data.get("usedCents"))
    if mode == "limited":
        limit = _grok_dollars(data.get("limitCents"))
        if used and limit:
            return f"Pay as you go: {used} of {limit} used"
        return "Pay as you go: limited"
    if mode == "unlimited":
        return f"Pay as you go: {used} used, no spending limit" if used else "Pay as you go: no spending limit"
    if mode == "noPersonalLimit":
        return f"Pay as you go: {used} used, no personal spending limit" if used else "Pay as you go: no personal spending limit"
    return None


def _parse_grok_usage(data: Any) -> dict[str, Any]:
    """Parse the JSON object from `grok usage --json` (Grok 2.x)."""
    if not isinstance(data, dict):
        return _record("grok", "error", detail="Grok returned an invalid usage reply.")
    status = data.get("status")
    if status in _GROK_NO_LIMIT:
        record_status, detail = _GROK_NO_LIMIT[status]
        return _record("grok", record_status, detail=detail)
    if status != "ok":
        return _record("grok", "error", detail=f"Grok returned an unknown usage status: {status}.")
    plan = _clean_text(data.get("plan"), 80)
    windows: list[dict[str, Any]] = []
    pct = _clean_number(data.get("usedPercent"))
    if pct is not None:
        period = data.get("period")
        if isinstance(period, str) and period.strip():
            # Keep an unknown period name as Grok sends it. Only its first
            # letter becomes uppercase, so `24h UTC` stays `24h UTC`.
            name = period.strip()
            label = _GROK_PERIODS.get(name.lower(), name[0].upper() + name[1:])
        else:
            label = "Usage limit"
        if "resetsAtMs" in data:
            resets_at = _epoch_seconds(data.get("resetsAtMs"), milliseconds=True)
        elif isinstance(data.get("resetsAt"), str):
            resets_at = _iso_epoch_seconds(data.get("resetsAt"))
        else:
            resets_at = _epoch_seconds(data.get("resetsAt"))
        windows.append(_make_window(label, pct, resets_at=resets_at))
    notes = [note for note in (_grok_pay_as_you_go(data.get("payAsYouGo")),) if note]
    failure = data.get("partialFailure")
    if failure:
        if isinstance(failure, dict):
            failure = failure.get("message") or failure.get("reason")
        text = _clean_text(failure, 120)
        notes.append(f"Some usage data is missing: {text}" if text else "Some usage data is missing.")
    detail = " · ".join(notes) if notes else None
    if windows or plan or detail:
        return _record("grok", "ok", plan=plan, windows=windows, detail=detail)
    return _record("grok", "empty", detail="No usage data returned.")


# One entry of the clap command list: two spaces, the name, then spaces and
# the description (or the end of the line).
_GROK_USAGE_ENTRY = re.compile(r"^  usage(?:\s|$)")


def _grok_has_usage_command(help_text: str) -> bool:
    """Return True when the top-level `Commands:` list of `grok --help` has a `usage` entry.

    Only the lines from the `Commands:` heading to the next heading count.
    A `usage` word in another section, such as examples, does not count.
    """
    in_commands = False
    for line in help_text.splitlines():
        if not line.strip():
            continue
        if not line[0].isspace():
            # A heading, such as `Commands:`, `Arguments:`, or `Options:`.
            in_commands = line.rstrip() == "Commands:"
            continue
        if in_commands and _GROK_USAGE_ENTRY.match(line):
            return True
    return False


def _fetch_grok_usage(command: str, timeout: float, cwd: Path) -> dict[str, Any]:
    run = dict(stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8",
               errors="replace", cwd=str(cwd), start_new_session=True)
    # Grok 1.x has no `usage` command and sends unknown words to the model as
    # a prompt. `--help` is safe in all versions, so check the command list
    # first. The usage check must never start a model turn.
    deadline = time.monotonic() + timeout
    help_result = subprocess.run([command, "--help"], timeout=timeout, **run)
    if help_result.returncode != 0:
        err = (help_result.stderr or help_result.stdout or "").strip()
        first = err.splitlines()[0] if err else f"Exit {help_result.returncode}"
        return _record("grok", "error", detail=f"Cannot read the Grok command list: {first}")
    if not _grok_has_usage_command(help_result.stdout or ""):
        return _record("grok", "unsupported", detail="Update Grok to check subscription usage.")
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return _record("grok", "error", detail="The usage check timed out.")
    result = subprocess.run([command, "usage", "--json"], timeout=remaining, **run)
    output = (result.stdout or "").strip()
    if result.returncode != 0:
        err = (result.stderr or output).strip()
        first = err.splitlines()[0] if err else f"Exit {result.returncode}"
        lowered = err.lower()
        if "not signed in" in lowered or "not logged in" in lowered:
            return _record("grok", "error", detail=f"Grok is not signed in. Run `{shlex.quote(command)} login` in a terminal.")
        # An old background service, or a route that cannot read the plan.
        if "report usage" in lowered or "/usage inside grok" in lowered or "unexpected argument" in lowered:
            return _record("grok", "unsupported", detail=first)
        return _record("grok", "error", detail=first)
    try:
        data = json.loads(output)
    except ValueError:
        # A team deployment can print a sentence instead of JSON.
        if "managed by your team" in output.lower():
            return _record("grok", "unsupported", detail="Usage limits are managed by your team.")
        return _record("grok", "error", detail="Grok returned invalid usage JSON.")
    return _parse_grok_usage(data)


def provider_usage(provider: str, timeout: float = 15.0, cwd: Path | None = None) -> dict[str, Any]:
    """Return a normalized usage status summary for one provider without a model turn."""
    if provider == "test":
        return _record(provider, "unsupported", detail="Offline test agent has no subscription usage.")
    executable = "agy" if provider == "antigravity" else provider
    command = shutil.which(executable)
    if not command:
        return _record(provider, "unavailable", detail="Command not found.")
    if provider == "opencode":
        # `opencode stats` reports token use, not subscription limits.
        return _record(provider, "unsupported", detail="OpenCode does not report subscription limits. Run opencode stats for token use.")
    workdir = Path(cwd) if cwd is not None else Path.home()
    if not workdir.is_dir():
        workdir = Path.home()
    try:
        if provider == "claude":
            return _fetch_claude_usage(command, timeout, workdir)
        if provider == "codex":
            return _fetch_codex_usage(command, timeout, workdir)
        if provider == "muse":
            return _fetch_muse_usage(command, timeout, workdir)
        if provider == "antigravity":
            return _fetch_antigravity_usage(command, timeout, workdir)
        if provider == "grok":
            return _fetch_grok_usage(command, timeout, workdir)
        return _record(provider, "unsupported", detail="Usage is not available for this provider.")
    except subprocess.TimeoutExpired:
        return _record(provider, "error", detail="The usage check timed out.")
    except (OSError, ValueError, RuntimeError, TimeoutError) as exc:
        return _record(provider, "error", detail=str(exc) or "Cannot read usage.")
    except Exception:
        # An unexpected reply shape must not remove the results of the other
        # providers in the same providers.usage request.
        return _record(provider, "error", detail="Cannot read usage.")

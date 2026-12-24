"""Provider hosts for mash.

Each class starts one provider in the host mode that REQUIREMENTS.md FR-5.10c
selects. There is no fallback host mode and no fallback permission mode.

| Provider | Host program |
|---|---|
| Claude Code | `claude -p` with bidirectional stream-json and the stdio prompt tool |
| Codex | `codex app-server --listen stdio://` |
| Grok | `grok agent --no-leader stdio` with client filesystem methods |
| Muse | `muse serve` over MSP; implemented in `muse_host.py` |
| Antigravity | `agy acp`; implemented in `antigravity_host.py` |
| OpenCode | `opencode acp`; implemented in `opencode_host.py` |
"""

from __future__ import annotations

import json
import re
import shlex
import os
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any

from . import __version__
from .transport import JsonRpc, spawn, which_or_raise
from .models import config_option
from .permissions import grok_auth_error, grok_support_error
from .protocol import (
    CANCELLED,
    CLAUDE_CONTROL_TYPES,
    COMPLETED,
    DIED,
    FAILED,
    FS_READ,
    FS_WRITE,
    OTHER,
    PERMISSION,
    QUESTION,
    TIMEOUT,
    Decision,
    Policy,
    Req,
    Scene,
    TurnResult,
    allow_all,
    claude_control_parts,
    send_claude_control_error,
)

TICK = 0.25


class HostStartError(RuntimeError):
    """The selected host could not start. Mash must report this (FR-5.10d)."""


class HostResumeError(HostStartError):
    """Resume failed after finding the session or without confirming unavailability. Do not replace it."""


class SessionUnavailableError(HostStartError):
    """The provider confirmed that the saved session does not exist."""


_SESSION_NOT_FOUND_CODES = frozenset({
    "session_not_found",
    "thread_not_found",
    "conversation_not_found",
})
_SESSION_NOT_FOUND_EXACT_MSG_RE = re.compile(
    r"^(?:"
    r"no\s+such\s+(?:session|thread|conversation)"
    r"|(?:session|thread|conversation)(?:\s+id)?\s+"
    r"(?:not\s+found|does\s+not\s+exist|was\s+not\s+found|is\s+not\s+found|expired|has\s+expired)"
    r"|unknown\s+(?:session|sessionid|session_id|thread|threadid|thread_id|conversation)(?:\s+id)?"
    r")$",
    re.IGNORECASE,
)
_NAMED_SESSION_NOT_FOUND_RES = (
    re.compile(
        r"^no\s+rollout\s+found\s+for\s+thread(?:\s+id)?\s*[:=]?\s*['\"`]?([^\s'\"`]+)['\"`]?$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^no\s+conversation\s+found\s+with\s+session\s+id\s*[:=]?\s*['\"`]?([^\s'\"`]+)['\"`]?$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^no\s+such\s+(?:session|thread|conversation)(?:\s+id)?\s*[:=]?\s*['\"`]?([^\s'\"`]+)['\"`]?$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(?:session|thread|conversation)(?:\s+id)?\s*[:=]?\s*['\"`]?([^\s'\"`]+)['\"`]?\s+"
        r"(?:not\s+found|does\s+not\s+exist|was\s+not\s+found|is\s+not\s+found|expired|has\s+expired)$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(?:session|thread|conversation)(?:\s+id)?\s+"
        r"(?:not\s+found|does\s+not\s+exist|was\s+not\s+found|is\s+not\s+found|expired|has\s+expired)"
        r"\s*[:=]\s*['\"`]?([^\s'\"`]+)['\"`]?$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^unknown\s+(?:session|sessionid|session_id|thread|threadid|thread_id|conversation)"
        r"(?:\s+id)?\s*[:=]\s*['\"`]?([^\s'\"`]+)['\"`]?$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^unknown\s+(?:session|sessionid|session_id|thread|threadid|thread_id|conversation)"
        r"\s+id\s+['\"`]?([^\s'\"`]+)['\"`]?$",
        re.IGNORECASE,
    ),
)


def _normalize_error_message(text: str, session_id: str | None) -> str:
    msg = " ".join(text.strip().split())
    if msg and not (session_id and msg.endswith(session_id)):
        msg = msg.rstrip(".!")
    return msg


def _extract_named_missing_session_id(msg: str) -> str | None:
    for pattern in _NAMED_SESSION_NOT_FOUND_RES:
        m = pattern.match(msg)
        if m:
            return m.group(1)
    return None


def is_session_not_found(error: Any, session_id: str | None = None, *,
                         allow_acp_resource_not_found: bool = False) -> bool:
    """Return True only when a provider RPC error explicitly confirms the requested session is missing."""
    codes: list[str] = []
    messages: list[str] = []
    explicit_ids: list[str] = []
    if isinstance(error, dict):
        data = error.get("data")
        if error.get("code") is not None:
            codes.append(str(error["code"]).strip().lower())
        if isinstance(error.get("message"), str) and error["message"].strip():
            messages.append(error["message"])
        if isinstance(data, dict):
            if data.get("code") is not None:
                codes.append(str(data["code"]).strip().lower())
            for k in ("message", "error", "reason"):
                if isinstance(data.get(k), str) and data[k].strip():
                    messages.append(data[k])
            for k in ("session_id", "sessionId", "thread_id", "threadId", "conversation_id", "conversationId"):
                val = data.get(k)
                if isinstance(val, str) and val.strip():
                    explicit_ids.append(val.strip())
        elif isinstance(data, str) and data.strip():
            messages.append(data)
    elif error is not None:
        text = str(error).strip()
        if text:
            messages.append(text)

    if session_id and any(eid != session_id for eid in explicit_ids):
        return False

    norm_messages = [_normalize_error_message(m, session_id) for m in messages]
    named_ids = [nid for m in norm_messages if (nid := _extract_named_missing_session_id(m)) is not None]
    if named_ids:
        if not session_id:
            return False
        if any(nid != session_id for nid in named_ids):
            return False
        return True

    if any(code in _SESSION_NOT_FOUND_CODES for code in codes):
        return True

    if (allow_acp_resource_not_found and session_id
            and isinstance(error, dict) and error.get("code") == -32002
            and isinstance(error.get("data"), dict)
            and error["data"].get("sessionId") == session_id):
        return True

    return any(_SESSION_NOT_FOUND_EXACT_MSG_RE.match(m) is not None for m in norm_messages)


_CLAUDE_MISSING_SESSION_RE = re.compile(
    r"^no\s+conversation\s+found\s+with\s+session\s+id\s*[:=]\s*['\"`]?([^\s'\"`]+)['\"`]?$",
    re.IGNORECASE,
)


def _is_claude_missing_session(error: Any, session_id: str | None) -> bool:
    if not session_id or not isinstance(error, str):
        return False
    msg = _normalize_error_message(error, session_id)
    match = _CLAUDE_MISSING_SESSION_RE.match(msg)
    return bool(match and match.group(1) == session_id)


def _is_server_request(msg: dict[str, Any]) -> bool:
    return ("id" in msg and "method" in msg
            and "result" not in msg and "error" not in msg)


def _norm_options(options: Any) -> list[str]:
    out: list[str] = []
    for opt in options or []:
        if isinstance(opt, dict):
            label = (opt.get("label") or opt.get("name") or opt.get("optionId")
                     or opt.get("id"))
            if label:
                out.append(str(label))
        elif isinstance(opt, str):
            out.append(opt)
    return out


class Host:
    """Common host behavior: one active turn, delayed replies, event log."""

    provider = ""

    def __init__(self, scene: Scene, trace: Path, model: str | None = None,
                 role: str = "implementer", effort: str | None = None, env: dict[str, str] | None = None):
        self.scene = scene
        self.trace = trace
        self.model = model
        self.effort = effort
        self.role = role
        self.env = env or {}
        self.proc: Any = None
        self.args: list[str] = []
        self.session_id: str | None = None
        self.turn_id: str | None = None
        self.start_info: dict[str, Any] = {}
        self.seq = 0
        self._pending: list[tuple[float, Req, Decision]] = []
        self._turn: TurnResult | None = None
        self.stderr_tail: list[str] = []
        # FR-7.24d: mash keeps its own cancellation record. A provider need
        # not send a distinct cancelled event.
        self.cancel_requested = False
        self._turn_in_flight = False
        self.turn_accepted = False
        self._waiting_req: Req | None = None
        self.steering = None
        self._active_tools: set[str] = set()
        self.resolved_model: str | None = None
        self.resolved_effort: str | None = None

    # -- helpers ---------------------------------------------------------
    def _spawn(self, args: list[str], cwd: Path) -> None:
        self.args = args
        self.proc = spawn(args, cwd=cwd, trace_path=self.trace, env=self.env,
                          on_event=getattr(self, "on_event", None))

    def note_cancel(self) -> None:
        self.cancel_requested = True

    def _next_steer(self) -> str | None:
        if not self.steering or self.cancel_requested or self._waiting_req or self._pending:
            return None
        if self._active_tools:
            # Acknowledge the save now. Wait for all matching tool results
            # before handing the waiting messages to the provider.
            self.steering.ready()
            self.steering.accept()
            return None
        return self.steering.next_input()

    def _new_req(self, kind: str, rid: Any, name: str, **kw: Any) -> Req:
        self.seq += 1
        req = Req(seq=self.seq, kind=kind, rid=rid, name=name, ts=time.time(),
                  **kw)
        if self._turn is not None:
            self._turn.requests.append(req)
        return req

    def _log(self, kind: str) -> None:
        if self._turn is None:
            return
        self._turn.event_log.append({"ts": time.time(), "type": kind})
        if kind not in self._turn.event_types:
            self._turn.event_types.append(kind)

    def _handle(self, req: Req, policy: Policy) -> Decision:
        self._waiting_req = req
        decision = policy(req)
        self._waiting_req = None
        if decision.delay > 0:
            self._pending.append((time.time() + decision.delay, req, decision))
        elif decision.action == "ignore":
            req.decision = "ignore"
        else:
            self._apply(req, decision)
        return decision

    def _apply(self, req: Req, decision: Decision) -> None:
        req.decision = decision.action if not decision.choice else decision.choice
        req.replied_ts = time.time()
        self._send_reply(req, decision)

    def _drain_pending(self) -> None:
        now = time.time()
        ready = [item for item in self._pending if item[0] <= now]
        for item in ready:
            self._pending.remove(item)
            self._apply(item[1], item[2])

    def _send_reply(self, req: Req, decision: Decision) -> None:
        raise NotImplementedError

    # -- interface -------------------------------------------------------
    def start(self, resume: str | None = None) -> dict[str, Any]:
        raise NotImplementedError

    def check_effort(self, reported):
        if isinstance(reported, str) and reported.strip():
            self.resolved_effort = reported.strip()
        if self.effort and isinstance(reported, str) and reported != self.effort:
            raise HostStartError(f"{self.provider} applied effort {reported}; mash requested {self.effort}.")

    def run_turn(self, prompt: str, policy: Policy = allow_all,
                 on_tick: Any = None) -> TurnResult:
        raise NotImplementedError

    def cancel_turn(self) -> dict[str, Any]:
        raise NotImplementedError

    def confirm_cancel(self, timeout: float) -> bool:
        """Wait for provider confirmation that the cancelled turn stopped."""
        return False

    def stop(self) -> int | None:
        if self.proc is None:
            return None
        self.proc.terminate(getattr(self, "cleanup_seconds", 10))
        return self.proc.poll()

    @property
    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None


# --------------------------------------------------------------------------
# Claude Code
# --------------------------------------------------------------------------


class ClaudeHost(Host):
    provider = "claude"

    HOST_DESCRIPTION = ("claude -p --output-format stream-json "
                        "--input-format stream-json --verbose "
                        "--replay-user-messages "
                        "--permission-mode manual --permission-prompt-tool stdio")

    def __init__(self, *a: Any, add_history_root: bool = False,
                 extra_args: list[str] | None = None, **kw: Any):
        super().__init__(*a, **kw)
        self.add_history_root = add_history_root
        self.extra_args = extra_args or []
        self._interrupts = 0
        self.resume_requested: str | None = None
        self.resume_confirmed = False
        self.session_mismatch = False
        # Claude can start a turn without a user message, for example when a
        # background task ends. Mash identifies its own turn by the
        # command_lifecycle start event, the echoed user prompt
        # (--replay-user-messages), or the result's user_message_uuid.
        self._prompt_uuid: str | None = None
        self._prompt_started = False
        self._turn_id_seen = False
        self._reinterrupt = False
        self._has_run_turn = False
        self._main_in_turn = False
        self._wire_active = False
        self._wire_prompt_uuid: str | None = None
        self._wire_prompt_started = False
        self._wire_turn_id_seen = False
        self._bg_text_shown = False
        # FIFO entries [stripped_line, pending_notices_or_None] for lines
        # classified as background/earlier on the wire.
        self._wire_bg_shown: deque[list[Any]] = deque()
        self._wire_lock = threading.Lock()
        # The stdout pump can see a result and a second command before
        # run_turn reads either. Each reader advances in its own order.
        self._wire_pending = None
        self._wire_picked = set()
        self._steer_uuid = None
        self._picked = set()
        self._queued = threading.Event()

    def _begin_turn_state(self, prompt_uuid: str) -> None:
        with self._wire_lock:
            self._has_run_turn = True
            self._turn_in_flight = True
            self._main_in_turn = True
            self._wire_active = True
            self._wire_pending = None
            self._wire_picked.clear()
            self._wire_prompt_uuid = prompt_uuid
            self._wire_prompt_started = False

    def _finish_turn_state(self, *, clear_in_flight: bool = True,
                           clear_wire_active: bool = False) -> None:
        pending: list[str] = []
        with self._wire_lock:
            self._main_in_turn = False
            if clear_in_flight:
                self._turn_in_flight = False
            if clear_wire_active:
                self._wire_active = False
                self._wire_prompt_started = False
            for entry in self._wire_bg_shown:
                if entry[1]:
                    pending.extend(entry[1])
                    entry[1] = None
        for notice in pending:
            self._emit_status(notice)

    def _consume_wire_bg(self, text: str) -> tuple[bool, list[str]]:
        """Consume a queued earlier/background line handled on the wire.

        Return (matched, pending_notices). When matched is True, the caller
        must emit only pending_notices (empty if already shown) and must not
        re-classify the line.
        """
        with self._wire_lock:
            if self._wire_bg_shown and self._wire_bg_shown[0][0] == text:
                _, pending = self._wire_bg_shown.popleft()
                return True, list(pending or ())
        return False, []

    @staticmethod
    def _marker(msg):
        if msg.get("type") == "command_lifecycle":
            return msg.get("command_uuid"), msg.get("state")
        if msg.get("type") == "user":
            return msg.get("uuid"), "started"
        return None, None

    def _wire_result(self):
        # Keep reading a late command as foreground, even while the engine
        # commits its promotion. Its lines stay in the normal stdout queue.
        self._wire_active = self._wire_pending is not None
        self._wire_prompt_uuid = self._wire_pending
        self._wire_pending = None
        self._wire_picked.clear()
        self._wire_prompt_started = False
        self._bg_text_shown = False

    def _classify_wire_background(self, msg: dict[str, Any]) -> bool:
        """Advance wire-order turn state and return True if msg is background/earlier.

        Caller must hold self._wire_lock.
        """
        kind = msg.get("type")
        if self._wire_active and self._wire_prompt_uuid is not None:
            uid, state = self._marker(msg)
            if isinstance(uid, str) and uid in self._wire_picked:
                return False
            if uid and uid == self._wire_pending:
                if state == "queued":
                    self._queued.set()
                elif state == "started":
                    self._wire_picked.add(uid)
                    self._wire_pending = None
                return False
            if uid and uid == self._wire_prompt_uuid == self._steer_uuid and state in ("queued", "started"):
                self._queued.set()
                if state == "queued":
                    return False
            if kind == "command_lifecycle":
                if (msg.get("command_uuid") == self._wire_prompt_uuid
                        and msg.get("state") == "started"):
                    self._wire_prompt_started = True
                    self._wire_turn_id_seen = True
                    self._bg_text_shown = False
                    return False
                return True
            if kind == "user" and msg.get("uuid") == self._wire_prompt_uuid:
                self._wire_prompt_started = True
                self._wire_turn_id_seen = True
                self._bg_text_shown = False
                return False
            if kind == "result":
                ruid = msg.get("user_message_uuid")
                if ruid == self._wire_prompt_uuid or (isinstance(ruid, str) and ruid in self._wire_picked):
                    self._wire_turn_id_seen = True
                    self._wire_result()
                    return False
                if isinstance(ruid, str) and ruid:
                    return True
                if self._wire_turn_id_seen and not self._wire_prompt_started:
                    return True
                self._wire_result()
                return False
            if msg.get("user_message_uuid") == self._wire_prompt_uuid:
                self._wire_prompt_started = True
                self._wire_turn_id_seen = True
                self._bg_text_shown = False
                return False
            return self._wire_turn_id_seen and not self._wire_prompt_started
        return self._has_run_turn and self._wire_turn_id_seen

    def _on_wire_event(self, channel: str, line: str) -> None:
        on_event = getattr(self, "on_event", None)
        if on_event is None:
            return
        if channel == "stdout":
            try:
                parsed = json.loads(line)
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                # Keep raw wire output for debug mode. Track turn boundaries in
                # wire order so background events arriving right behind a
                # prompt's result are classified consistently whether the main
                # thread has read that result yet or is already idle.
                on_event("wire", line)
                immediate: list[str] = []
                with self._wire_lock:
                    if self._classify_wire_background(parsed):
                        notices = self._background_notices(parsed)
                        if self._main_in_turn:
                            self._wire_bg_shown.append([line.strip(), notices or None])
                        else:
                            self._wire_bg_shown.append([line.strip(), None])
                            immediate = notices
                for notice in immediate:
                    self._emit_status(notice)
                return
        on_event(channel, line)

    def _spawn(self, args: list[str], cwd: Path) -> None:
        self.args = args
        self.proc = spawn(args, cwd=cwd, trace_path=self.trace, env=self.env,
                          on_event=self._on_wire_event)

    def build_args(self, resume: str | None = None) -> list[str]:
        args = [which_or_raise("claude"), "-p",
                "--output-format", "stream-json",
                "--input-format", "stream-json",
                "--verbose", "--include-partial-messages",
                "--replay-user-messages",
                "--permission-mode", "manual",
                "--permission-prompt-tool", "stdio"]
        if self.model:
            args += ["--model", self.model]
        if self.effort:
            args += ["--effort", self.effort]
        if self.add_history_root:
            args += ["--add-dir", str(self.scene.history)]
        if resume:
            args += ["--resume", resume]
        args += self.extra_args
        return args

    @staticmethod
    def _is_missing_session_result(msg: dict[str, Any], resume: str | None) -> bool:
        return bool(
            resume
            and msg.get("type") == "result"
            and ClaudeHost._classify(msg) == FAILED
            and msg.get("num_turns") == 0
            and any(_is_claude_missing_session(error, resume)
                    for error in msg.get("errors", []))
        )

    def _missing_session_on_exit(self, resume: str | None, *,
                                 stderr: list[str] | None = None) -> str | None:
        """Return the matching missing-session error after an early Claude exit."""
        if not resume or self.proc is None or self.alive:
            return None
        for thread in getattr(self.proc, "threads", ()):
            thread.join(timeout=0.5)
        saw_result = False
        while not self.proc.stdout_q.empty():
            line = self.proc.read_stdout_line(timeout=0)
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if not isinstance(msg, dict) or msg.get("type") != "result":
                continue
            saw_result = True
            if self._is_missing_session_result(msg, resume):
                return next(str(e).strip() for e in msg.get("errors", [])
                            if _is_claude_missing_session(e, resume))
        if saw_result:
            return None
        err = stderr
        if err is None:
            drain = getattr(self.proc, "drain_stderr", None)
            err = drain() if drain else []
        for line in err:
            if _is_claude_missing_session(line, resume):
                return line.strip()
        return None

    def start(self, resume: str | None = None) -> dict[str, Any]:
        self.resume_requested = resume
        self.resume_confirmed = False
        self.session_mismatch = False
        with self._wire_lock:
            self._prompt_uuid = None
            self._prompt_started = False
            self._turn_id_seen = False
            self._reinterrupt = False
            self._has_run_turn = False
            self._main_in_turn = False
            self._wire_active = False
            self._wire_prompt_uuid = None
            self._wire_prompt_started = False
            self._wire_turn_id_seen = False
            self._bg_text_shown = False
            self._wire_bg_shown.clear()
            self._turn_in_flight = False
        self._spawn(self.build_args(resume), self.scene.workspace)
        time.sleep(0.4)
        if not self.alive:
            for thread in getattr(self.proc, "threads", ()):
                thread.join(timeout=0.5)
            drain = getattr(self.proc, "drain_stderr", None)
            err = drain() if drain else []
            missing = self._missing_session_on_exit(resume, stderr=err)
            if missing:
                raise SessionUnavailableError(
                    f"Claude session {resume} is not available: {missing}")
            raise HostStartError(
                f"claude host exited at start: exit={self.proc.poll()} "
                f"stderr={err[-6:]}")
        self.start_info = {"args": self.args, "resume": resume,
                           "host": self.HOST_DESCRIPTION}
        rpc = JsonRpc(self.proc)
        deadline = time.monotonic() + 20
        for subtype in ("initialize", "get_settings"):
            rid = "mash-effort-" + subtype
            try:
                self.proc.send_line({"type": "control_request", "request_id": rid,
                                     "request": {"subtype": subtype}})
            except OSError:
                if resume:
                    wait = getattr(self.proc, "wait", None)
                    if wait and self.alive:
                        wait(0.5)
                    missing = self._missing_session_on_exit(resume)
                    if missing:
                        raise SessionUnavailableError(
                            f"Claude session {resume} is not available: {missing}")
                raise
            # Only an explicit effort must be verified before sending the prompt.
            # Otherwise leave all messages (including resume events) to run_turn.
            if self.effort:
                while time.monotonic() < deadline:
                    msg = rpc.read_message(TICK)
                    if msg is None:
                        if not self.alive:
                            missing = self._missing_session_on_exit(resume)
                            if missing:
                                raise SessionUnavailableError(
                                    f"Claude session {resume} is not available: {missing}")
                            raise HostStartError("Claude stopped while checking effort.")
                        continue
                    if self._is_missing_session_result(msg, resume):
                        missing = next(str(e).strip() for e in msg.get("errors", [])
                                       if _is_claude_missing_session(e, resume))
                        raise SessionUnavailableError(
                            f"Claude session {resume} is not available: {missing}")
                    if msg.get("type") in CLAUDE_CONTROL_TYPES:
                        _, req_rid, req_sub = claude_control_parts(msg)
                        send_claude_control_error(self.proc, req_rid, req_sub)
                        continue
                    response = msg.get("response") or {}
                    if msg.get("type") == "control_response" and response.get("request_id") == rid:
                        self._record_settings(response)
                        break
                else:
                    raise HostStartError("Claude did not answer the effort check.")
        return self.start_info

    def _record_settings(self, response):
        if response.get("request_id") != "mash-effort-get_settings" or response.get("subtype") != "success":
            return
        data = response.get("response")
        applied = data.get("applied") if isinstance(data, dict) else None
        if not isinstance(applied, dict):
            return
        self.check_effort(applied.get("effort"))
        if not self.resolved_model and isinstance(applied.get("model"), str):
            self.resolved_model = applied["model"]

    def _send_reply(self, req: Req, decision: Decision) -> None:
        if decision.action == "deny":
            payload: dict[str, Any] = {"behavior": "deny",
                                       "message": decision.reason}
        elif decision.action == "answer":
            base = dict(req.raw.get("input") or {})
            base["answers"] = decision.answers or {}
            payload = {"behavior": "allow", "updatedInput": base}
        else:
            payload = {"behavior": "allow",
                       "updatedInput": req.raw.get("input") or {}}
        req.reply = payload
        self.proc.send_line({
            "type": "control_response",
            "response": {"subtype": "success", "request_id": req.rid,
                         "response": payload},
        })

    def _send_interrupt(self) -> str:
        self._interrupts += 1
        rid = f"mash-interrupt-{self._interrupts}"
        self.proc.send_line({"type": "control_request", "request_id": rid,
                             "request": {"subtype": "interrupt"}})
        return rid

    def _mark_prompt_started(self) -> None:
        self._prompt_started = True
        self._turn_id_seen = True
        if self._reinterrupt:
            # The first interrupt arrived before Claude started this
            # prompt. Claude keeps a queued prompt after an interrupt.
            self._reinterrupt = False
            self._send_interrupt()

    def _earlier_output(self, msg: dict[str, Any]) -> bool | None:
        """Classify one message for the active prompt.

        Return None for the start marker or echo of the active prompt, True for
        output of an earlier turn that Claude started without a user message
        from mash (for example after a background task ended), and False for
        output of the active prompt. Until this process sends a turn marker,
        all output belongs to the active prompt: a new process has no earlier
        turn, and a failed resume sends a result without a marker.
        """
        kind = msg.get("type")
        if self._prompt_uuid is not None:
            uid, state = self._marker(msg)
            if isinstance(uid, str) and uid in self._picked:
                return None
            if uid and uid == self._steer_uuid:
                if (self.resume_requested and msg.get("session_id")
                        and msg["session_id"] != self.resume_requested):
                    return None  # The caller rejects the session before accepting input.
                if state == "queued":
                    self._queued.set()
                elif state == "started":
                    self._picked.add(uid)
                    self._steer_uuid = None
                    self.steering.resolve("applied")
                return None
            if kind == "command_lifecycle":
                if (msg.get("command_uuid") == self._prompt_uuid
                        and msg.get("state") == "started"):
                    self._mark_prompt_started()
                    return None
                return True
            if kind == "user" and msg.get("uuid") == self._prompt_uuid:
                self._mark_prompt_started()
                return None
            if kind == "result":
                ruid = msg.get("user_message_uuid")
                if ruid == self._prompt_uuid or (isinstance(ruid, str) and ruid in self._picked):
                    self._prompt_started = True
                    self._turn_id_seen = True
                    self._reinterrupt = False
                    return False
                if isinstance(ruid, str) and ruid:
                    return True
            elif msg.get("user_message_uuid") == self._prompt_uuid:
                self._mark_prompt_started()
                return False
        return self._turn_id_seen and not self._prompt_started

    def _check_session_id(self, msg: dict[str, Any],
                          turn: TurnResult | None = None) -> bool:
        """Update session_id from msg. Return True on resume session mismatch."""
        sid = msg.get("session_id")
        if not (isinstance(sid, str) and sid):
            return False
        if getattr(self, "resume_requested", None) and sid != self.resume_requested:
            self.session_mismatch = True
            self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
            if turn is not None:
                turn.status = "session_mismatch"
                turn.errors.append(
                    f"Claude returned session ID {sid}; mash requested {self.resume_requested}."
                )
            return True
        self.session_id = sid
        if turn is not None:
            turn.session_id = sid
        if getattr(self, "resume_requested", None) and sid == self.resume_requested:
            self.resume_confirmed = True
        return False

    def _emit_event(self, line: str) -> None:
        on_event = getattr(self, "on_event", None)
        if on_event is not None:
            on_event("event", line)

    def _emit_status(self, text: str) -> None:
        text = " ".join(text.split())
        if not text:
            return
        if len(text) > 400:
            text = text[:399].rstrip() + "…"
        self._emit_event(json.dumps(
            {"type": "system", "subtype": "status", "status": text},
            ensure_ascii=False,
        ))

    def _background_notices(self, msg: dict[str, Any]) -> list[str]:
        """Extract short activity notices for an earlier/background turn message.

        Caller must hold self._wire_lock.
        """
        kind = msg.get("type")
        if kind == "system" and msg.get("subtype") == "task_notification":
            summary = msg.get("summary")
            status = msg.get("status")
            if isinstance(summary, str) and summary.strip():
                text = summary.strip()
                if not text.lower().startswith("background"):
                    text = f"Background: {text}"
                return [text]
            if status:
                return [f"Background task {status}."]
            return ["Background task notification."]
        if kind == "assistant":
            notices: list[str] = []
            for block in (msg.get("message") or {}).get("content") or []:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "text":
                    text = str(block.get("text") or "").strip()
                    if text:
                        self._bg_text_shown = True
                        notices.append(f"Background: {text}")
                elif btype == "tool_use" and block.get("name") != "AskUserQuestion":
                    name = str(block.get("name") or "Tool")
                    detail = block.get("input") if isinstance(block.get("input"), dict) else {}
                    target = next((detail[k] for k in ("command", "file_path", "path", "pattern", "query", "url")
                                   if detail.get(k)), "")
                    if isinstance(target, list):
                        target = " ".join(str(part) for part in target)
                    label = f"{name}: {target}" if target else name
                    notices.append(f"Background tool: {label}")
            return notices
        if kind == "user":
            notices = []
            for block in (msg.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("is_error"):
                    notices.append("Background tool failed.")
            return notices
        if kind == "result":
            notices = []
            if msg.get("is_error"):
                for error in msg.get("errors") or [msg.get("result") or "Background turn failed."]:
                    notices.append(f"Background error: {error}")
            elif not self._bg_text_shown:
                res = msg.get("result")
                if isinstance(res, str) and res.strip():
                    notices.append(f"Background: {res.strip()}")
            self._bg_text_shown = False
            return notices
        return []

    def _emit_background(self, msg: dict[str, Any]) -> None:
        """Show earlier/background turn activity without entering Agent reply capture."""
        with self._wire_lock:
            notices = self._background_notices(msg)
        for notice in notices:
            self._emit_status(notice)

    def cancel_turn(self) -> dict[str, Any]:
        self.note_cancel()
        if self._waiting_req is not None:
            req, self._waiting_req = self._waiting_req, None
            self._apply(req, Decision.deny("Cancelled by the user"))
        if self._turn_in_flight and not self._prompt_started:
            self._reinterrupt = True
        rid = self._send_interrupt()
        return {"method": "control_request/interrupt", "request_id": rid}

    def confirm_cancel(self, timeout: float) -> bool:
        if not self._turn_in_flight or not self.alive:
            return False
        deadline = time.monotonic() + max(0.0, timeout)
        with self._wire_lock:
            self._main_in_turn = True
        try:
            while time.monotonic() < deadline:
                remaining = deadline - time.monotonic()
                line = self.proc.read_stdout_line(timeout=min(TICK, max(0.01, remaining)))
                if line is None:
                    if not self.alive and self.proc.stdout_q.empty():
                        self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
                        return False
                    continue
                text = line.strip()
                if not text:
                    continue
                try:
                    msg = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                earlier = self._earlier_output(msg)
                if earlier is None:
                    if self._check_session_id(msg):
                        return False
                    self.turn_accepted = True
                    continue
                kind = str(msg.get("type") or "")
                if earlier:
                    matched, pending = self._consume_wire_bg(text)
                    # Wait for the result of the cancelled prompt, not of an
                    # earlier turn. Still answer requests, so Claude can continue.
                    if kind in CLAUDE_CONTROL_TYPES:
                        _, rid, subtype = claude_control_parts(msg)
                        if subtype == "can_use_tool":
                            self.proc.send_line({
                                "type": "control_response",
                                "response": {"subtype": "success", "request_id": rid,
                                             "response": {"behavior": "deny",
                                                          "message": "Cancelled by the user"}},
                            })
                        else:
                            send_claude_control_error(self.proc, rid, subtype)
                    elif matched:
                        for notice in pending:
                            self._emit_status(notice)
                    else:
                        self._emit_background(msg)
                    continue
                if self._check_session_id(msg):
                    return False
                if kind in CLAUDE_CONTROL_TYPES:
                    self.turn_accepted = True
                    _, rid, subtype = claude_control_parts(msg)
                    if subtype == "can_use_tool":
                        self.proc.send_line({
                            "type": "control_response",
                            "response": {"subtype": "success", "request_id": rid,
                                         "response": {"behavior": "deny",
                                                      "message": "Cancelled by the user"}},
                        })
                    else:
                        send_claude_control_error(self.proc, rid, subtype)
                elif kind in {"assistant", "stream_event"}:
                    self.turn_accepted = True
                    self._emit_event(text)
                elif kind == "result":
                    if getattr(self, "resume_requested", None) and not getattr(self, "resume_confirmed", False):
                        self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
                        return False
                    self._emit_event(text)
                    if (msg.get("num_turns") or 0) > 0 or not msg.get("is_error"):
                        self.turn_accepted = True
                    if self._steer_uuid:
                        # The first interrupt may leave a queued command.
                        self._prompt_uuid, self._steer_uuid = self._steer_uuid, None
                        self._picked.clear()
                        self._prompt_started = False
                        self._reinterrupt = True
                        continue
                    self._finish_turn_state(clear_in_flight=True)
                    return self.alive
                else:
                    self._emit_event(text)
            return False
        finally:
            self._finish_turn_state(clear_in_flight=False)

    def _observe_tools(self, msg):
        # Parallel tools can finish in any order. A stream fragment and
        # the complete assistant message can announce the same tool.
        if msg.get("type") == "stream_event":
            event = msg.get("event") or {}
            blocks = [event.get("content_block")] if event.get("type") == "content_block_start" else []
        else:
            blocks = (msg.get("message") or {}).get("content") or []
        if not isinstance(blocks, list):
            return
        for block in blocks:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use" and block.get("id"):
                self._active_tools.add(str(block["id"]))
            elif block.get("type") == "tool_result" and block.get("tool_use_id"):
                self._active_tools.discard(str(block["tool_use_id"]))

    def _send_steer(self):
        if not self._prompt_started or not self.session_id:
            return
        text = self._next_steer()
        if text is None:
            return
        with self._wire_lock:
            if not self._wire_active or self._wire_prompt_uuid != self._prompt_uuid:
                self.steering.defer()
                return
            self._queued.clear()
            self._wire_pending = self._steer_uuid = str(uuid.uuid4())
        self.proc.send_line({"type": "user", "uuid": self._steer_uuid,
                             "message": {"role": "user", "content": [{"type": "text", "text": text}]}})

    def run_turn(self, prompt: str, policy: Policy = allow_all,
                 on_tick: Any = None, *, attach_uuid=None) -> TurnResult:
        turn = TurnResult(prompt=prompt, started=time.time(),
                          session_id=self.session_id)
        self._turn = turn
        self._pending = []
        self._waiting_req = None
        self.cancel_requested = False
        self.turn_accepted = False
        self._picked.clear()
        self._active_tools.clear()
        self._steer_uuid = None
        self._prompt_uuid = attach_uuid or str(uuid.uuid4())
        self._prompt_started = False
        self._reinterrupt = False
        try:
            if attach_uuid:
                with self._wire_lock:
                    self._main_in_turn = self._turn_in_flight = True
            else:
                self._begin_turn_state(self._prompt_uuid)
                try:
                    self.proc.send_line({
                        "type": "user",
                        "uuid": self._prompt_uuid,
                        "message": {"role": "user",
                                    "content": [{"type": "text", "text": prompt}]}})
                except OSError:
                    resume = getattr(self, "resume_requested", None)
                    if resume:
                        wait = getattr(self.proc, "wait", None)
                        if wait and self.alive:
                            wait(0.5)
                        if self._missing_session_on_exit(resume):
                            turn.status = "session_unavailable"
                            self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
                            return turn
                    self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
                    raise
            last_tick = 0.0
            while True:
                self._drain_pending()
                self._send_steer()
                now = time.time()
                if on_tick and now - last_tick >= 1.0:
                    last_tick = now
                    on_tick(now - turn.started, turn)
                if not self.alive and self.proc.stdout_q.empty():
                    turn.status = DIED
                    self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
                    break
                line = self.proc.read_stdout_line(timeout=TICK)
                if line is None:
                    continue
                text = line.strip()
                if not text:
                    continue
                try:
                    msg = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                kind = str(msg.get("type") or "")
                subtype = str(msg.get("subtype") or "")
                label = f"{kind}/{subtype}" if subtype else kind
                self._log(label)
                if kind == "control_response" and isinstance(msg.get("response"), dict) and msg["response"].get("request_id") in (
                        "mash-effort-initialize", "mash-effort-get_settings"):
                    self._record_settings(msg["response"])
                    continue
                earlier = self._earlier_output(msg)
                if earlier is None:
                    if self._check_session_id(msg, turn):
                        break
                    self.turn_accepted = True
                    continue
                if earlier:
                    matched, pending = self._consume_wire_bg(text)
                    if kind == "result":
                        # This result ends a turn that Claude started without
                        # this prompt. Claude runs this prompt after that turn.
                        self._log("result/earlier_turn")
                        if matched:
                            for notice in pending:
                                self._emit_status(notice)
                        else:
                            self._emit_background(msg)
                    elif kind in CLAUDE_CONTROL_TYPES:
                        # Answer the requests of an earlier turn too. Claude
                        # starts this prompt only after that turn ends.
                        self._on_control(msg, policy, turn)
                    elif matched:
                        for notice in pending:
                            self._emit_status(notice)
                    else:
                        self._emit_background(msg)
                    continue
                if kind == "result":
                    turn.terminal = msg
                    turn.status = self._classify(msg)
                    if self._is_missing_session_result(msg, getattr(self, "resume_requested", None)):
                        turn.status = "session_unavailable"
                        self._emit_event(text)
                        self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
                        break
                    if self._check_session_id(msg, turn):
                        break
                    if getattr(self, "resume_requested", None) and not getattr(self, "resume_confirmed", False):
                        if turn.status == COMPLETED:
                            turn.status = FAILED
                            turn.errors.append(
                                f"Claude did not confirm resumed session ID {self.resume_requested}."
                            )
                        self._finish_turn_state(clear_in_flight=True, clear_wire_active=True)
                        break
                    self._emit_event(text)
                    if self.cancel_requested:
                        turn.status = CANCELLED
                    if (msg.get("num_turns") or 0) > 0 or not msg.get("is_error"):
                        self.turn_accepted = True
                    if self.steering:
                        self.steering.close()
                    if self._steer_uuid:
                        if self.steering.chat and turn.status == COMPLETED and self._queued.wait(1) and self.alive:
                            self.steering.defer(self._steer_uuid)
                        else:
                            self.steering.resolve("unknown", "Claude did not confirm delivery in this turn.")
                            # Do not reuse a host that might start a second command.
                            if turn.status in (COMPLETED, CANCELLED):
                                self.stop()
                    self._finish_turn_state(clear_in_flight=True)
                    break
                if self._check_session_id(msg, turn):
                    break
                if self.steering and kind in ("user", "assistant", "stream_event"):
                    self._observe_tools(msg)
                self._emit_event(text)
                if kind == "system" and subtype == "init":
                    self.start_info.setdefault("init", msg)
                    self.check_effort(msg.get("effort"))
                    if msg.get("model"):
                        self.resolved_model = str(msg["model"])
                elif kind in CLAUDE_CONTROL_TYPES:
                    self.turn_accepted = True
                    self._on_control(msg, policy, turn)
                elif kind == "assistant":
                    self.turn_accepted = True
                    self._on_assistant(msg, turn)
                elif kind == "stream_event":
                    self.turn_accepted = True
                    turn.tool_events += 0
            return turn
        finally:
            turn.ended = time.time()
            self._turn = None

    @staticmethod
    def _classify(msg: dict[str, Any]) -> str:
        subtype = str(msg.get("subtype") or "")
        if msg.get("is_error"):
            return FAILED
        if subtype == "success" and msg.get("is_error") is False:
            return COMPLETED
        if "interrupt" in subtype or "cancel" in subtype:
            return CANCELLED
        return FAILED

    def _on_assistant(self, msg: dict[str, Any], turn: TurnResult) -> None:
        message = msg.get("message") or {}
        for block in message.get("content") or []:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text":
                turn.text += str(block.get("text") or "")
            elif btype == "thinking":
                turn.reasoning_chars += len(str(block.get("thinking") or ""))
                self._log("assistant/thinking")
            elif btype == "tool_use":
                turn.tool_events += 1
                self._log(f"tool_use/{block.get('name')}")

    def _on_control(self, msg: dict[str, Any], policy: Policy,
                    turn: TurnResult) -> None:
        payload, rid, subtype = claude_control_parts(msg)
        if subtype != "can_use_tool":
            self._log(f"control_request/{subtype}")
            send_claude_control_error(self.proc, rid, subtype)
            return
        tool = str(payload.get("tool_name") or payload.get("tool") or "")
        tool_input = payload.get("input")
        if not isinstance(tool_input, dict):
            tool_input = payload.get("tool_input") or {}
        raw = {"input": tool_input, "request": payload}
        suggestions = payload.get("permission_suggestions") or []
        choices = ["allow", "deny"]
        if tool == "AskUserQuestion":
            questions = []
            for item in tool_input.get("questions") or []:
                if not isinstance(item, dict):
                    continue
                questions.append({
                    "text": str(item.get("question") or ""),
                    "header": item.get("header"),
                    "options": _norm_options(item.get("options")),
                    "multi": bool(item.get("multiSelect")),
                    "raw": item,
                })
            req = self._new_req(QUESTION, rid, tool, target=None,
                                choices=choices, questions=questions, raw=raw)
        else:
            req = self._new_req(PERMISSION, rid, tool,
                                target=_claude_target(tool, tool_input),
                                choices=choices, raw=raw)
        self._log(f"control_request/can_use_tool/{tool}")
        self._handle(req, policy)


def _claude_target(tool: str, tool_input: dict[str, Any]) -> str | None:
    for key in ("file_path", "path", "notebook_path"):
        if tool_input.get(key):
            return str(tool_input[key])
    if tool_input.get("command"):
        return str(tool_input["command"])
    if tool_input.get("url"):
        return str(tool_input["url"])
    return None


# --------------------------------------------------------------------------
# Codex
# --------------------------------------------------------------------------


CODEX_APPROVAL_METHODS = {
    "item/fileChange/requestApproval",
    "item/commandExecution/requestApproval",
    "item/permissions/requestApproval",
    "applyPatchApproval",
    "execCommandApproval",
}

CODEX_FILECHANGE_DECISIONS = ["accept", "acceptForSession", "decline", "cancel"]


class CodexHost(Host):
    provider = "codex"

    HOST_DESCRIPTION = "codex app-server --listen stdio://"

    def __init__(self, *a: Any, approval_policy: str = "untrusted",
                 sandbox: str = "workspace-write",
                 add_history_root: bool = False,
                 config_overrides: dict[str, Any] | None = None,
                 cli_overrides: list[str] | None = None, **kw: Any):
        super().__init__(*a, **kw)
        self.approval_policy = approval_policy
        self.sandbox = sandbox
        self.add_history_root = add_history_root
        self.config_overrides = config_overrides or {}
        self.cli_overrides = ["-c", "features.default_mode_request_user_input=true"] + (cli_overrides or [])
        self.rpc: JsonRpc | None = None
        self.items: dict[str, dict[str, Any]] = {}
        self._seen_questions: set[str] = set()
        self._steer_request: int | None = None
        self._question_steers: set[int] = set()
        self._active_commands: set[str] = set()
        self._start_id: int | None = None
        self._cancel_had_running_command = False

    def build_args(self) -> list[str]:
        args = [which_or_raise("codex")]
        args += self.cli_overrides
        args += ["app-server", "--listen", "stdio://"]
        return args

    def _turn_settings(self, turn):
        self.check_effort(turn.get("reasoningEffort"))
        if isinstance(turn.get("model"), str) and turn["model"]:
            self.resolved_model = turn["model"]

    def thread_config(self) -> dict[str, Any]:
        config: dict[str, Any] = dict(self.config_overrides)
        if self.effort:
            config["model_reasoning_effort"] = self.effort
        if self.add_history_root:
            config.setdefault("sandbox_workspace_write", {})
            config["sandbox_workspace_write"] = {
                **config["sandbox_workspace_write"],
                "writable_roots": [str(self.scene.history)],
            }
        return config

    def start(self, resume: str | None = None) -> dict[str, Any]:
        self._spawn(self.build_args(), self.scene.workspace)
        time.sleep(0.3)
        if not self.alive:
            raise HostStartError(
                f"codex app-server exited at start: exit={self.proc.poll()} "
                f"stderr={self.proc.drain_stderr()[-6:]}")
        self.rpc = JsonRpc(self.proc)
        init_id = self.rpc.request(
            "initialize",
            {"clientInfo": {"name": "mash",
                            "title": "mash", "version": __version__}},
            jsonrpc=False)
        init = self._await_result(init_id, 40)
        if init is None:
            raise HostStartError("codex app-server did not answer initialize")
        self.rpc.notify("initialized", {}, jsonrpc=False)
        params: dict[str, Any] = {
            "cwd": str(self.scene.workspace),
            "approvalPolicy": self.approval_policy,
            "sandbox": self.sandbox,
        }
        config = self.thread_config()
        if config:
            params["config"] = config
        if self.model:
            params["model"] = self.model
        if resume:
            params["threadId"] = resume
            req_id = self.rpc.request("thread/resume", params, jsonrpc=False)
            method = "thread/resume"
        else:
            req_id = self.rpc.request("thread/start", params, jsonrpc=False)
            method = "thread/start"
        started = self._await_result(req_id, 90)
        if started is None:
            raise HostStartError(f"codex {method} produced no result")
        if "error" in started:
            if resume and is_session_not_found(started["error"], session_id=resume):
                raise SessionUnavailableError(f"codex {method} error: {started['error']}")
            raise HostStartError(f"codex {method} error: {started['error']}")
        thread = (started.get("result") or {}).get("thread") or {}
        settings = started.get("result") or {}
        self.check_effort(settings.get("reasoningEffort") or thread.get("reasoningEffort"))
        self.session_id = thread.get("id")
        if resume and self.session_id and self.session_id != resume:
            raise HostResumeError(f"Codex returned session ID {self.session_id}; mash requested {resume}.")
        self.model = thread.get("model") or self.model
        self.resolved_model = settings.get("model") or thread.get("model")
        self.start_info = {
            "args": self.args, "host": self.HOST_DESCRIPTION, "method": method,
            "params": params, "thread": thread,
            "initialize": init.get("result"),
        }
        if not self.session_id:
            raise HostStartError("codex thread has no id")
        return self.start_info

    def _await_result(self, req_id: int, timeout: float) -> dict[str, Any] | None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.rpc.read_message(TICK)
            if msg is None:
                if not self.alive:
                    return None
                continue
            if msg.get("id") == req_id and ("result" in msg or "error" in msg):
                return msg
            if _is_server_request(msg):
                self.rpc.respond(msg.get("id"), {}, jsonrpc=False)
            self._remember_item(msg)
        return None

    def _remember_item(self, msg: dict[str, Any]) -> None:
        params = msg.get("params")
        if not isinstance(params, dict):
            return
        item = params.get("item")
        if isinstance(item, dict) and item.get("id"):
            self.items[str(item["id"])] = item

    def _send_reply(self, req: Req, decision: Decision) -> None:
        method = req.name
        if method == "item/tool/requestUserInput":
            answers: dict[str, Any] = {}
            for question in req.questions:
                qid = str(question.get("id") or question.get("text") or "q")
                value = _codex_answer(decision.answers or {}, question, "")
                answers[qid] = {"answers": [str(value)]}
            payload: Any = {"answers": answers}
            req.reply = payload
            self.rpc.respond(req.rid, payload, jsonrpc=False)
            return
        if method == "agentMessage.questions":
            text = _codex_answer_text(req.questions, decision.answers or {})
            params = {"threadId": self.session_id,
                      "expectedTurnId": req.ids.get("turnId") or self.turn_id,
                      "input": [{"type": "text", "text": text}]}
            req.reply = params
            steer_id = self.rpc.request("turn/steer", params, jsonrpc=False)
            self._question_steers.add(steer_id)
            if getattr(self, "on_event", None):
                self.on_event("question_answer", text)
            return
        if method == "mcpServer/elicitation/request":
            action = "accept" if decision.action == "allow" else "decline"
            req.reply = {"action": action}
            self.rpc.respond(req.rid, {"action": action}, jsonrpc=False)
            return
        if method == "item/permissions/requestApproval":
            payload = {"permissions": (req.raw.get("params") or {}).get(
                "permissions") or {}, "scope": "turn"}
            if decision.action == "deny":
                payload = {"permissions": {}, "scope": "turn"}
            req.reply = payload
            self.rpc.respond(req.rid, payload, jsonrpc=False)
            return
        if decision.choice:
            value = decision.choice
        elif decision.action == "deny":
            value = "decline"
        else:
            value = "accept"
        req.reply = {"decision": value}
        self.rpc.respond(req.rid, {"decision": value}, jsonrpc=False)

    def _steer_response(self, msg):
        if (self._steer_request is None or msg.get("id") != self._steer_request
                or "method" in msg or self.steering is None):
            return False
        self._steer_request = None
        result = msg.get("result")
        if "error" in msg:
            error = str(msg["error"]).lower()
            if any(s in error for s in ("no active turn", "turn has ended", "turn is not active",
                                        "turn already completed", "no turn in progress")):
                self.steering.defer()
            else:
                self.steering.resolve("not_sent", "Codex refused the mid-turn message.")
        elif isinstance(result, dict) and result.get("turnId") == self.turn_id:
            self.steering.resolve("applied")
        else:
            self.steering.resolve("unknown", "Codex did not confirm the turn ID.")
        return True

    def _finish_steer(self, deadline):
        # A terminal notification can overtake the reply to turn/steer.
        while self._steer_request is not None and time.monotonic() < deadline:
            msg = self.rpc.read_message(min(TICK, max(0.01, deadline - time.monotonic())))
            if msg is None:
                if not self.alive:
                    break
                continue
            if _is_server_request(msg):
                self.proc.send_line({"id": msg["id"], "error": {
                    "code": -32800, "message": "The turn ended."}})
            else:
                self._steer_response(msg)
        self._steer_request = None

    def _has_running_command(self) -> bool:
        waiting_item = None
        if self._waiting_req is not None and self._waiting_req.kind == PERMISSION:
            waiting_item = str((self._waiting_req.ids or {}).get("itemId") or "")
        return any(item_id != waiting_item for item_id in self._active_commands)

    def cancel_turn(self) -> dict[str, Any]:
        self._cancel_had_running_command = self._has_running_command()
        self.note_cancel()
        if self._waiting_req is not None:
            req, self._waiting_req = self._waiting_req, None
            if req.name == "item/tool/requestUserInput":
                self.proc.send_line({"id": req.rid, "error": {
                    "code": -32800, "message": "Cancelled by the user"}})
            elif req.name != "agentMessage.questions":
                choice = ("cancel" if "cancel" in req.choices
                          else ("decline" if "decline" in req.choices else None))
                self._apply(req, Decision.deny("Cancelled by the user", choice=choice))
        params = {"threadId": self.session_id, "turnId": self.turn_id}
        if self.turn_id:
            self.rpc.request("turn/interrupt", params, jsonrpc=False)
        return {"method": "turn/interrupt", "params": params}

    def confirm_cancel(self, timeout: float) -> bool:
        if not self._turn_in_flight or not self.alive:
            return False
        # FR-7.11a: Codex turn/interrupt ends the turn without stopping a shell
        # command that already started, so escalate to the process group.
        if self._cancel_had_running_command:
            return False
        deadline = time.monotonic() + max(0.0, timeout)
        while time.monotonic() < deadline:
            remaining = deadline - time.monotonic()
            msg = self.rpc.read_message(min(TICK, max(0.01, remaining)))
            if msg is None:
                if not self.alive and self.proc.stdout_q.empty():
                    self._turn_in_flight = False
                    return False
                continue
            if self._steer_response(msg):
                continue
            if self.turn_id is None and msg.get("id") == self._start_id:
                if "error" in msg:
                    self._turn_in_flight = False
                    return self.alive
                turn_id = ((msg.get("result") or {}).get("turn") or {}).get("id")
                if isinstance(turn_id, str) and turn_id:
                    self.turn_id = turn_id
                    self.turn_accepted = True
                    self.rpc.request("turn/interrupt",
                                     {"threadId": self.session_id, "turnId": self.turn_id},
                                     jsonrpc=False)
                continue
            if _is_server_request(msg):
                method = str(msg.get("method") or "")
                rid = msg.get("id")
                if method == "item/tool/requestUserInput":
                    self.proc.send_line({"id": rid, "error": {
                        "code": -32800, "message": "Cancelled by the user"}})
                elif method == "mcpServer/elicitation/request":
                    self.rpc.respond(rid, {"action": "decline"}, jsonrpc=False)
                elif method == "item/permissions/requestApproval":
                    self.rpc.respond(rid, {"permissions": {}, "scope": "turn"}, jsonrpc=False)
                elif method in CODEX_APPROVAL_METHODS:
                    self.rpc.respond(rid, {"decision": "cancel"}, jsonrpc=False)
                else:
                    self.rpc.respond(rid, {}, jsonrpc=False)
                continue
            method = str(msg.get("method") or "")
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            event_turn = params.get("turnId") or (params.get("turn") or {}).get("id")
            thread = params.get("threadId")
            if (event_turn and self.turn_id and event_turn != self.turn_id) or (thread and thread != self.session_id):
                continue
            if method == "item/started":
                item = params.get("item")
                if isinstance(item, dict) and item.get("type") == "commandExecution":
                    return False
            elif ((method == "turn/completed" and self.turn_id and event_turn == self.turn_id)
                  or (method == "turn/failed" and (not event_turn or event_turn == self.turn_id))):
                self._turn_in_flight = False
                self._finish_steer(deadline)
                return self.alive
        return False

    def run_turn(self, prompt: str, policy: Policy = allow_all,
                 on_tick: Any = None) -> TurnResult:
        turn = TurnResult(prompt=prompt, started=time.time(),
                          session_id=self.session_id)
        self._turn = turn
        self._pending = []
        self._waiting_req = None
        self.cancel_requested = False
        self.turn_accepted = False
        self._seen_questions = set()
        self._steer_request = None
        self._question_steers.clear()
        self._active_commands.clear()
        self._active_tools.clear()
        self._cancel_had_running_command = False
        self.turn_id = None
        try:
            start_id = self.rpc.request(
                "turn/start",
                {"threadId": self.session_id,
                 "input": [{"type": "text", "text": prompt}],
                 **({"effort": self.effort} if self.effort else {})}, jsonrpc=False)
            self._start_id = start_id
            self._turn_in_flight = True
            early_events = deque()
            last_tick = 0.0
            while True:
                self._drain_pending()
                now = time.time()
                if on_tick and now - last_tick >= 1.0:
                    last_tick = now
                    on_tick(now - turn.started, turn)
                if self.turn_id and not early_events:
                    text = self._next_steer()
                    if text is not None:
                        self._steer_request = self.rpc.request("turn/steer", {
                            "threadId": self.session_id, "expectedTurnId": self.turn_id,
                            "input": [{"type": "text", "text": text}]}, jsonrpc=False)
                if self.turn_id and early_events:
                    msg = early_events.popleft()
                else:
                    if not self.alive and self.proc.stdout_q.empty():
                        turn.status = DIED
                        self._turn_in_flight = False
                        break
                    msg = self.rpc.read_message(TICK)
                if msg is None:
                    continue
                if msg.get("id") == start_id and "result" in msg:
                    result_turn = (msg.get("result") or {}).get("turn") or {}
                    turn_id = result_turn.get("id")
                    if not isinstance(turn_id, str) or not turn_id:
                        turn.errors.append("Codex returned no turn ID.")
                        turn.status = FAILED
                        self._turn_in_flight = False
                        break
                    self.turn_id = turn.turn_id = turn_id
                    self._turn_settings(result_turn)
                    self.turn_accepted = True
                    self._log("turn/start:result")
                    continue
                if msg.get("id") == start_id and "error" in msg:
                    turn.errors.append(f"turn/start error: {msg['error']}")
                    turn.status = FAILED
                    self._turn_in_flight = False
                    break
                if not self.turn_id:
                    if msg.get("method"):
                        early_events.append(msg)
                    continue
                if self._steer_response(msg):
                    continue
                if msg.get("id") in self._question_steers and "error" in msg:
                    turn.errors.append(f"Cannot return the user answer: {msg['error']}")
                    turn.status = FAILED
                    self._turn_in_flight = False
                    break
                method = str(msg.get("method") or "")
                params = msg.get("params") if isinstance(msg.get("params"),
                                                         dict) else {}
                event_turn = params.get("turnId") or (params.get("turn") or {}).get("id")
                thread = params.get("threadId")
                request = _is_server_request(msg)
                if (event_turn and event_turn != self.turn_id) or (thread and thread != self.session_id):
                    if request:
                        self.proc.send_line({"id": msg["id"], "error": {
                            "code": -32602, "message": "The request does not match the active Codex turn."}})
                    continue
                self._remember_item(msg)
                if method:
                    self._log(method)
                if request and method:
                    self._on_server_request(msg, method, params, policy)
                    continue
                self._turn_settings(params.get("turn") or {})
                if method == "item/agentMessage/delta":
                    turn.text += str(params.get("delta") or "")
                elif method in {"item/started", "item/completed"}:
                    self._on_item(method, params, turn, policy)
                elif method in {"item/reasoning/delta",
                                "item/agentReasoning/delta"}:
                    turn.reasoning_chars += len(str(params.get("delta") or ""))
                elif method == "turn/completed" and event_turn == self.turn_id:
                    turn.terminal = params
                    status = ((params.get("turn") or {}).get("status")
                              or "failed")
                    if status == "completed":
                        turn.status = COMPLETED
                    elif status in {"interrupted", "cancelled", "aborted"}:
                        turn.status = CANCELLED
                    else:
                        turn.status = status
                    self._turn_in_flight = False
                    break
                elif method == "turn/failed":
                    turn.terminal = params
                    turn.status = FAILED
                    self._turn_in_flight = False
                    break
            if self.steering:
                self.steering.close()
                self._finish_steer(time.monotonic() + 1)
            if self.cancel_requested and turn.status in (FAILED, TIMEOUT, COMPLETED):
                turn.status = CANCELLED
            return turn
        finally:
            turn.ended = time.time()
            self._turn = None

    def _on_item(self, method: str, params: dict[str, Any], turn: TurnResult,
                 policy: Policy) -> None:
        item = params.get("item")
        if not isinstance(item, dict):
            return
        itype = str(item.get("type") or "")
        item_id = str(item.get("id") or params.get("itemId") or "")
        if itype == "commandExecution":
            # A background process can outlive this turn. Track it for Stop
            # without holding turn/steer until the process exits.
            if method == "item/started":
                self._active_commands.add(item_id)
                turn.tool_events += 1
            elif method == "item/completed":
                self._active_commands.discard(item_id)
        elif itype in {"fileChange", "mcpToolCall", "dynamicToolCall", "toolCall",
                       "webSearch", "collabAgentToolCall", "imageGeneration", "imageView"}:
            if method == "item/started":
                if item_id:
                    self._active_tools.add(item_id)
                turn.tool_events += 1
            elif method == "item/completed" and item_id:
                self._active_tools.discard(item_id)
        if itype == "reasoning" and method == "item/completed":
            turn.reasoning_chars += len(json.dumps(item.get("summary") or ""))
        if itype != "agentMessage":
            return
        questions = item.get("questions")
        if not questions:
            return
        key = str(item.get("id") or "")
        if key in self._seen_questions:
            self._log("agentMessage.questions/duplicate")
            return
        self._seen_questions.add(key)
        norm = []
        for entry in questions:
            if not isinstance(entry, dict):
                continue
            # Codex async questions put the text in `title`.
            norm.append({
                "id": entry.get("id"),
                "answer_key": _codex_answer_key(entry, len(norm)),
                "text": str(entry.get("question") or entry.get("title")
                            or entry.get("header") or ""),
                "header": entry.get("header") or entry.get("title"),
                "options": _norm_options(entry.get("options")),
                "multi": bool(entry.get("multiSelect")),
                "free_text": not entry.get("options"),
                "raw": entry,
            })
        req = self._new_req(
            QUESTION, key, "agentMessage.questions",
            choices=["turn/steer user text"], questions=norm,
            ids={"threadId": params.get("threadId"),
                 "turnId": params.get("turnId") or self.turn_id,
                 "itemId": key},
            raw={"delivery": item.get("delivery"), "item": item})
        self._log("question/agentMessage.questions")
        self._handle(req, policy)

    def _on_server_request(self, msg: dict[str, Any], method: str,
                           params: dict[str, Any], policy: Policy) -> None:
        rid = msg.get("id")
        if method == "item/tool/requestUserInput":
            norm = []
            for entry in params.get("questions") or []:
                if not isinstance(entry, dict):
                    continue
                norm.append({
                    "id": entry.get("id"),
                    "answer_key": _codex_answer_key(entry, len(norm)),
                    "text": str(entry.get("question") or entry.get("title")
                                or entry.get("header") or ""),
                    "header": entry.get("header"),
                    "options": _norm_options(entry.get("options")),
                    "multi": False,
                    "free_text": bool(entry.get("isOther"))
                                 or not entry.get("options"),
                    "raw": entry,
                })
            req = self._new_req(
                QUESTION, rid, method, choices=["answers"], questions=norm,
                ids={"threadId": params.get("threadId"),
                     "turnId": params.get("turnId"),
                     "itemId": params.get("itemId"),
                     "isBlocking": params.get("isBlocking")},
                raw={"params": params})
            self._log("question/item/tool/requestUserInput")
            self._handle(req, policy)
            return
        if method in CODEX_APPROVAL_METHODS or method == (
                "mcpServer/elicitation/request"):
            item = self.items.get(str(params.get("itemId") or ""), {})
            choices = list(params.get("availableDecisions") or [])
            if not choices and method == "item/fileChange/requestApproval":
                choices = list(CODEX_FILECHANGE_DECISIONS)
            req = self._new_req(
                PERMISSION, rid, method,
                target=_codex_target(params, item), choices=choices,
                ids={"threadId": params.get("threadId"),
                     "turnId": params.get("turnId"),
                     "itemId": params.get("itemId")},
                raw={"params": params, "item": item})
            self._log(f"permission/{method}")
            self._handle(req, policy)
            return
        self._log(f"server_request/{method}")
        self.rpc.respond(rid, {}, jsonrpc=False)


def _command_text(command: Any) -> str:
    """Return a command as the user would type it."""
    if isinstance(command, list):
        return shlex.join(str(part) for part in command)
    return str(command)


def _codex_target(params: dict[str, Any], item: dict[str, Any]) -> str | None:
    if params.get("command"):
        return _command_text(params["command"])
    if item.get("command"):
        return _command_text(item["command"])
    changes = item.get("changes")
    if isinstance(changes, list):
        paths = [c.get("path") for c in changes if isinstance(c, dict)]
        if paths:
            return ", ".join(str(p) for p in paths)
    if params.get("grantRoot"):
        return f"grantRoot={params['grantRoot']}"
    return None


def _codex_answer_key(question, index):
    question_id = question.get("id")
    return f"id:{question_id}" if question_id else f"position:{index}"


def _codex_answer(answers, question, default=None):
    key = question.get("answer_key")
    if key in answers:
        return answers[key]
    text = question.get("text")
    return answers.get(str(question.get("id") or text or "q"), answers.get(text, default))


def _codex_answer_text(questions: list[dict[str, Any]],
                       answers: dict[str, Any]) -> str:
    if len(questions) == 1:
        answer = _codex_answer(answers, questions[0])
        if answer is not None:
            return str(answer)
    lines = []
    for question in questions:
        text = question.get("text") or ""
        lines.append(f"{text} {_codex_answer(answers, question, '')}".strip())
    return "\n".join(lines) if lines else json.dumps(answers)


# --------------------------------------------------------------------------
# Grok
# --------------------------------------------------------------------------


class GrokHost(Host):
    provider = "grok"

    HOST_DESCRIPTION = ("grok agent --no-leader stdio with client filesystem "
                        "methods fs/read_text_file and fs/write_text_file")

    def __init__(self, *a: Any, allowed_roots: list[Path] | None = None,
                 advertise_terminal: bool = False, **kw: Any):
        super().__init__(*a, **kw)
        self.rpc: JsonRpc | None = None
        self.advertise_terminal = advertise_terminal
        roots = allowed_roots if allowed_roots is not None else [self.scene.workspace]
        self.allowed_roots = [Path(os.path.realpath(p)) for p in roots]
        home = Path(self.env.get("HOME") or Path.home())
        grok_home = Path(self.env.get("GROK_HOME") or os.environ.get("GROK_HOME") or home / ".grok")
        claude_home = Path(self.env.get("CLAUDE_CONFIG_DIR") or os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude")
        skill_roots = [grok_home / "skills", grok_home / "bundled" / "skills",
                       claude_home / "skills", claude_home / "plugins" / "cache",
                       home / ".agents" / "skills"]
        self.allowed_read_roots = list(self.allowed_roots)
        for root in skill_roots:
            root = root if root.is_absolute() else self.scene.workspace / root
            # Keep both forms when a configured skill directory itself is a symlink.
            self.allowed_read_roots.extend([Path(os.path.abspath(root)), Path(os.path.realpath(root))])
        self.allowed_read_roots = list(dict.fromkeys(self.allowed_read_roots))
        self.fs_rejections: list[dict[str, Any]] = []
        self.unexpected_methods: list[str] = []
        self._prompt_id: int | None = None
        self._approved_writes = []

    def build_args(self) -> list[str]:
        args = [which_or_raise("grok"), "agent", "--no-leader"]
        if self.model:
            args += ["--model", self.model]
        if self.effort:
            args += ["--reasoning-effort", self.effort]
        return args + ["stdio"]

    def client_capabilities(self) -> dict[str, Any]:
        caps: dict[str, Any] = {"fs": {"readTextFile": True,
                                       "writeTextFile": True}}
        if self.advertise_terminal:
            caps["terminal"] = True
        return caps

    def start(self, resume: str | None = None) -> dict[str, Any]:
        self._spawn(self.build_args(), self.scene.workspace)
        time.sleep(0.4)
        if not self.alive:
            raise HostStartError(
                f"grok agent stdio exited at start: exit={self.proc.poll()} "
                f"stderr={self.proc.drain_stderr()[-6:]}")
        self.rpc = JsonRpc(self.proc)
        init_id = self.rpc.request("initialize", {
            "protocolVersion": 1,
            "clientCapabilities": self.client_capabilities(),
            "clientInfo": {"name": "mash", "version": __version__}})
        init = self._await_result(init_id, 60)
        if init is None or "result" not in init:
            raise HostStartError(f"grok initialize failed: {init}")
        error = grok_support_error(init["result"].get("_meta", {}).get("agentVersion"))
        if error:
            raise HostStartError(error)
        params: dict[str, Any] = {"cwd": str(self.scene.workspace),
                                  "mcpServers": [], "_meta": {"yoloMode": False}}
        if resume:
            params["sessionId"] = resume
            method = "session/load"
        else:
            method = "session/new"
        sess_id = self.rpc.request(method, params)
        started = self._await_result(sess_id, 120)
        if started is None:
            raise HostStartError(f"grok {method} failed: {started}")
        if "error" in started:
            sign_in = grok_auth_error(started["error"], self.args[0] if self.args else "grok")
            if sign_in:
                raise HostStartError(sign_in)
            if resume and is_session_not_found(started["error"], session_id=resume,
                                               allow_acp_resource_not_found=True):
                raise SessionUnavailableError(f"grok {method} failed: {started}")
            raise HostStartError(f"grok {method} failed: {started}")
        if "result" not in started or not isinstance(started["result"], dict):
            if resume:
                raise HostResumeError(f"Grok {method} returned an invalid result for {resume}: {started}")
            raise HostStartError(f"grok {method} failed: {started}")
        result = started["result"]
        reported_id = result.get("sessionId")
        if resume:
            if reported_id is not None:
                if not isinstance(reported_id, str) or reported_id != resume:
                    raise HostResumeError(f"Grok returned session ID {reported_id!r}; mash requested {resume!r}.")
                self.session_id = reported_id
            else:
                self.session_id = resume
        else:
            self.session_id = reported_id if isinstance(reported_id, str) and reported_id else None
        # Grok can ignore CLI model/effort flags when creating an ACP session.
        # Apply the saved choices through ACP and check the reported values.
        for key, value in (("model", self.model), ("reasoning_effort", self.effort)):
            if value is None:
                continue
            rid = self.rpc.request("session/set_config_option", {
                "sessionId": self.session_id, "configId": key, "value": value})
            configured = self._await_result(rid, 20)
            if configured is None or "error" in configured:
                raise HostStartError(f"Grok could not apply {key}: {value}.")
            result = {**result, **(configured.get("result") or {})}
            if config_option(result, key).get("currentValue") != value:
                raise HostStartError(f"Grok did not confirm {key}: {value}.")
        models = result.get("models") or {}
        self.resolved_model = config_option(result, "model").get("currentValue") or self.model or models.get("currentModelId")
        self.check_effort(config_option(result, "reasoning_effort").get("currentValue"))
        self.start_info = {
            "args": self.args, "host": self.HOST_DESCRIPTION, "method": method,
            "client_capabilities": self.client_capabilities(),
            "allowed_write_roots": [str(p) for p in self.allowed_roots],
            "allowed_read_roots": [str(p) for p in self.allowed_read_roots],
            "initialize": init.get("result"),
            "session": {k: v for k, v in result.items()
                             if k != "models"},
            "model": self.model,
            "grok_home": os.environ.get("GROK_HOME") or self.env.get(
                "GROK_HOME") or str(Path.home() / ".grok"),
        }
        if not self.session_id:
            raise HostStartError("grok session has no id")
        return self.start_info

    def _await_result(self, req_id: int, timeout: float) -> dict[str, Any] | None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.rpc.read_message(TICK)
            if msg is None:
                if not self.alive:
                    return None
                continue
            if msg.get("id") == req_id and ("result" in msg or "error" in msg):
                return msg
            if _is_server_request(msg):
                self._basic_server_reply(msg)
        return None

    def _basic_server_reply(self, msg: dict[str, Any]) -> None:
        method = str(msg.get("method") or "")
        params = msg.get("params") or {}
        if method == "fs/read_text_file":
            self._on_server_request(msg, method, params, allow_all, TurnResult())
            return
        self.rpc.proc.send_line({"jsonrpc": "2.0", "id": msg["id"],
            "error": {"code": -32601, "message": "Method is not available during session setup."}})

    def resolve_path(self, raw: str) -> Path:
        path = Path(raw)
        return (path if path.is_absolute() else self.scene.workspace / path).resolve()

    # -- filesystem allow-list (FR-5.10b, FR-6.12b) ----------------------
    def native_write_key(self, params):
        raw = (params.get("toolCall") or {}).get("rawInput") or {}
        path, content = raw.get("file_path"), raw.get("content")
        if raw.get("variant") == "SearchReplace":
            old, new = raw.get("old_string"), raw.get("new_string")
            replace_all = raw.get("replace_all", False)
            if not isinstance(old, str) or not old or not isinstance(new, str) or type(replace_all) is not bool:
                return None
            try:
                if not isinstance(path, str) or not self.path_allowed(path)[0]:
                    return None
                before = self.resolve_path(path).read_text(encoding="utf-8")
            except (OSError, ValueError):
                return None
            count = before.count(old)
            if count == 0 or (not replace_all and count != 1):
                return None
            content = before.replace(old, new, -1 if replace_all else 1)
        elif raw.get("variant") != "Write":
            return None
        return self.write_key(params.get("sessionId"), path, content)

    def write_key(self, session, path, content):
        if session != self.session_id or not isinstance(path, str) or not isinstance(content, str):
            return None
        try:
            if not self.path_allowed(path)[0]:
                return None
            # Include both forms, so a changed symlink cannot reuse approval.
            lexical = Path(path) if Path(path).is_absolute() else self.scene.workspace / path
            return (session, os.path.abspath(lexical), str(self.resolve_path(path)), content)
        except (OSError, ValueError):
            return None

    def path_allowed(self, raw: str, *, read: bool = False) -> tuple[bool, str]:
        if not raw:
            return False, "empty path"
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = self.scene.workspace / candidate
        normalized = Path(os.path.normpath(str(candidate)))
        real = Path(os.path.realpath(str(candidate)))
        roots = self.allowed_read_roots if read else self.allowed_roots
        for probe, label in ((normalized, "normalized"), (real, "resolved")):
            inside = any(probe == root or root in probe.parents
                         for root in roots)
            if not inside:
                return False, (f"{label} path {probe} is outside the allowed "
                               f"roots")
        return True, "inside the allowed roots"

    def _send_reply(self, req: Req, decision: Decision) -> None:
        if req.kind == QUESTION:
            answers = {}
            for question in req.questions:
                text = question.get("text") or ""
                answers[text] = (decision.answers or {}).get(text, "")
            payload = {"outcome": "accepted", "answers": answers,
                       "partial_answers": {}}
            if decision.action == "deny":
                payload = {"outcome": "cancelled", "answers": {},
                           "partial_answers": {}}
            req.reply = payload
            self.rpc.respond(req.rid, payload)
            return
        if req.kind == FS_WRITE:
            if decision.action == "allow":
                ok, reason = self.path_allowed(str(req.target))
                if not ok:
                    self.rpc.proc.send_line({"jsonrpc": "2.0", "id": req.rid,
                        "error": {"code": -32000, "message": reason}})
                    return
                target = self.resolve_path(str(req.target))
                try:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(str(req.raw.get("content") or ""), encoding="utf-8")
                except (OSError, ValueError) as exc:
                    self.rpc.proc.send_line({"jsonrpc": "2.0", "id": req.rid,
                        "error": {"code": -32000, "message": str(exc)}})
                    return
                req.reply = {"written": True}
                self.rpc.respond(req.rid, {})
            else:
                req.reply = {"refused": decision.reason}
                self.rpc.proc.send_line({
                    "jsonrpc": "2.0", "id": req.rid,
                    "error": {"code": -32000, "message": decision.reason}})
            return
        if req.kind == PERMISSION:
            option = decision.choice
            if option is None:
                wanted = ({"allow_once"}
                          if decision.action == "allow"
                          else {"reject_once", "reject_always"})
                for entry in (req.raw.get("params") or {}).get("options") or []:
                    if isinstance(entry, dict) and entry.get("kind") in wanted:
                        option = entry.get("optionId")
                        break
            if option not in req.choices:
                raise RuntimeError("Grok sent no matching permission choice.")
            params = req.raw.get("params") or {}
            selected = next(o for o in params.get("options", []) if o.get("optionId") == option)
            tool = params.get("toolCall") or {}
            if selected.get("kind") in {"allow_once", "allow_always"}:
                key = getattr(req, '_write_key', None)
                if key and key == self.native_write_key(params):
                    self._approved_writes.append((tool.get("toolCallId"), key))
            payload = {"outcome": {"outcome": "selected", "optionId": option}}
            req.reply = payload
            self.rpc.respond(req.rid, payload)
            return
        req.reply = {}
        self.rpc.respond(req.rid, {})

    def cancel_turn(self) -> dict[str, Any]:
        self._approved_writes.clear()
        self.note_cancel()
        if self._waiting_req is not None:
            req, self._waiting_req = self._waiting_req, None
            if req.kind == PERMISSION:
                self.rpc.respond(req.rid, {"outcome": {"outcome": "cancelled"}})
            else:
                self._apply(req, Decision.deny("Cancelled by the user"))
        params = {"sessionId": self.session_id}
        self.rpc.notify("session/cancel", params)
        return {"method": "session/cancel", "params": params}

    def confirm_cancel(self, timeout: float) -> bool:
        if not self._turn_in_flight or not self.alive:
            return False
        deadline = time.monotonic() + max(0.0, timeout)
        while time.monotonic() < deadline:
            remaining = deadline - time.monotonic()
            msg = self.rpc.read_message(min(TICK, max(0.01, remaining)))
            if msg is None:
                if not self.alive and self.proc.stdout_q.empty():
                    self._turn_in_flight = False
                    return False
                continue
            if msg.get("id") == self._prompt_id and ("result" in msg or "error" in msg):
                if "error" not in msg:
                    self.turn_accepted = True
                self._turn_in_flight = False
                return self.alive
            if _is_server_request(msg):
                self.turn_accepted = True
                method = str(msg.get("method") or "")
                rid = msg.get("id")
                if method == "session/request_permission":
                    self.rpc.respond(rid, {"outcome": {"outcome": "cancelled"}})
                elif method == "_x.ai/ask_user_question":
                    self.rpc.respond(rid, {"outcome": "cancelled", "answers": {}, "partial_answers": {}})
                else:
                    self.rpc.proc.send_line({
                        "jsonrpc": "2.0", "id": rid,
                        "error": {"code": -32800, "message": "Cancelled by the user"}})
            elif str(msg.get("method") or "") in {"session/update", "_x.ai/session_notification"}:
                self.turn_accepted = True
        return False

    def run_turn(self, prompt: str, policy: Policy = allow_all,
                 on_tick: Any = None) -> TurnResult:
        self._approved_writes.clear()
        try:
            return self._run_turn(prompt, policy, on_tick)
        finally:
            self._approved_writes.clear()

    def _run_turn(self, prompt: str, policy: Policy = allow_all,
                 on_tick: Any = None) -> TurnResult:
        turn = TurnResult(prompt=prompt, started=time.time(),
                          session_id=self.session_id)
        self._turn = turn
        self._pending = []
        self._waiting_req = None
        self.cancel_requested = False
        self.turn_accepted = False
        try:
            self._prompt_id = self.rpc.request(
                "session/prompt", {"sessionId": self.session_id,
                                   "prompt": [{"type": "text", "text": prompt}]})
            self._turn_in_flight = True
            turn.turn_id = str(self._prompt_id)
            last_tick = 0.0
            while True:
                self._drain_pending()
                now = time.time()
                if on_tick and now - last_tick >= 1.0:
                    last_tick = now
                    on_tick(now - turn.started, turn)
                if not self.alive and self.proc.stdout_q.empty():
                    turn.status = DIED
                    self._turn_in_flight = False
                    break
                msg = self.rpc.read_message(TICK)
                if msg is None:
                    continue
                method = str(msg.get("method") or "")
                params = msg.get("params") if isinstance(msg.get("params"),
                                                         dict) else {}
                if msg.get("id") == self._prompt_id and ("result" in msg
                                                         or "error" in msg):
                    turn.terminal = msg
                    if "error" in msg:
                        turn.status = FAILED
                        turn.errors.append(json.dumps(msg["error"]))
                    else:
                        stop = str((msg.get("result") or {}).get("stopReason")
                                   or "")
                        if stop in {"end_turn", "cancelled"}:
                            self.turn_accepted = True
                        turn.status = {"end_turn": COMPLETED,
                                       "max_tokens": FAILED,
                                       "cancelled": CANCELLED,
                                       "refusal": FAILED}.get(stop, stop or FAILED)
                    self._turn_in_flight = False
                    break
                if _is_server_request(msg) and method:
                    self.turn_accepted = True
                    self._on_server_request(msg, method, params, policy, turn)
                    continue
                if method:
                    self._log(method if method != "session/update"
                              else f"session/update/{_grok_update_kind(params)}")
                if method in {"session/update", "_x.ai/session_notification"}:
                    self.turn_accepted = True
                    self._on_update(params, turn)
            if self.cancel_requested and turn.status in (FAILED, TIMEOUT,
                                                         COMPLETED):
                turn.status = CANCELLED
            return turn
        finally:
            turn.ended = time.time()
            self._turn = None

    def _on_update(self, params: dict[str, Any], turn: TurnResult) -> None:
        update = params.get("update")
        if not isinstance(update, dict):
            return
        if update.get("status") in {"completed", "failed"}:
            self._approved_writes = [(tool, key) for tool, key in self._approved_writes
                                     if tool != update.get("toolCallId")]
        self.check_effort(config_option(update, "reasoning_effort").get("currentValue"))
        self.resolved_model = config_option(update, "model").get("currentValue") or self.resolved_model
        kind = str(update.get("sessionUpdate") or "")
        if kind == "agent_message_chunk":
            turn.text += str((update.get("content") or {}).get("text") or "")
        elif kind == "agent_thought_chunk":
            turn.reasoning_chars += len(
                str((update.get("content") or {}).get("text") or ""))
        elif kind == "tool_call":
            turn.tool_events += 1

    def _on_server_request(self, msg: dict[str, Any], method: str,
                           params: dict[str, Any], policy: Policy,
                           turn: TurnResult) -> None:
        rid = msg.get("id")
        if method == "fs/read_text_file":
            raw = str(params.get("path") or "")
            ok, why = self.path_allowed(raw, read=True)
            self._log("fs/read_text_file")
            if not ok:
                self.fs_rejections.append({"method": method, "path": raw,
                                           "reason": why})
                self.rpc.proc.send_line({
                    "jsonrpc": "2.0", "id": rid,
                    "error": {"code": -32001, "message": why}})
                return
            try:
                body = self.resolve_path(raw).read_text(encoding="utf-8")
                if params.get("line") is not None or params.get("limit") is not None:
                    start = max(0, int(params.get("line", 1)) - 1)
                    lines = body.splitlines(keepends=True)
                    end = start + int(params["limit"]) if params.get("limit") is not None else None
                    body = "".join(lines[start:end])
            except (OSError, ValueError) as exc:
                self.rpc.proc.send_line({
                    "jsonrpc": "2.0", "id": rid,
                    "error": {"code": -32002, "message": str(exc)}})
                return
            self.rpc.respond(rid, {"content": body})
            return
        if method == "fs/write_text_file":
            raw = str(params.get("path") or "")
            ok, why = self.path_allowed(raw)
            self._log("fs/write_text_file")
            if not ok:
                self.fs_rejections.append({"method": method, "path": raw,
                                           "reason": why})
                self._new_req(FS_WRITE, rid, method, target=raw,
                              choices=[], ids={"allowed": False},
                              raw={"reason": why}).decision = "rejected_by_path_check"
                self.rpc.proc.send_line({
                    "jsonrpc": "2.0", "id": rid,
                    "error": {"code": -32001, "message": why}})
                return
            key = self.write_key(params.get("sessionId"), raw, params.get("content"))
            matches = [entry for entry in self._approved_writes if entry[1] == key] if key else []
            # Ambiguous requests use the normal host prompt. Never keep stale
            # approvals for this path after a filesystem request.
            if key:
                self._approved_writes = [entry for entry in self._approved_writes if entry[1][0:2] != key[0:2]]
            req = self._new_req(
                FS_WRITE, rid, method, target=raw,
                choices=["host approve", "host deny"],
                ids={"allowed": True, "sessionId": params.get("sessionId"),
                     "approved_write": len(matches) == 1},
                raw={"content": params.get("content"),
                     "params": {k: v for k, v in params.items()
                                     if k != "content"}})
            self._handle(req, policy)
            return
        if method == "_x.ai/ask_user_question":
            norm = []
            entries = params.get("questions")
            if not entries and (params.get("question") or params.get("prompt")):
                entries = [params]
            for entry in entries or []:
                if not isinstance(entry, dict):
                    continue
                norm.append({
                    "text": str(entry.get("question") or entry.get("prompt")
                                or entry.get("text") or ""),
                    "header": entry.get("header"),
                    "options": _norm_options(entry.get("options")
                                             or entry.get("choices")),
                    "multi": bool(entry.get("multiSelect")
                                  or entry.get("allow_multiple")),
                    "raw": entry,
                })
            req = self._new_req(
                QUESTION, rid, method, choices=["accepted", "cancelled"],
                questions=norm,
                ids={"sessionId": params.get("sessionId")},
                raw={"params": params})
            self._log("question/_x.ai/ask_user_question")
            self._handle(req, policy)
            return
        if method == "session/request_permission":
            tool_call = params.get("toolCall") or {}
            req = self._new_req(
                PERMISSION, rid, method,
                target=json.dumps(tool_call.get("rawInput") or
                                  tool_call.get("title") or {})[:600],
                choices=[str(o.get("optionId")) for o in
                         (params.get("options") or []) if isinstance(o, dict)],
                ids={"sessionId": params.get("sessionId"),
                     "toolCallId": tool_call.get("toolCallId")},
                raw={"params": params})
            req._write_key = self.native_write_key(params)
            self._log("permission/session/request_permission")
            self._handle(req, policy)
            return
        if method.startswith("terminal/"):
            self.unexpected_methods.append(method)
            self._log(f"unexpected/{method}")
            self.rpc.proc.send_line({
                "jsonrpc": "2.0", "id": rid,
                "error": {"code": -32601,
                          "message": "mash does not advertise terminal"}})
            return
        self._log(f"server_request/{method}")
        self.rpc.respond(rid, {})


def _grok_update_kind(params: dict[str, Any]) -> str:
    update = params.get("update")
    if isinstance(update, dict):
        return str(update.get("sessionUpdate") or "unknown")
    return "unknown"


HOSTS = {"claude": ClaudeHost, "codex": CodexHost, "grok": GrokHost}

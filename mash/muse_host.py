"""Muse (Muse Code MSP) provider host.

Host program: `muse serve` over stdio (Muse Session Protocol, JSON-RPC 2.0).
One process and one durable session per mash role. Sessions start with
approval mode `promptUnmatched`; mash relays each approval and user question.

Server-initiated `approval/request` / `userInput/request` messages and the
`approval/requested` / `userInput/requested` view notifications describe the
same logical request. Mash shows one prompt per approval or question ID. The
decision travels on the command lane (`approval/decide`, `userInput/answer`);
the immediate reply to a server request is an admission ack. The authoritative
outcome is `approval/resolved` / `userInput/settled`.
"""

from __future__ import annotations

import copy
import json
import secrets
import time
import uuid
from collections import deque
from typing import Any

from . import __version__
from .hosts import (
    TICK,
    Host,
    HostStartError,
    HostResumeError,
    SessionUnavailableError,
    is_session_not_found,
)
from .protocol import (
    CANCELLED,
    COMPLETED,
    DIED,
    FAILED,
    PERMISSION,
    QUESTION,
    Decision,
    Policy,
    Req,
    TurnResult,
    allow_all,
)
from .transport import JsonRpc, spawn, which_or_raise

APPROVED = {"approved", "approvedForSession", "approvedPolicyAmendment"}
DENIED = {"denied", "deniedPolicyAmendment", "abort", "timedOut"}


def command_id() -> str:
    """Make a UUIDv7 command ID (also used as the fresh turn's turnId)."""
    value = ((int(time.time() * 1000) << 80) | (7 << 76)
             | (secrets.randbits(12) << 64) | (2 << 62)
             | secrets.randbits(62))
    return str(uuid.UUID(int=value))


def validate_answer(question: dict[str, Any], answer: Any) -> None:
    """Check a typed answer before it is sent to Muse."""
    if not isinstance(answer, dict) or len(answer) != 1:
        raise ValueError("Supply one answer for each Muse question ID.")
    if "freeText" in answer:
        text = answer["freeText"]
        if not isinstance(text, str) or len(text) > 500:
            raise ValueError("Enter no more than 500 characters.")
        return
    if question["multi"]:
        labels = answer.get("selectedLabels")
        if (not isinstance(labels, list)
                or any(not isinstance(label, str) for label in labels)
                or len(set(labels)) != len(labels)):
            raise ValueError("Select each option no more than once.")
        minimum, maximum = question.get("min"), question.get("max")
        if minimum is not None and len(labels) < minimum:
            raise ValueError(f"Select at least {minimum} options.")
        if maximum is not None and len(labels) > maximum:
            raise ValueError(f"Select no more than {maximum} options.")
    else:
        labels = [answer.get("selectedLabel")]
    if any(label not in question["options"] for label in labels):
        raise ValueError("Select an option from the list.")


def question_answer(question: dict[str, Any], raw: str) -> dict[str, Any]:
    """Convert UI input to a typed answer without splitting option labels."""
    options = question["options"]
    text = raw.strip()
    parts = [part.strip() for part in text.split(",")]
    if text in options:
        labels = [text]
    elif parts and all(part.isdigit() and 1 <= int(part) <= len(options)
                       for part in parts) and (question["multi"] or len(parts) == 1):
        labels = [options[int(part) - 1] for part in parts]
    else:
        answer = {"freeText": raw}
        validate_answer(question, answer)
        return answer
    answer = ({"selectedLabels": labels} if question["multi"]
              else {"selectedLabel": labels[0]})
    validate_answer(question, answer)
    return answer


def _subject_target(subject: Any) -> str | None:
    if not isinstance(subject, dict):
        return None
    for key in ("path", "command", "target", "url"):
        if subject.get(key):
            return str(subject[key])
    tool = subject.get("toolName")
    kind = subject.get("kind")
    if tool or kind:
        return str(tool or kind)
    return None


def _subject_summary(subject: Any) -> str:
    if not isinstance(subject, dict):
        return "Not supplied"
    parts = [str(subject.get("kind") or "tool")]
    target = _subject_target(subject)
    if target:
        parts.append(target)
    return ": ".join(parts)


class MuseHost(Host):
    """One `muse serve` process and one MSP session for one mash role."""

    provider = "muse"

    HOST_DESCRIPTION = "muse serve with MSP approvalMode promptUnmatched"

    def __init__(self, *a: Any, **kw: Any):
        super().__init__(*a, **kw)
        self.rpc: JsonRpc | None = None
        self._approvals: dict[str, dict[str, Any]] = {}
        self._questions: dict[str, dict[str, Any]] = {}
        self._seen_items: set[str] = set()
        self._commands: dict[Any, tuple[str, str]] = {}
        self._command_payloads: dict[Any, dict[str, Any]] = {}
        self._inbox: deque[dict[str, Any]] = deque()
        self._resumed_pending: dict[str, list[dict[str, Any]]] = {
            "approvals": [], "userInputs": []}

    # -- startup -----------------------------------------------------------
    def build_args(self) -> list[str]:
        return [which_or_raise("muse"), "serve"]

    def _on_wire_event(self, channel: str, line: str) -> None:
        on_event = getattr(self, "on_event", None)
        if on_event is None:
            return
        if channel == "stdout" and self._turn is not None:
            try:
                parsed = json.loads(line)
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                # Keep raw wire output for debug mode; run_turn feeds ordered
                # events to Activity and chat capture after gap recovery.
                on_event("wire", line)
                return
        on_event(channel, line)

    def _spawn(self, args: list[str], cwd: Any) -> None:
        self.args = args
        self.proc = spawn(args, cwd=cwd, trace_path=self.trace, env=self.env,
                          on_event=self._on_wire_event)

    def _await(self, req_id: Any, timeout: float) -> dict[str, Any] | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            assert self.rpc is not None
            msg = self.rpc.read_message(TICK)
            if msg is None:
                if not self.alive:
                    return None
                continue
            if msg.get("id") == req_id and ("result" in msg or "error" in msg):
                return msg
            self._park(msg)
        return None

    def _park(self, msg: dict[str, Any]) -> None:
        """Ack a server request seen outside a turn; stash resume payloads."""
        if not isinstance(msg, dict):
            return
        rid, method = msg.get("id"), msg.get("method")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if rid is not None and method in ("approval/request", "userInput/request"):
            if self.rpc is not None:
                self.rpc.respond(rid, {})
            key = "approvals" if method == "approval/request" else "userInputs"
            self._resumed_pending[key].append(params)
            self._log(f"parked/{method}")

    def start(self, resume: str | None = None) -> dict[str, Any]:
        if self.effort:
            raise HostStartError("Muse has no verified effort choices.")
        self._approvals = {}
        self._questions = {}
        self._resumed_pending = {"approvals": [], "userInputs": []}
        self._spawn(self.build_args(), self.scene.workspace)
        time.sleep(0.4)
        if not self.alive:
            err = self.proc.drain_stderr()
            raise HostStartError(
                f"muse host exited at start: exit={self.proc.poll()} "
                f"stderr={err[-6:]}")
        self.rpc = JsonRpc(self.proc)
        rid = self.rpc.request("initialize", {
            "clientInfo": {"name": "mash", "version": __version__},
            "capabilities": {"userInputDialogs": True}})
        init = self._await(rid, 30)
        if init is None:
            raise HostStartError("muse serve did not answer initialize")
        if "error" in init:
            raise HostStartError(f"muse initialize error: {init['error']}")
        self.rpc.notify("initialized")
        if resume:
            result = self._resume(resume)
            method = "session/resume"
        else:
            result = self._start_session()
            method = "session/start"
        session = result.get("session") or {}
        self.session_id = session.get("sessionId")
        if not self.session_id:
            raise HostStartError(f"muse {method} returned no session ID")
        if resume and self.session_id != resume:
            raise HostResumeError("Muse did not resume the requested session.")
        reported = session.get("modelId")
        if self.model and reported != self.model:
            raise HostStartError(
                f"muse session uses model {reported}; mash requested {self.model}.")
        self.resolved_model = (reported or None) or self.model
        mode = ((session.get("approvalMode") or {}).get("mode")
                if isinstance(session.get("approvalMode"), dict) else None)
        if mode and mode != "promptUnmatched":
            raise HostStartError(
                f"muse session uses approval mode {mode}; mash requires promptUnmatched.")
        self.start_info = {"args": self.args, "host": self.HOST_DESCRIPTION,
                           "method": method,
                           "initialize": init.get("result"),
                           "session": session}
        return self.start_info

    def _start_session(self) -> dict[str, Any]:
        assert self.rpc is not None
        params: dict[str, Any] = {"commandId": command_id(),
                                  "workspaceRoot": str(self.scene.workspace),
                                  "approvalMode": "promptUnmatched"}
        if self.model:
            params["modelId"] = self.model
        rid = self.rpc.request("session/start", params)
        msg = self._await(rid, 60)
        if msg is None:
            raise HostStartError("muse session/start produced no result")
        if "error" in msg:
            raise HostStartError(f"muse session/start error: {msg['error']}")
        return msg.get("result") or {}

    def _resume(self, session_id: str) -> dict[str, Any]:
        assert self.rpc is not None
        rid = self.rpc.request("session/resume",
                               {"commandId": command_id(),
                                "sessionId": session_id})
        msg = self._await(rid, 60)
        if msg is None:
            raise HostStartError("muse session/resume produced no result")
        if "error" in msg:
            if is_session_not_found(msg["error"], session_id=session_id):
                raise SessionUnavailableError(f"muse session/resume error: {msg['error']}")
            raise HostStartError(f"muse session/resume error: {msg['error']}")
        result = msg.get("result") or {}
        if (not isinstance(result, dict) or not isinstance(result.get("session"), dict)
                or result["session"].get("sessionId") != session_id):
            raise HostResumeError("Muse did not resume the requested session.")
        pending = self._list_pending(session_id)
        self._resumed_pending["approvals"] = pending.get("approvals", [])
        self._resumed_pending["userInputs"] = pending.get("userInputs", [])
        return result

    def _list_pending(self, session_id: str) -> dict[str, list[dict[str, Any]]]:
        assert self.rpc is not None
        try:
            rid = self.rpc.request("approval/listPending", {"sessionId": session_id})
            msg = self._await(rid, 30)
        except (OSError, ValueError) as exc:
            raise HostResumeError(f"Muse pending-request check failed: {exc}") from exc
        if msg is None:
            raise HostResumeError("Muse pending-request check timed out. Resume stopped.")
        if "error" in msg:
            raise HostResumeError(f"Muse pending-request check failed: {msg['error']}")
        result = msg.get("result")
        if (not isinstance(result, dict)
                or any(not isinstance(result.get(key), list)
                       for key in ("approvals", "userInputs"))
                or any(not isinstance(item, dict) for key in ("approvals", "userInputs")
                       for item in result[key])):
            raise HostResumeError("Muse returned an invalid pending-request list. Resume stopped.")
        for key, id_key in (("approvals", "approvalId"), ("userInputs", "userInputId")):
            for item in result[key]:
                if (not isinstance(item.get(id_key), str) or not item[id_key]
                        or item.get("sessionId") != session_id):
                    raise HostResumeError("Muse returned an invalid pending request. Resume stopped.")
        return {key: result[key] for key in ("approvals", "userInputs")}

    # -- turns -------------------------------------------------------------
    def cancel_turn(self) -> dict[str, Any]:
        self.note_cancel()
        if self._waiting_req is not None:
            req, self._waiting_req = self._waiting_req, None
            try:
                if req.kind == QUESTION:
                    self._apply(req, Decision.cancel())
                elif req.kind == PERMISSION:
                    self._apply(req, Decision.deny("Cancelled by the user"))
            except ValueError:
                pass
        params: dict[str, Any] = {"commandId": command_id(),
                                  "sessionId": self.session_id}
        if self.turn_id:
            params["turnId"] = self.turn_id
        assert self.rpc is not None
        self.rpc.request("turn/cancel", params)
        return {"method": "turn/cancel", "params": params}

    def confirm_cancel(self, timeout: float) -> bool:
        if not self._turn_in_flight or not self.alive or self.rpc is None:
            return False
        deadline = time.monotonic() + max(0.0, timeout)
        start_id = getattr(self, "_start_id", None)
        while time.monotonic() < deadline:
            remaining = deadline - time.monotonic()
            msg = self._inbox.popleft() if self._inbox else self.rpc.read_message(min(TICK, max(0.01, remaining)))
            if msg is None:
                if not self._inbox and not self.alive and self.proc.stdout_q.empty():
                    self._turn_in_flight = False
                    return False
                continue
            if not isinstance(msg, dict):
                continue
            if self.turn_id is None and msg.get("id") == start_id and ("result" in msg or "error" in msg):
                if "error" in msg:
                    self._turn_in_flight = False
                    return self.alive
                turn_id = (msg.get("result") or {}).get("turnId")
                if turn_id:
                    self.turn_id = str(turn_id)
                    self.turn_accepted = True
                    self.rpc.request("turn/cancel", {
                        "commandId": command_id(), "sessionId": self.session_id,
                        "turnId": self.turn_id})
                continue
            method = str(msg.get("method") or "")
            if method and msg.get("id") is not None and "result" not in msg and "error" not in msg:
                self.rpc.respond(msg["id"], {})
                continue
            if method == "turn/completed":
                params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
                if params.get("sessionId") and params["sessionId"] != self.session_id:
                    continue
                turn_id = str(params.get("turnId") or "")
                if self.turn_id and turn_id and turn_id != self.turn_id:
                    continue
                self._turn_in_flight = False
                return self.alive
        return False

    def run_turn(self, prompt: str, policy: Policy = allow_all,
                 on_tick: Any = None) -> TurnResult:
        if self.effort:
            raise HostStartError("Muse has no verified effort choices.")
        turn = TurnResult(prompt=prompt, started=time.time(),
                          session_id=self.session_id)
        self._turn = turn
        self._pending = []
        self._waiting_req = None
        self.cancel_requested = False
        self.turn_accepted = False
        self.turn_id = None
        self._seen_items = set()
        self._commands = {}
        self._command_payloads = {}
        self._inbox.clear()
        seen_cursors: set[tuple[str, str]] = set()
        assert self.rpc is not None
        try:
            for params in self._resumed_pending["approvals"]:
                self._on_approval(params, None, policy, turn)
            for params in self._resumed_pending["userInputs"]:
                self._on_user_input(params, None, policy, turn)
            self._resumed_pending = {"approvals": [], "userInputs": []}
            payload: dict[str, Any] = {"commandId": command_id(),
                                       "sessionId": self.session_id,
                                       "input": [{"type": "text", "text": prompt}]}
            start_id = self.rpc.request("turn/start", payload)
            self._start_id = start_id
            self._turn_in_flight = True
            before_start: list[dict[str, Any]] = []
            terminal_received = False
            last_tick = 0.0
            while True:
                self._drain_pending()
                now = time.time()
                if on_tick and now - last_tick >= 1.0:
                    last_tick = now
                    on_tick(now - turn.started, turn)
                if terminal_received and any(time.monotonic() >= command["deadline"]
                                             for command in self._command_payloads.values()):
                    turn.errors.append("Muse did not confirm a reply command. Log acceptance stopped.")
                    turn.status = FAILED
                    self._turn_in_flight = False
                    break
                if not self._inbox and not self.alive and self.proc.stdout_q.empty():
                    turn.status = DIED
                    self._turn_in_flight = False
                    break
                msg = self._inbox.popleft() if self._inbox else self.rpc.read_message(TICK)
                if msg is None:
                    continue
                if not isinstance(msg, dict):
                    continue
                if msg.get("id") == start_id and ("result" in msg or "error" in msg):
                    if "error" in msg:
                        self._emit_event(msg, "", {})
                        turn.errors.append(f"turn/start error: {msg['error']}")
                        turn.status = FAILED
                        self._turn_in_flight = False
                        break
                    result = msg.get("result") or {}
                    if result.get("turnId"):
                        self.turn_id = str(result["turnId"])
                        turn.turn_id = self.turn_id
                        self.turn_accepted = True
                    else:
                        turn.errors.append("Muse returned no turn ID.")
                        turn.status = FAILED
                        self._turn_in_flight = False
                        break
                    self._inbox.extend(before_start)
                    before_start.clear()
                    self._log(f"turn/start:{result.get('disposition') or 'started'}")
                    continue
                if msg.get("id") in self._commands and ("result" in msg or "error" in msg):
                    outcome = self._on_command_result(msg, turn)
                    if outcome == "failed":
                        turn.status = FAILED
                        self._turn_in_flight = False
                        break
                    if terminal_received and not self._commands:
                        self._turn_in_flight = False
                        break
                    continue
                method = str(msg.get("method") or "")
                params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
                if not self.turn_id:
                    before_start.append(msg)
                    continue
                if params.get("sessionId") and params["sessionId"] != self.session_id:
                    continue
                if params.get("turnId") and str(params["turnId"]) != self.turn_id:
                    continue
                item = params.get("item")
                if (isinstance(item, dict) and item.get("turnId")
                        and str(item["turnId"]) != self.turn_id):
                    continue
                if method:
                    self._log(method)
                if method and msg.get("id") is not None and "result" not in msg and "error" not in msg:
                    self._on_server_request(msg, method, params, policy, turn)
                    continue
                cursor = params.get("viewCursor")
                if cursor:
                    # Muse can give a live notification, such as session/statusChanged,
                    # the same cursor as the next journal event. A replayed event has
                    # the same cursor and method, so use both as the key.
                    key = (str(cursor), method)
                    if key in seen_cursors:
                        continue
                    seen_cursors.add(key)
                self._emit_event(msg, method, params)
                self._on_notification(method, params, turn, policy)
                if method == "turn/completed":
                    turn_id = str(params.get("turnId") or "")
                    if self.turn_id and turn_id and turn_id != self.turn_id:
                        continue
                    turn.terminal = params
                    terminal = str(params.get("terminal") or "")
                    if terminal == "completed":
                        turn.status = COMPLETED
                    elif terminal == "cancelled":
                        turn.status = CANCELLED
                    else:
                        turn.status = FAILED
                        error = params.get("error")
                        if error:
                            message = error.get("message") if isinstance(error, dict) else None
                            turn.errors.append(str(message or error)[:500])
                    if self.cancel_requested:
                        turn.status = CANCELLED
                    terminal_received = True
                    if turn.status == COMPLETED and self._commands:
                        continue
                    self._turn_in_flight = False
                    break
            if self.cancel_requested:
                turn.status = CANCELLED
            turn.ended = time.time()
            return turn
        finally:
            self._turn = None

    def _reply_command(self, method: str, target: str, payload: dict[str, Any],
                       retries: int = 0) -> None:
        assert self.rpc is not None
        saved = copy.deepcopy(payload)
        rid = self.rpc.request(method, saved)
        self._commands[rid] = (method, target)
        self._command_payloads[rid] = {"params": saved, "retries": retries,
                                      "deadline": time.monotonic() + 30}

    def _on_command_result(self, msg: dict[str, Any], turn: TurnResult) -> str:
        kind, target = self._commands.pop(msg.get("id"), ("command", ""))
        command = self._command_payloads.pop(msg.get("id"), None)
        if "error" in msg:
            error = msg["error"]
            data = error.get("data") if isinstance(error, dict) else None
            if (command and command["retries"] == 0 and isinstance(data, dict)
                    and data.get("retryable") is True and not self.cancel_requested):
                # MSP commandId is the idempotency key. Keep every field unchanged.
                self._reply_command(kind, target, command["params"], retries=1)
                turn.event_log.append({"ts": time.time(), "type": "command/retry",
                                       "method": kind, "commandId": command["params"]["commandId"],
                                       "error": error})
                self._log(f"{kind}/retry")
                if getattr(self, "on_event", None):
                    self.on_event("stderr", f"Muse reported a retryable {kind} error. Mash is retrying the same command ID once.")
                return "retry"
            self._emit_event(msg, "", {})
            turn.errors.append(f"{kind} error: {msg['error']}")
            self._log(f"{kind}/error")
            return "failed"
        else:
            self._log(f"{kind}/accepted:{target}")
            return "accepted"

    def _on_server_request(self, msg: dict[str, Any], method: str,
                           params: dict[str, Any], policy: Policy,
                           turn: TurnResult) -> None:
        rid = msg.get("id")
        if method == "approval/request":
            assert self.rpc is not None
            self.rpc.respond(rid, {})
            self._on_approval(params, rid, policy, turn)
            return
        if method == "userInput/request":
            assert self.rpc is not None
            self.rpc.respond(rid, {})
            self._on_user_input(params, rid, policy, turn)
            return
        self._log(f"server_request/{method}")
        assert self.rpc is not None
        self.rpc.respond(rid, {})

    def _on_notification(self, method: str, params: dict[str, Any],
                         turn: TurnResult, policy: Policy) -> None:
        if method in ("approval/requested", "approvalUpdated",
                      "approval/updated", "approval/resolved"):
            self._on_approval_event(method, params, policy, turn)
        elif method in ("userInput/requested", "userInput/settled"):
            self._on_user_input_event(method, params, turn, policy)
        elif method == "item/completed":
            self._on_item(params, turn)
        elif method == "item/delta":
            self._log("item/delta")
        elif method == "view/gap":
            self._recover_gap(params, turn, policy)
        elif method.startswith("session/") or method.startswith("turn/"):
            self._log(method)

    # -- approvals ---------------------------------------------------------
    def _choice_meta(self, params: dict[str, Any]) -> list[dict[str, Any]]:
        out = []
        for entry in params.get("availableChoices") or []:
            if not isinstance(entry, dict):
                continue
            out.append({"choiceId": str(entry.get("choiceId") or ""),
                        "decision": str(entry.get("decision") or ""),
                        "scope": str(entry.get("scope") or ""),
                        "label": str(entry.get("label") or entry.get("choiceId") or ""),
                        "acceptsFeedback": bool(entry.get("acceptsFeedback"))})
        return [entry for entry in out if entry["choiceId"]]

    def _on_approval(self, params: dict[str, Any], rid: Any,
                     policy: Policy, turn: TurnResult) -> None:
        aid = str(params.get("approvalId") or "")
        if not aid:
            self._log("approval/request:missing-id")
            return
        record = self._approvals.get(aid)
        if record is not None:
            record["rids"].append(rid)
            self._log("approval/request:duplicate")
            return
        subject = params.get("subject") if isinstance(params.get("subject"), dict) else {}
        choices = self._choice_meta(params)
        record = {"params": params, "rids": [rid], "choices": choices,
                  "requirement": params.get("currentRequirementId"),
                  "decided": False, "resolved": False}
        self._approvals[aid] = record
        req = self._new_req(
            PERMISSION, rid, "approval/request",
            target=_subject_target(subject),
            choices=[entry["choiceId"] for entry in choices],
            ids={"sessionId": params.get("sessionId"),
                 "approvalId": aid,
                 "itemId": params.get("itemId"),
                 "toolCallId": params.get("toolCallId"),
                 "muse_decisions": {entry["choiceId"]: entry["decision"]
                                    for entry in choices},
                 "muse_scopes": {entry["choiceId"]: entry["scope"]
                                 for entry in choices}},
            raw={"params": {"options": [
                {"optionId": entry["choiceId"],
                 "name": (entry["label"] + f" (scope: {entry['scope']})"
                          if entry["scope"] else entry["label"])}
                for entry in choices]},
                "subject": subject,
                "summary": _subject_summary(subject),
                "toolName": params.get("toolName"),
                "requirementId": params.get("currentRequirementId")})
        self._log("permission/approval/request")
        self._handle(req, policy)

    def _on_approval_event(self, method: str, params: dict[str, Any],
                           policy: Policy, turn: TurnResult) -> None:
        aid = str(params.get("approvalId") or "")
        record = self._approvals.get(aid)
        if method in ("approval/requested", "approval/updated"):
            if record is None:
                if isinstance(params, dict) and params.get("approvalId"):
                    self._on_approval(params, None, policy, turn)
                return
            new_requirement = params.get("currentRequirementId")
            if new_requirement and new_requirement != record["requirement"]:
                record["requirement"] = new_requirement
                record["choices"] = self._choice_meta(params) or record["choices"]
                if record["decided"] and not record["resolved"]:
                    # A new stage needs a fresh decision with the new token.
                    record["decided"] = False
                    req = self._new_req(
                        PERMISSION, None, "approval/request",
                        target=_record_target(record),
                        choices=[entry["choiceId"] for entry in record["choices"]],
                        ids={"sessionId": params.get("sessionId"),
                             "approvalId": aid,
                             "stage": True,
                             "muse_decisions": {
                                 entry["choiceId"]: entry["decision"]
                                 for entry in record["choices"]},
                             "muse_scopes": {
                                 entry["choiceId"]: entry["scope"]
                                 for entry in record["choices"]}},
                        raw={"params": {"options": [
                            {"optionId": entry["choiceId"], "name": entry["label"]}
                            for entry in record["choices"]]},
                            "summary": _subject_summary(
                                record["params"].get("subject"))})
                    self._log("permission/approval/request:next-stage")
                    self._handle(req, policy)
            return
        if method == "approval/resolved":
            if record is not None:
                record["resolved"] = True
            self._log(f"approval/resolved:{params.get('decision') or 'unknown'}")

    def _send_reply(self, req: Req, decision: Decision) -> None:
        assert self.rpc is not None
        if req.kind == PERMISSION and req.name == "approval/request":
            self._decide_approval(req, decision)
            return
        if req.kind == QUESTION and req.name == "userInput/request":
            self._answer_user_input(req, decision)
            return
        raise ValueError(f"muse cannot reply to {req.name}")

    def _decide_approval(self, req: Req, decision: Decision) -> None:
        assert self.rpc is not None
        aid = str((req.ids or {}).get("approvalId") or "")
        record = self._approvals.get(aid)
        if record is None:
            raise ValueError("muse approval is no longer pending.")
        choices = record["choices"]
        choice_id = decision.choice
        if choice_id is None:
            if decision.action == "deny":
                choice_id = next(
                    (entry["choiceId"] for entry in choices
                     if entry["decision"] in DENIED), None)
            else:
                choice_id = next(
                    (entry["choiceId"] for entry in choices
                     if entry["decision"] in APPROVED
                     and entry["scope"] == "once"
                     and entry["decision"] != "approvedPolicyAmendment"), None)
            if choice_id is None:
                raise ValueError("Muse sent no matching permission choice.")
        known = [entry["choiceId"] for entry in choices]
        if choice_id not in known or choice_id not in (req.choices or known):
            raise ValueError("Muse sent no matching permission choice.")
        entry = next((item for item in choices if item["choiceId"] == choice_id),
                     {"acceptsFeedback": False})
        # _send_reply runs when a delayed decision is applied, so read the
        # current stage token here instead of trusting the request snapshot.
        payload: dict[str, Any] = {
            "approvalId": aid, "choiceId": choice_id,
            "commandId": command_id(),
            "requirementId": record["requirement"],
            "sessionId": self.session_id}
        if decision.action == "deny" and entry.get("acceptsFeedback"):
            payload["feedback"] = decision.reason
        req.reply = {"choiceId": choice_id}
        self._reply_command("approval/decide", aid, payload)
        record["decided"] = True

    # -- user questions ----------------------------------------------------
    def _norm_questions(self, params: dict[str, Any]) -> list[dict[str, Any]]:
        norm = []
        for entry in params.get("questions") or []:
            if not isinstance(entry, dict):
                continue
            options = entry.get("options") or []
            labels = [str(opt.get("label") or "")
                      for opt in options if isinstance(opt, dict)]
            selection = entry.get("selection") or {}
            norm.append({
                "id": str(entry.get("id") or ""),
                "text": str(entry.get("question") or ""),
                "header": str(entry.get("header") or ""),
                "options": labels,
                "multi": selection.get("mode") == "multiple",
                "min": selection.get("minSelections"),
                "max": selection.get("maxSelections"),
                "raw": entry,
            })
        return [entry for entry in norm if entry["id"] and entry["text"]]

    def _on_user_input(self, params: dict[str, Any], rid: Any,
                       policy: Policy, turn: TurnResult) -> None:
        uid = str(params.get("userInputId") or "")
        if not uid:
            self._log("userInput/request:missing-id")
            return
        if uid in self._questions:
            self._log("userInput/request:duplicate")
            return
        questions = self._norm_questions(params)
        self._questions[uid] = {"params": params, "questions": questions,
                                "settled": False}
        req = self._new_req(
            QUESTION, rid, "userInput/request",
            choices=["answer", "cancel"], questions=questions,
            ids={"sessionId": params.get("sessionId"), "userInputId": uid,
                 "itemId": params.get("itemId"),
                 "toolCallId": params.get("toolCallId")},
            raw={"params": params})
        self._log("question/userInput/request")
        self._handle(req, policy)

    def _on_user_input_event(self, method: str, params: dict[str, Any],
                             turn: TurnResult, policy: Policy) -> None:
        uid = str(params.get("userInputId") or "")
        if method == "userInput/requested":
            self._on_user_input(params, None, policy, turn)
            return
        if method == "userInput/settled":
            record = self._questions.get(uid)
            if record is not None:
                record["settled"] = True
            self._log(f"userInput/settled:{params.get('outcome') or 'unknown'}")

    def _answer_user_input(self, req: Req, decision: Decision) -> None:
        assert self.rpc is not None
        uid = str((req.ids or {}).get("userInputId") or "")
        record = self._questions.get(uid)
        if record is None:
            raise ValueError("muse question is no longer pending.")
        if decision.action == "cancel":
            payload = {"commandId": command_id(), "sessionId": self.session_id,
                       "userInputId": uid}
            req.reply = {"cancelled": True}
            self._reply_command("userInput/cancel", uid, payload)
            return
        answers = []
        given = decision.answers or {}
        for entry in record["questions"]:
            answer = given.get(entry["id"])
            validate_answer(entry, answer)
            answers.append({**answer, "questionId": entry["id"]})
        payload = {"answers": answers, "commandId": command_id(),
                   "sessionId": self.session_id, "userInputId": uid}
        req.reply = {"answers": len(answers)}
        self._reply_command("userInput/answer", uid, payload)

    # -- items and recovery ------------------------------------------------
    def _on_item(self, params: dict[str, Any], turn: TurnResult) -> None:
        item = params.get("item")
        if not isinstance(item, dict):
            return
        kind = str(item.get("kind") or "")
        item_id = str(item.get("id") or item.get("itemId") or "")
        if kind == "agentMessage":
            if item_id and item_id not in self._seen_items:
                self._seen_items.add(item_id)
                turn.text += str(item.get("text") or "")
            self._log("item/agentMessage")
        elif kind == "reasoning":
            text = str(item.get("text") or "")
            if not text:
                summary = item.get("summary") or []
                text = "\n".join(str(part) for part in summary)
            turn.reasoning_chars += len(text)
            self._log("item/reasoning")
        elif kind in ("toolCall", "userShell", "subagent", "workflow",
                      "reminderChild"):
            turn.tool_events += 1
            self._log(f"item/{kind}:{item.get('tool') or item.get('status') or ''}")
        else:
            self._log(f"item/{kind or 'unknown'}")

    def _emit_event(self, msg: dict[str, Any], method: str,
                    params: dict[str, Any]) -> None:
        """Forward a current-turn notification to the UI in turn order."""
        on_event = getattr(self, "on_event", None)
        if on_event is None or (not method and not msg.get("error")):
            return
        if method == "item/completed":
            item = params.get("item")
            if isinstance(item, dict):
                item_id = str(item.get("id") or item.get("itemId") or "")
                if item_id and item_id in self._seen_items:
                    return
        on_event("event", json.dumps(msg, ensure_ascii=False))

    def _recover_gap(self, params: dict[str, Any], turn: TurnResult,
                     policy: Policy) -> None:
        after = params.get("after")
        if not after or not isinstance(after, str):
            return
        assert self.rpc is not None
        self._log("view/gap")
        cursor: str | None = after
        events: list[dict[str, Any]] = []
        live = list(self._inbox)
        self._inbox.clear()
        visited = set()
        try:
            while cursor:
                if cursor in visited:
                    raise ValueError("Muse repeated a history cursor. Task work stopped.")
                visited.add(cursor)
                rid = self.rpc.request("view/page", {
                    "sessionId": self.session_id, "cursor": cursor,
                    "limit": 200, "direction": "forward"})
                end = time.monotonic() + 30
                page = None
                while time.monotonic() < end:
                    msg = self.rpc.read_message(TICK)
                    if msg is None:
                        if not self.alive:
                            return
                        continue
                    if msg.get("id") == rid and ("result" in msg or "error" in msg):
                        if "error" in msg:
                            raise ValueError(f"Muse history read failed: {msg['error']}")
                        page = msg.get("result")
                        break
                    live.append(msg)
                if page is None:
                    raise ValueError("Muse history read timed out. Task work stopped.")
                events.extend(event for event in page.get("events", [])
                              if isinstance(event, dict))
                cursor = page.get("nextCursor")
        finally:
            # Use the main turn loop for recovered events and buffered replies.
            # It handles completion, command results, and duplicate cursors.
            self._inbox.extend(events)
            self._inbox.extend(live)


def _record_target(record: dict[str, Any]) -> str | None:
    params = record.get("params") or {}
    return _subject_target(params.get("subject"))


# Register the adapter on the shared host table. Importing this module has
# to work before or after mash.hosts, so the import above stays one-way
# (muse_host -> hosts) and registration happens here, not in hosts.py.
from .hosts import HOSTS as _HOSTS  # noqa: E402

_HOSTS[MuseHost.provider] = MuseHost

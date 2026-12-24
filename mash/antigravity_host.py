"""Run one ACP process and one session for each Mash role.

AntigravityHost runs `agy acp`. OpenCodeHost in `opencode_host.py` uses the
same ACP flow with different class attributes.
"""

import contextlib
import re
import time

from . import __version__
from .hosts import (HOSTS, TICK, Host, HostResumeError, HostStartError, SessionUnavailableError,
                    _is_server_request)
from .models import EffortOptions, ModelCatalog, _choices, _levels, config_option
from .protocol import (CANCELLED, COMPLETED, DIED, FAILED, PERMISSION, QUESTION,
                       Decision, Scene, TurnResult, allow_all)
from .transport import JsonRpc, which_or_raise

FORM = "elicitation/create"
APPROVAL = "session/request_permission"


def _questions(schema, *, label="Antigravity", other_suffix="_other", header_title=False, other_adds=False):
    """Map the native question form to questions and wire values.

    `other_suffix` names the optional free-text field of each question.
    With `header_title`, the field title is a short header and the field
    description is the question text. With `other_adds`, the provider adds
    the free text of a multiple-choice question to the selected options.
    """
    if schema.get("type") != "object" or not isinstance(schema.get("properties"), dict):
        raise ValueError(f"{label} sent an invalid form.")
    fields = schema["properties"]
    required = schema.get("required") or []
    questions = []
    for key, field in fields.items():
        if key.endswith(other_suffix) and key[:-len(other_suffix)] in fields:
            continue
        kind = field.get("type")
        multi = kind == "array"
        if kind not in {"array", "string"}:
            raise ValueError(f"{label} sent an unsupported form field.")
        choices = field.get("items", {}) if multi else field
        rows = choices.get("oneOf") or choices.get("anyOf") or []
        labels = [row["title"] for row in rows] if rows else choices.get("enum", [])
        values = [row["const"] for row in rows] if rows else labels
        if (not all(isinstance(v, str) for v in [*labels, *values])
                or len(values) != len(set(values))
                or (multi and not labels)):
            raise ValueError(f"{label} sent invalid form choices.")
        other = key + other_suffix
        title, description = field.get("title"), field.get("description")
        if header_title and isinstance(description, str) and description.strip():
            text = description
            header = title if isinstance(title, str) and title.strip() and title != description else None
        else:
            text, header = title or description or key, None
        question = dict(id=key, text=text,
                        options=labels, values=values, multi=multi,
                        other=other if other in fields and key not in required else None,
                        required=key in required, min=field.get("minItems"),
                        max=field.get("maxItems"))
        if header:
            question["header"] = header
        if other_adds and multi and question["other"]:
            question["other_adds"] = True
        questions.append(question)
    if not questions:
        raise ValueError(f"{label} sent an empty form.")
    return questions


def _additive_answer(question, text):
    """Read selected options and an added typed answer for one multiple-choice question.

    Accepted forms: `1,2`, `Red, Blue`, `1, /other Green`, `/other Green`, and
    `Red, Green` when Green is not an option. The typed answer goes in the
    `other` field. The provider adds it to the selected options.
    """
    labels = question["options"]
    head, marker, custom = text.partition("/other ")
    custom = custom.strip()
    if marker and not custom:
        raise ValueError("Enter an answer after /other.")
    head = head.strip().rstrip(",").strip()
    parts = [] if not head else [head] if head in labels else [part.strip() for part in head.split(",")]
    indices, extra = [], []
    for part in parts:
        if part.isascii() and part.isdecimal():
            if not 1 <= int(part) <= len(labels):
                raise ValueError("Select an option from the list.")
            indices.append(int(part) - 1)
        elif part in labels:
            indices.append(labels.index(part))
        elif part:
            extra.append(part)
    if extra:
        if marker:
            raise ValueError("Select an option from the list. Put your own answer after /other.")
        # Text that names no option is the typed answer. Keep its commas when nothing is selected.
        custom = ", ".join(extra) if indices else head
    if len(set(indices)) != len(indices):
        raise ValueError("Select each option once.")
    minimum, maximum = question["min"], question["max"]
    count = len(indices) + (1 if custom else 0)
    if minimum is not None and count < minimum:
        raise ValueError(f"Select at least {minimum} options.")
    if maximum is not None and count > maximum:
        raise ValueError(f"Select no more than {maximum} options.")
    values = {}
    if indices:
        values[question["id"]] = [question["values"][i] for i in indices]
    if custom:
        values[question["other"]] = custom
    return values, [labels[i] for i in indices] + ([custom] if custom else [])


def form_answer(question, text):
    """Return wire values and the corresponding text for the conversation log."""
    labels = question["options"]
    if question.get("other_adds") and question["multi"] and question["other"] and text:
        return _additive_answer(question, text)
    if question["other"] and text.startswith("/other "):
        answer = text.removeprefix("/other ").strip()
        if not answer:
            raise ValueError("Enter an answer after /other.")
        return {question["other"]: answer}, answer
    if not labels:
        if question["required"] and not text:
            raise ValueError("Enter an answer.")
        return ({question["id"]: text} if text else {}), text
    parts = [text]
    if question["multi"] and text not in labels:
        parts = [part.strip() for part in text.split(",")]
    indices = []
    for part in parts:
        if part.isascii() and part.isdecimal() and 1 <= int(part) <= len(labels):
            indices.append(int(part) - 1)
        elif part in labels:
            indices.append(labels.index(part))
        else:
            if text and question["other"] and not any(p.isdecimal() for p in parts):
                return {question["other"]: text}, text
            if not text and not question["required"] and not question["min"] and not question["other"]:
                return {}, ""
            raise ValueError("Select an option from the list.")
    if len(set(indices)) != len(indices):
        raise ValueError("Select each option once.")
    minimum, maximum = question["min"], question["max"]
    if minimum is not None and len(indices) < minimum:
        raise ValueError(f"Select at least {minimum} options.")
    if maximum is not None and len(indices) > maximum:
        raise ValueError(f"Select no more than {maximum} options.")
    values = [question["values"][i] for i in indices]
    picked = [labels[i] for i in indices]
    if question["multi"]:
        return {question["id"]: values}, picked
    return {question["id"]: values[0]}, picked[0]


class AntigravityHost(Host):
    provider = "antigravity"
    LABEL = "Antigravity"
    COMMAND = ("agy", "acp")
    HOST_DESCRIPTION = "agy acp"
    # ACP configId of the effort option.
    EFFORT_ID = "thought_level"
    # Suffix of the optional free-text field of a form question.
    OTHER_SUFFIX = "_other"
    # The form field title is a short header and the description is the question.
    HEADER_TITLE = False
    # The free text of a multiple-choice question is added to the selected options.
    OTHER_ADDS = False
    # session/resume must return the requested session ID.
    RESUME_RETURNS_ID = True
    # A discovery session reads model and effort choices only. It is deleted after use.
    discovery = False
    start_timeout = 20
    # The method and the JSON-RPC error of the last failed setup call.
    last_error = None
    supports_steer = False

    def _rpc_error(self, rid, code, message):
        self.proc.send_line({"jsonrpc": "2.0", "id": rid,
                             "error": {"code": code, "message": message}})

    def _call(self, method, params):
        rid = self.rpc.request(method, params)
        deadline = time.monotonic() + self.start_timeout
        while time.monotonic() < deadline:
            msg = self.rpc.read_message(TICK)
            if msg is not None:
                if _is_server_request(msg):
                    self._rpc_error(msg["id"], -32601, "Request unavailable during session setup.")
                elif msg.get("id") == rid:
                    if isinstance(msg.get("result"), dict) and "error" not in msg:
                        return msg["result"]
                    error = msg.get("error") or {}
                    self.last_error = (method, error)
                    raise HostStartError(f"{self.LABEL} {method} failed. {error.get('message') or msg}")
            if not self.alive and self.proc.stdout_q.empty():
                detail = " ".join(line.strip() for line in self.proc.drain_stderr()[-4:])
                raise HostStartError(f"{self.LABEL} stopped during {method}. {detail}")
        raise HostStartError(f"{self.LABEL} did not respond to {method}.")

    def _set_config(self, key, value):
        result = self._call("session/set_config_option", {
            "sessionId": self.session_id, "configId": key, "value": value})
        if config_option(result, key).get("currentValue") != value:
            raise HostStartError(f"{self.LABEL} did not apply {value} for {key}.")
        return result

    def start(self, resume=None):
        self.last_error = None
        try:
            return self._start(resume)
        except (HostStartError, OSError, ValueError, TypeError, AttributeError) as exc:
            if resume:
                if self._session_missing(resume):
                    raise SessionUnavailableError(f"{self.LABEL} session {resume} is not available. {exc}") from exc
                # ACP can report a read failure for a missing or unreadable session.
                raise HostResumeError(f"Cannot resume {self.LABEL} session {resume}. {exc}") from exc
            raise

    def discard_discovery_session(self):
        """Remove the temporary session of model discovery, when the provider requires it."""

    def discovery_lock(self):
        """Return the context that a model lookup holds from start to cleanup."""
        return contextlib.nullcontext()

    def _check_agent(self, init):
        # The first release tested for steering was 1.6.1.
        info = init.get("agentInfo")
        version = info.get("version") if isinstance(info, dict) else None
        match = re.fullmatch(r"([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})", str(version))
        self.supports_steer = bool(match and tuple(map(int, match.groups())) >= (1, 6, 1))

    def _session_missing(self, resume):
        """Return True only when the provider confirms that the saved session does not exist.

        Antigravity uses one error for an absent session and an unreadable
        session, so mash keeps the saved ID and reports the error (FR-5.5).
        """
        return False

    def _set_mode(self, session):
        """Use the `default` session mode. Return the latest session options."""
        mode = config_option(session, "mode").get("currentValue")
        if mode != "default":
            session = self._set_config("mode", "default")
        return session

    def _start(self, resume):
        self._spawn([which_or_raise(self.COMMAND[0]), *self.COMMAND[1:]], self.scene.workspace)
        self.rpc = JsonRpc(self.proc)
        self.requests_waiting = {}
        init = self._call("initialize", {
            "protocolVersion": 1,
            "clientCapabilities": {"elicitation": {"form": {}}},
            "clientInfo": {"name": "mash", "version": __version__},
        })
        if init.get("protocolVersion") != 1:
            raise HostStartError(f"{self.LABEL} did not negotiate ACP version 1.")
        self._check_agent(init)
        params = {"cwd": str(self.scene.workspace), "mcpServers": []}
        method = "session/new"
        if resume:
            method = "session/resume"
            params["sessionId"] = resume
        session = self._call(method, params)
        self.session_id = session.get("sessionId")
        if resume and self.session_id is None and not self.RESUME_RETURNS_ID:
            # ACP session/resume can return no session ID. The requested ID applies.
            self.session_id = resume
        if not isinstance(self.session_id, str) or not self.session_id:
            raise HostStartError(f"{self.LABEL} returned no session ID.")
        if resume and self.session_id != resume:
            raise HostStartError(f"{self.LABEL} returned a different session ID.")

        model = config_option(session, "model")
        default = model.get("currentValue")
        choices = _choices(model.get("options", []), "value", "name")
        if not default or not choices:
            raise HostStartError(f"{self.LABEL} did not report its model settings.")
        legacy_ids = dict(_choices((session.get("models") or {}).get("availableModels", []),
                                   "modelId", "name"))
        self.base_model = default
        self.model_choices = choices
        session = self._set_mode(session)

        if self.model and self.model != default:
            # agy models can include IDs that encode both the model and its level.
            variant = next(((value, self.model[len(value) + 1:])
                            for value, _ in choices if self.model.startswith(value + "-")), None)
            if self.model in dict(choices):
                session = self._set_config("model", self.model)
            elif self.model in legacy_ids and variant:
                base, level = variant
                session = self._call("session/set_config_option", {
                    "sessionId": self.session_id, "configId": "model", "value": self.model})
                if (config_option(session, "model").get("currentValue") != base
                        or config_option(session, self.EFFORT_ID).get("currentValue") != level):
                    raise HostStartError(f"{self.LABEL} did not apply model {self.model}.")
            else:
                raise HostStartError(f"{self.LABEL} did not list model {self.model}.")
        self.resolved_model = config_option(session, "model").get("currentValue")
        if self.effort:
            effort = config_option(session, self.EFFORT_ID)
            levels = dict(_choices(effort.get("options", []), "value", "name"))
            if self.effort not in levels:
                raise HostStartError(f"{self.LABEL} does not offer effort {self.effort} for {self.resolved_model}.")
            session = self._set_config(self.EFFORT_ID, self.effort)
        self.effort_option = config_option(session, self.EFFORT_ID)
        self.resolved_effort = self.effort_option.get("currentValue")
        self.start_info = {"args": self.args, "host": self.HOST_DESCRIPTION, "resume": resume}
        return self.start_info

    def _request(self, msg, policy):
        method, rid = msg["method"], msg["id"]
        params = msg.get("params") or {}
        if method not in {APPROVAL, FORM}:
            self._rpc_error(rid, -32601, f"Unsupported {self.LABEL} client method.")
            return
        if params.get("sessionId") != self.session_id:
            self._rpc_error(rid, -32602, f"Incorrect {self.LABEL} session ID.")
            return
        if method == APPROVAL:
            options = params.get("options") or []
            choices = [option["optionId"] for option in options
                       if option.get("kind") in {"allow_once", "allow_always", "reject_once", "reject_always"}]
            if not choices:
                self.rpc.respond(rid, {"outcome": {"outcome": "cancelled"}})
                return
            req = self._new_req(PERMISSION, rid, method, choices=choices, raw=msg)
        else:
            if params.get("mode") != "form":
                self._rpc_error(rid, -32602, f"Mash supports {self.LABEL} form questions.")
                return
            try:
                questions = _questions(params.get("requestedSchema") or {}, label=self.LABEL,
                                       other_suffix=self.OTHER_SUFFIX, header_title=self.HEADER_TITLE,
                                       other_adds=self.OTHER_ADDS)
            except (ValueError, KeyError, TypeError, AttributeError):
                self._rpc_error(rid, -32602, f"Unsupported {self.LABEL} form.")
                return
            req = self._new_req(QUESTION, rid, method, questions=questions, raw=msg)
        self.requests_waiting[rid] = req
        if self.cancel_requested:
            self._apply(req, Decision.cancel())
        else:
            self._handle(req, policy)

    def _send_reply(self, req, decision):
        if req.kind == QUESTION:
            payload = {"action": {"answer": "accept", "deny": "decline"}.get(decision.action, "cancel")}
            if decision.action == "answer":
                payload["content"] = decision.answers or {}
        else:
            choice = decision.choice
            if choice is None and decision.action in {"allow", "deny"}:
                kind = "allow_once" if decision.action == "allow" else "reject_once"
                choice = next((o["optionId"] for o in req.raw["params"]["options"]
                               if o["kind"] == kind), None)
            outcome = {"outcome": "cancelled"}
            if decision.action in {"allow", "deny"} and choice in req.choices:
                outcome = {"outcome": "selected", "optionId": choice}
            payload = {"outcome": outcome}
        self.rpc.respond(req.rid, payload)
        req.reply = payload
        self.requests_waiting.pop(req.rid, None)

    def cancel_turn(self):
        self.note_cancel()
        if self.steering:
            self.steering.close()
        self._pending.clear()
        self._waiting_req = None
        params = {"sessionId": self.session_id}
        self.rpc.notify("session/cancel", params)
        for req in list(self.requests_waiting.values()):
            self._apply(req, Decision.cancel())
        return {"method": "session/cancel", **params}

    def confirm_cancel(self, timeout):
        if not self._turn_in_flight or not self.alive or self._sending_prompt:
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
            if _is_server_request(msg):
                self.turn_accepted = True
                self._request(msg, allow_all)
            elif msg.get("method") == "session/update":
                self.turn_accepted = True
            elif self._prompt_result(msg):
                if "error" not in msg:
                    self.turn_accepted = True
                if not self._prompt_ids:
                    self._turn_in_flight = False
                    return self.alive
        return False

    def _send_prompt(self, text, *, steer=False):
        # An interrupt during the write leaves the request ID uncertain.
        # In that case confirm_cancel must force process cleanup.
        self._sending_prompt = True
        rid = self.rpc.request("session/prompt", {
            "sessionId": self.session_id, "prompt": [{"type": "text", "text": text}]})
        self._prompt_ids.add(rid)
        if steer:
            self.steering.track_batch(rid)
        self._sending_prompt = False
        return rid

    def _confirm_batches(self):
        # agy can close the preceding prompt as soon as it queues the next
        # one, even during a synchronous command. Keep those successful
        # batches pending until new activity or the final successful reply.
        if self.steering and self.steering.batches:
            for rid in list(self.steering.batches):
                self.steering.resolve_batch(rid, "applied")

    def _prompt_result(self, msg, turn=None):
        """Account for a matching response. Keep the last turn result across rejected steers."""
        rid = msg.get("id")
        if "method" in msg or type(rid) is not int or rid not in self._prompt_ids:
            return False
        self._prompt_ids.remove(rid)
        success = "error" not in msg and (msg.get("result") or {}).get("stopReason") == "end_turn"
        if rid != self._prompt_id:
            error = msg.get("error") or {}
            code = error.get("code")
            # agy can ask for permission just as mash writes a new prompt.
            # This specific internal error confirms rejection before delivery.
            waiting = (code == -32603 and "the running prompt is waiting for a permission or question answer"
                       in str(error.get("message")))
            if waiting or code in (-32600, -32601, -32602, -32002):
                self.steering.resolve_batch(rid, "not_sent", "Antigravity rejected the message.")
                # Invalid input affects only this batch. If this is the last
                # response, keep the successful result of the previous prompt.
                # A missing session (-32002) still fails the whole turn.
                if code != -32002:
                    if not self._prompt_ids:
                        self._confirm_batches()
                    return not self._prompt_ids
            elif not success:
                self.steering.resolve_batch(rid, "unknown", "Antigravity did not confirm delivery.")
                # An unfamiliar error on this batch does not tell us that
                # the opening prompt failed. Wait for its own result.
                if "error" in msg and self._prompt_id in self._prompt_ids:
                    return False
        if success and not self._prompt_ids:
            self._confirm_batches()
        if turn is not None:
            turn.terminal = msg
        return True

    def stop(self):
        if self.proc is None:
            return None
        cleanup = getattr(self, "cleanup_seconds", 10)
        grace = min(2, cleanup)
        self.proc.close_stdin()
        self.proc.wait(grace)
        if self.proc.group_alive():
            self.proc.terminate(cleanup - grace)
        return self.proc.poll()

    def run_turn(self, prompt, policy=allow_all, on_tick=None):
        turn = TurnResult(prompt=prompt, started=time.time(), session_id=self.session_id)
        self._turn = turn
        self._pending = []
        self._waiting_req = None
        self.cancel_requested = False
        self.turn_accepted = False
        self._active_tools.clear()
        self._command_tools = set()
        self._prompt_ids = set()
        if self.steering and not self.supports_steer:
            self.steering.close()
        check_permission = False
        last_tick = 0.0
        try:
            self._prompt_id = self._send_prompt(prompt)
            self._turn_in_flight = True
            self.turn_id = turn.turn_id = str(self._prompt_id)
            while True:
                self._drain_pending()
                if check_permission:
                    # agy can report in_progress immediately before pending
                    # and a permission request. Read one more event or poll.
                    check_permission = False
                elif self.supports_steer and self.steering and not self.requests_waiting:
                    text = self._next_steer()
                    if text is not None:
                        self._send_prompt(text, steer=True)
                now = time.time()
                if on_tick and now - last_tick >= 1:
                    on_tick(now - turn.started, turn)
                    last_tick = now
                msg = self.rpc.read_message(TICK)
                if msg is None:
                    if not self.alive and self.proc.stdout_q.empty():
                        turn.status = CANCELLED if self.cancel_requested else DIED
                        self._turn_in_flight = False
                        return turn
                    continue
                if _is_server_request(msg):
                    self.turn_accepted = True
                    self._request(msg, policy)
                elif msg.get("method") == "session/update":
                    params = msg.get("params") or {}
                    if params.get("sessionId") == self.session_id:
                        self.turn_accepted = True
                        update = params.get("update") or {}
                        self._update(update, turn)
                        check_permission = (update.get("sessionUpdate") == "tool_call"
                                            and update.get("name") == "run_command")
                elif self._prompt_result(msg, turn):
                    msg = turn.terminal
                    reason = (msg.get("result") or {}).get("stopReason")
                    if "error" not in msg and (reason in {"end_turn", "cancelled"} or self.cancel_requested):
                        self.turn_accepted = True
                    # agy can end an earlier prompt as soon as it receives
                    # another one. The mash turn owns all of these prompts.
                    if self._prompt_ids:
                        if self.cancel_requested or (reason == "end_turn" and "error" not in msg):
                            continue
                        self.cancel_turn()
                        if not self.confirm_cancel(getattr(self, "cleanup_seconds", 10)):
                            self.stop()
                        turn.status = CANCELLED if reason == "cancelled" else FAILED
                        if turn.status == FAILED:
                            turn.errors.append(str(msg.get("error") or reason or "Missing stop reason."))
                        return turn
                    if self.steering:
                        self.steering.close()
                    if self.cancel_requested or reason == "cancelled":
                        turn.status = CANCELLED
                    elif reason == "end_turn" and "error" not in msg and not self.requests_waiting:
                        turn.status = COMPLETED
                    else:
                        turn.status = FAILED
                        turn.errors.append(str(msg.get("error") or reason or f"Missing {self.LABEL} stop reason."))
                    self._turn_in_flight = False
                    return turn
        finally:
            turn.ended = time.time()
            self._turn = None

    def _update(self, update, turn):
        self.resolved_model = config_option(update, "model").get("currentValue") or self.resolved_model
        self.resolved_effort = config_option(update, self.EFFORT_ID).get("currentValue") or self.resolved_effort
        kind = update.get("sessionUpdate")
        if not kind:
            return
        self._log(f"session/update/{kind}")
        text = (update.get("content") or {}).get("text", "") if kind in {
            "agent_message_chunk", "agent_thought_chunk"} else ""
        if kind == "agent_message_chunk":
            turn.text += text
        elif kind == "agent_thought_chunk":
            turn.reasoning_chars += len(text)
        elif kind == "tool_call":
            turn.tool_events += 1
        # agy orders new activity before the corresponding prompt reply.
        # With only one prompt open we can confirm its batch now. A tool
        # update can still belong to an earlier background command.
        if (self.steering and len(self._prompt_ids) == 1 and self._prompt_id not in self._prompt_ids
                and kind in ("agent_message_chunk", "agent_thought_chunk", "tool_call")):
            self._confirm_batches()
        if self.supports_steer and self.steering and kind in ("tool_call", "tool_call_update"):
            tid = update.get("toolCallId")
            if isinstance(tid, str) and tid:
                status = update.get("status")
                # agy can keep run_command open for the lifetime of a server.
                # Later updates can omit the tool name. Pending approvals
                # and all other active tools still block dispatch.
                if update.get("name") == "run_command":
                    self._command_tools.add(tid)
                if status in ("completed", "failed", "cancelled"):
                    self._command_tools.discard(tid)
                    self._active_tools.discard(tid)
                elif status == "in_progress" and tid in self._command_tools:
                    self._active_tools.discard(tid)
                elif kind == "tool_call" or status in ("pending", "in_progress"):
                    self._active_tools.add(tid)


def discover(workspace, timeout, model, host_class=AntigravityHost):
    """Read the model list and the effort choices from one ACP session. Send no prompt."""
    host = host_class(Scene(workspace, workspace, workspace, workspace), None, model=model)
    host.discovery = True
    host.start_timeout = timeout
    host.cleanup_seconds = 2
    try:
        # The lock covers the start and the cleanup of the temporary session.
        with host.discovery_lock():
            try:
                host.start()
                option = host.effort_option
                levels = _levels([value for value, _ in _choices(option.get("options", []), "value", "name")])
                if not option:
                    levels = ()
                effort = EffortOptions(levels, option.get("currentValue") if levels else None)
                return ModelCatalog(host.model_choices, host.base_model,
                                    efforts={model or host.base_model: effort})
            finally:
                # Also on failure and cancellation: remove the temporary session first.
                try:
                    host.discard_discovery_session()
                finally:
                    host.stop()
    except HostStartError as exc:
        raise ValueError(str(exc)) from exc


HOSTS[AntigravityHost.provider] = AntigravityHost

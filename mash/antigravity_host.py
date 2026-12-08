"""Run one Antigravity ACP process and one session for each Mash role."""

import time

from . import __version__
from .hosts import HOSTS, TICK, Host, HostResumeError, HostStartError, _is_server_request
from .models import EffortOptions, ModelCatalog, _choices, _levels, config_option
from .protocol import (CANCELLED, COMPLETED, DIED, FAILED, PERMISSION, QUESTION,
                       Decision, Scene, TurnResult, allow_all)
from .transport import JsonRpc, which_or_raise

FORM = "elicitation/create"
APPROVAL = "session/request_permission"


def _questions(schema):
    """Map the native ask_question form to questions and wire values."""
    if schema.get("type") != "object" or not isinstance(schema.get("properties"), dict):
        raise ValueError("Antigravity sent an invalid form.")
    fields = schema["properties"]
    required = schema.get("required") or []
    questions = []
    for key, field in fields.items():
        if key.endswith("_other") and key[:-6] in fields:
            continue
        kind = field.get("type")
        multi = kind == "array"
        if kind not in {"array", "string"}:
            raise ValueError("Antigravity sent an unsupported form field.")
        choices = field.get("items", {}) if multi else field
        rows = choices.get("oneOf") or choices.get("anyOf") or []
        labels = [row["title"] for row in rows] if rows else choices.get("enum", [])
        values = [row["const"] for row in rows] if rows else labels
        if (not all(isinstance(v, str) for v in [*labels, *values])
                or len(values) != len(set(values))
                or (multi and not labels)):
            raise ValueError("Antigravity sent invalid form choices.")
        other = key + "_other"
        questions.append(dict(id=key, text=field.get("title") or field.get("description") or key,
                              options=labels, values=values, multi=multi,
                              other=other if other in fields and key not in required else None,
                              required=key in required, min=field.get("minItems"),
                              max=field.get("maxItems")))
    if not questions:
        raise ValueError("Antigravity sent an empty form.")
    return questions


def form_answer(question, text):
    """Return wire values and the corresponding text for the conversation log."""
    labels = question["options"]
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
    HOST_DESCRIPTION = "agy acp"
    start_timeout = 20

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
                    raise HostStartError(f"Antigravity {method} failed. {error.get('message') or msg}")
            if not self.alive and self.proc.stdout_q.empty():
                detail = " ".join(line.strip() for line in self.proc.drain_stderr()[-4:])
                raise HostStartError(f"Antigravity stopped during {method}. {detail}")
        raise HostStartError(f"Antigravity did not respond to {method}.")

    def _set_config(self, key, value):
        result = self._call("session/set_config_option", {
            "sessionId": self.session_id, "configId": key, "value": value})
        if config_option(result, key).get("currentValue") != value:
            raise HostStartError(f"Antigravity did not apply {value} for {key}.")
        return result

    def start(self, resume=None):
        try:
            return self._start(resume)
        except (HostStartError, OSError, ValueError, TypeError, AttributeError) as exc:
            if resume:
                # ACP can report a read failure for a missing or unreadable session.
                raise HostResumeError(f"Cannot resume Antigravity session {resume}. {exc}") from exc
            raise

    def _start(self, resume):
        self._spawn([which_or_raise("agy"), "acp"], self.scene.workspace)
        self.rpc = JsonRpc(self.proc)
        self.requests_waiting = {}
        init = self._call("initialize", {
            "protocolVersion": 1,
            "clientCapabilities": {"elicitation": {"form": {}}},
            "clientInfo": {"name": "mash", "version": __version__},
        })
        if init.get("protocolVersion") != 1:
            raise HostStartError("Antigravity did not negotiate ACP version 1.")
        params = {"cwd": str(self.scene.workspace), "mcpServers": []}
        method = "session/new"
        if resume:
            method = "session/resume"
            params["sessionId"] = resume
        session = self._call(method, params)
        self.session_id = session.get("sessionId")
        if not isinstance(self.session_id, str) or not self.session_id:
            raise HostStartError("Antigravity returned no session ID.")
        if resume and self.session_id != resume:
            raise HostStartError("Antigravity returned a different session ID.")

        model = config_option(session, "model")
        default = model.get("currentValue")
        choices = _choices(model.get("options", []), "value", "name")
        if not default or not choices:
            raise HostStartError("Antigravity did not report its model settings.")
        legacy_ids = dict(_choices((session.get("models") or {}).get("availableModels", []),
                                   "modelId", "name"))
        self.base_model = default
        self.model_choices = choices
        mode = config_option(session, "mode").get("currentValue")
        if mode != "default":
            session = self._set_config("mode", "default")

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
                        or config_option(session, "thought_level").get("currentValue") != level):
                    raise HostStartError(f"Antigravity did not apply model {self.model}.")
            else:
                raise HostStartError(f"Antigravity did not list model {self.model}.")
        self.resolved_model = config_option(session, "model").get("currentValue")
        if self.effort:
            effort = config_option(session, "thought_level")
            levels = dict(_choices(effort.get("options", []), "value", "name"))
            if self.effort not in levels:
                raise HostStartError(f"Antigravity does not offer effort {self.effort} for {self.resolved_model}.")
            session = self._set_config("thought_level", self.effort)
        self.effort_option = config_option(session, "thought_level")
        self.start_info = {"args": self.args, "host": self.HOST_DESCRIPTION, "resume": resume}
        return self.start_info

    def _request(self, msg, policy):
        method, rid = msg["method"], msg["id"]
        params = msg.get("params") or {}
        if method not in {APPROVAL, FORM}:
            self._rpc_error(rid, -32601, "Unsupported Antigravity client method.")
            return
        if params.get("sessionId") != self.session_id:
            self._rpc_error(rid, -32602, "Incorrect Antigravity session ID.")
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
                self._rpc_error(rid, -32602, "Mash supports Antigravity form questions.")
                return
            try:
                questions = _questions(params.get("requestedSchema") or {})
            except (ValueError, KeyError, TypeError, AttributeError):
                self._rpc_error(rid, -32602, "Unsupported Antigravity form.")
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
        self._pending.clear()
        self._waiting_req = None
        params = {"sessionId": self.session_id}
        self.rpc.notify("session/cancel", params)
        for req in list(self.requests_waiting.values()):
            self._apply(req, Decision.cancel())
        return {"method": "session/cancel", **params}

    def confirm_cancel(self, timeout):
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
            if _is_server_request(msg):
                self.turn_accepted = True
                self._request(msg, allow_all)
            elif msg.get("method") == "session/update":
                self.turn_accepted = True
            elif msg.get("id") == getattr(self, "_prompt_id", None):
                if "error" not in msg:
                    self.turn_accepted = True
                self._turn_in_flight = False
                return self.alive
        return False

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
        last_tick = 0.0
        try:
            rid = self.rpc.request("session/prompt", {
                "sessionId": self.session_id, "prompt": [{"type": "text", "text": prompt}]})
            self._prompt_id = rid
            self._turn_in_flight = True
            self.turn_id = turn.turn_id = str(rid)
            while True:
                self._drain_pending()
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
                        self._update(params.get("update") or {}, turn)
                elif msg.get("id") == rid:
                    turn.terminal = msg
                    reason = (msg.get("result") or {}).get("stopReason")
                    if "error" not in msg and (reason in {"end_turn", "cancelled"} or self.cancel_requested):
                        self.turn_accepted = True
                    if self.cancel_requested or reason == "cancelled":
                        turn.status = CANCELLED
                    elif reason == "end_turn" and "error" not in msg and not self.requests_waiting:
                        turn.status = COMPLETED
                    else:
                        turn.status = FAILED
                        turn.errors.append(str(msg.get("error") or reason or "Missing Antigravity stop reason."))
                    self._turn_in_flight = False
                    return turn
        finally:
            turn.ended = time.time()
            self._turn = None

    def _update(self, update, turn):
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


def discover(workspace, timeout, model):
    host = AntigravityHost(Scene(workspace, workspace, workspace, workspace), None, model=model)
    host.start_timeout = timeout
    host.cleanup_seconds = 2
    try:
        host.start()
        option = host.effort_option
        levels = _levels([value for value, _ in _choices(option.get("options", []), "value", "name")])
        if not option:
            levels = ()
        effort = EffortOptions(levels, option.get("currentValue") if levels else None)
        return ModelCatalog(host.model_choices, host.base_model,
                            efforts={model or host.base_model: effort})
    except HostStartError as exc:
        raise ValueError(str(exc)) from exc
    finally:
        host.stop()


HOSTS[AntigravityHost.provider] = AntigravityHost

"""Run one implementer and one reviewer in a deterministic loop."""
import json
from pathlib import Path
from .permissions import is_assigned_log
from .hosts import HOSTS, HostResumeError, HostStartError, SessionUnavailableError
from .antigravity_host import FORM, form_answer
from . import muse_host as _muse_host  # noqa: F401  (registers muse in HOSTS)
from . import opencode_host as _opencode_host  # noqa: F401  (registers opencode in HOSTS)
from .models import validate_efforts
from .prompts import chat_prompt_details, role_prompt, turn_prompt
from .protocol import Scene, Decision, QUESTION, FS_READ, FS_WRITE, COMPLETED
from .state import LogValidationError, now
from .test_agent import TestHost


# Terminal-only text. The GUI worker removes it (see gui_worker.TERMINAL_ONLY).
REOPEN_HINT = "Enter a new request, use /reopen TEXT to continue this conversation, or use /chat to chat with the implementer."
YOLO_WARNING = ("Warning: YOLO approves tool actions for both roles without permission questions. "
                "User questions still require an answer.")


def reported_setting(host, key):
    value = getattr(host, "resolved_" + key, None)
    return value.strip() if isinstance(value, str) and value.strip() else None


def record_provider_run(c, host, choice, mode, role, number, attempt, result):
    """Keep a record per dispatch. The normal turn save commits it to conversation.json."""
    run = dict(mode=mode, role=role, turn=number, attempt_id=attempt, provider=choice["provider"],
               status=result.status if result is not None else None)
    for key in ("model", "effort"):
        reported = reported_setting(host, key)
        selected = choice.get(key) or None
        run[key] = reported or selected
        run[key + "_source"] = "reported" if reported else ("selected" if selected else "unknown")
    c.data["provider_runs"].append(run)
    c.event("provider_run", **run)


class _FormExit(Exception):
    """The user declined or cancelled a provider form."""

    def __init__(self, decision):
        super().__init__(decision.action)
        self.decision = decision


class Engine:
    def __init__(self, conversation, ui, factory=None):
        self.c = conversation
        self.ui = ui
        # Tell the UI about saves of this conversation. The GUI worker sends
        # them to the GUI. The UI gets the current saved state now.
        saved = getattr(ui, "conversation_saved", None)
        if saved is not None:
            conversation.observer = saved
            saved(conversation)
        self.hosts = {}
        self.efforts_validated = False
        self.factory = factory or self.make_host

    def make_host(self, role):
        d = self.c.data
        choice = d["roles"][role]
        cls = TestHost if choice["provider"] == "test" else HOSTS[choice["provider"]]
        scene = Scene(self.c.directory.parent, Path(d["workspace"]), self.c.directory, self.c.exchange_root / "history")
        return cls(scene, self.c.directory / f"{role}-wire.ndjson", model=choice["model"], role=role, effort=choice.get("effort"))

    def set_yolo(self, enabled):
        if enabled:
            self.ui.show(YOLO_WARNING)
        self.c.data.update(yolo=enabled, permission_mode="bypass" if enabled else "relay")
        self.c.save()
        if not enabled:
            # Save off first. A cleanup error must never keep automatic approval on.
            errors = []
            for role in list(self.c.data.get("grok_persistent_grants", [])):
                choice = self.c.data["roles"].get(role)
                if choice is None and role == "reviewer":
                    choice = self.c.data.get("suspended_reviewer")
                if choice and choice.get("provider") == "grok":
                    try:
                        self.reset_grok_session(role)
                    except OSError as exc:
                        errors.append(exc)
            self.ui.show("Permission prompts: on. Automatic approval: off.")
            if errors:
                raise errors[0]

    def reset_grok_session(self, role):
        self.c.data["provider_sessions"][role] = None
        self.c.data["session_prompt_sent"][role] = False
        self._clear_prompted(role)
        if "task_prompt_sent" in self.c.data:
            self.c.data["task_prompt_sent"][role] = False
        self.c.data.setdefault("resume_error", {r: None for r in ("implementer", "reviewer")})[role] = None
        self.c.data.setdefault("grok_permission_sessions", {}).pop(role, None)
        grants = self.c.data.setdefault("grok_persistent_grants", [])
        if role in grants:
            grants.remove(role)
        if role not in self.c.data.setdefault("replacement_pending", []):
            self.c.data["replacement_pending"].append(role)
        self.c.save()
        host = self.hosts.pop(role, None)
        if host:
            host.stop()
        self.ui.show(f"The next {role} turn will use a new Grok session to clear saved approvals. Accepted logs and user instructions will carry forward.")

    def reconcile_hosts(self):
        """Pop and stop any cached host whose role was removed or whose session no longer matches saved state."""
        for role in list(self.hosts):
            host = self.hosts[role]
            role_cfg = self.c.data["roles"].get(role)
            saved = self.c.data["provider_sessions"].get(role)
            effective_id = host.session_id or getattr(host, "resume_requested", None)
            if (role_cfg is None or getattr(host, "session_mismatch", False)
                    or effective_id != saved):
                self.hosts.pop(role, None)
                try:
                    host.stop()
                except Exception as exc:
                    self.ui.show(f"Cannot confirm provider cleanup for {role}: {exc}")

    def enter_chat(self):
        """Pause the reviewer and switch to chat mode, reconciling hosts even on post-replace error."""
        try:
            return self.c.enter_chat()
        finally:
            self.reconcile_hosts()
            self.show_notices()

    def reinstate_review(self, choice, reviews, text=""):
        """Bring back the reviewer, reconciling hosts even on post-replace error."""
        try:
            transition = self.c.reinstate_review(choice, reviews, text)
            self.efforts_validated = False
            return transition
        finally:
            self.reconcile_hosts()
            self.show_notices()

    def reset_session(self, role):
        """Clear saved provider session for `role` and stop any cached host for it."""
        try:
            self.c.reset_session(role)
        finally:
            if self.c.data["provider_sessions"].get(role) is None and role in self.hosts:
                host = self.hosts.pop(role)
                try:
                    host.stop()
                except Exception as exc:
                    self.ui.show(f"Cannot confirm provider cleanup for {role}: {exc}")
            self.reconcile_hosts()
            self.show_notices()

    def _set_resume_error(self, role, message):
        errors = self.c.data.setdefault("resume_error", {r: None for r in ("implementer", "reviewer")})
        if errors.get(role) != message:
            errors[role] = message
            self.c.save()

    def _mark_prompted(self, role, host):
        sid = host.session_id if host is not None else None
        if sid:
            self.c.data.setdefault("prompted_sessions", {r: None for r in ("implementer", "reviewer")})[role] = sid

    def _clear_prompted(self, role):
        self.c.data.setdefault("prompted_sessions", {r: None for r in ("implementer", "reviewer")})[role] = None

    def _session_has_context(self, role, host):
        """Return True when `host` continues a session that already received a prompt."""
        if self.c.data["session_prompt_sent"][role]:
            return True
        effective_id = host.session_id or getattr(host, "resume_requested", None)
        if not effective_id:
            return False
        return self.c.data.get("prompted_sessions", {}).get(role) == effective_id

    def _sync_host_session(self, role, host):
        """Persist confirmed host.session_id without overwriting a saved ID with None or a mismatch."""
        sid = host.session_id
        if not sid:
            return False
        requested = getattr(host, "resume_requested", None)
        if requested and sid != requested:
            return False
        changed = False
        if requested and sid == requested:
            if not getattr(host, "_resume_event_logged", False):
                host._resume_event_logged = True
                self.c.event("session_resumed", role=role, session_id=sid, session_resumed=True)
            errors = self.c.data.setdefault("resume_error", {r: None for r in ("implementer", "reviewer")})
            if errors.get(role) is not None:
                errors[role] = None
                changed = True
        if sid != self.c.data["provider_sessions"].get(role):
            self.c.data["provider_sessions"][role] = sid
            changed = True
        if changed:
            self.c.save()
        return True

    def _cancel_host(self, role):
        """Cancel the active turn via the provider protocol; escalate if unconfirmed (FR-7.11a)."""
        host = self.hosts.get(role)
        if host is None:
            return False
        timeout = self.c.data["ctrl_c_cleanup_seconds"]
        confirm = getattr(host, "confirm_cancel", None)
        if callable(confirm) and host.alive:
            self.ui.show(f"Cancel the {role} turn. Wait up to {timeout} seconds for provider confirmation.")
        confirmed = False
        try:
            host.cancel_turn()
            if callable(confirm):
                confirmed = bool(confirm(timeout))
        except KeyboardInterrupt:
            # FR-7.14: a second Ctrl-C during cleanup forces an immediate stop.
            confirmed = False
        except Exception:
            confirmed = False
        if confirmed and host.alive and not getattr(host, "session_mismatch", False):
            requested = getattr(host, "resume_requested", None)
            if host.session_id and requested and host.session_id != requested:
                confirmed = False
            else:
                if host.session_id:
                    self._sync_host_session(role, host)
                return True
        self.ui.show("Stop the provider process group because mash cannot confirm that all work stopped.")
        host.stop()
        self.hosts.pop(role, None)
        return False

    def stop(self):
        for role, host in list(self.hosts.items()):
            try:
                host.stop()
            except Exception as exc:
                self.ui.show(f"Cannot confirm provider cleanup for {role}: {exc}")
        self.hosts.clear()

    def validate_efforts(self):
        if not self.efforts_validated:
            validate_efforts(self.c.data["roles"], Path(self.c.data["workspace"]))
            self.efforts_validated = True

    def _start_host(self, role, provider, resume=None):
        host = self.factory(role)
        self.hosts[role] = host
        # Ignore replayed stdout events during session setup (such as Grok
        # session/load) in normal mode so they do not pollute the next turn.
        starting = True

        def on_event(channel, line):
            if starting and channel == "stdout" and not self.ui.debug:
                return
            self.ui.provider_event(role, provider, channel, line)

        host.on_event = on_event
        host.cleanup_seconds = self.c.data["ctrl_c_cleanup_seconds"]
        host.start(resume=resume)
        starting = False
        return host

    def host(self, role):
        self.validate_efforts()
        if self.c.data["roles"].get(role) is None:
            stale = self.hosts.pop(role, None)
            if stale is not None:
                try:
                    stale.stop()
                except Exception:
                    pass
            raise ValueError(f"No {role} is assigned to this conversation.")
        if role in self.hosts:
            host = self.hosts[role]
            saved_live = self.c.data["provider_sessions"][role]
            effective_id = host.session_id or getattr(host, "resume_requested", None)
            if (host.alive and not getattr(host, "session_mismatch", False)
                    and effective_id == saved_live):
                needs_prompt = (not self.c.data["session_prompt_sent"][role]
                                or getattr(host, "needs_role_prompt", False))
                continuing = self._session_has_context(role, host)
                notice_pending = (role in self.c.data.get("new_session_notice_pending", [])
                                  or role in self.c.data.get("replacement_pending", []))
                return host, needs_prompt, bool(
                    not continuing and needs_prompt
                    and (notice_pending or getattr(host, "needs_replacement_notice", False))
                )
            self.hosts.pop(role, None)
            try:
                host.stop()
            except Exception:
                pass
        saved = self.c.data["provider_sessions"][role]
        provider = self.c.data["roles"][role]["provider"]
        if provider == "grok" and saved and self.c.data.get("grok_permission_sessions", {}).get(role) != saved:
            self.reset_grok_session(role)
            saved = None
        replacement_notice = (role in self.c.data.get("replacement_pending", [])
                              or role in self.c.data.get("new_session_notice_pending", []))
        resumed_confirmed = False
        session_replaced = not saved
        try:
            host = self._start_host(role, provider, resume=saved)
            if saved:
                deferred = (getattr(host, "resume_requested", None) == saved and host.session_id is None)
                if not deferred:
                    if not host.session_id or host.session_id != saved:
                        raise HostResumeError(
                            f"Cannot confirm {role} session resume: provider returned {host.session_id!r}; "
                            f"mash requested {saved!r}."
                        )
                    resumed_confirmed = True
                    host._resume_event_logged = True
        except SessionUnavailableError:
            host = self.hosts.pop(role, None)
            if host is not None:
                host.stop()
            if not saved:
                raise
            self.ui.show(f"The saved {role} session is not available. Start a new session in the same host mode.")
            replacement_notice = True
            session_replaced = True
            self.c.data["provider_sessions"][role] = None
            self.c.data["session_prompt_sent"][role] = False
            self._clear_prompted(role)
            if "task_prompt_sent" in self.c.data:
                self.c.data["task_prompt_sent"][role] = False
            self.c.data.setdefault("resume_error", {r: None for r in ("implementer", "reviewer")})[role] = None
            notices = self.c.data.setdefault("new_session_notice_pending", [])
            if role not in notices:
                notices.append(role)
            saved = None
            host = self._start_host(role, provider)
        except Exception as exc:
            host = self.hosts.pop(role, None)
            if host is not None:
                host.stop()
            if saved or isinstance(exc, HostResumeError):
                msg = str(exc) if isinstance(exc, HostResumeError) else f"Cannot resume saved {role} session: {exc}."
                if self.c.data.get("brainstorm"):
                    msg += " Retry or skip this turn."
                elif "/reset-session" not in msg:
                    msg += f" Retry, or use /reset-session {role} to start a fresh session."
                self._set_resume_error(role, msg)
                raise HostResumeError(msg) from exc
            raise
        if host.session_id:
            self.c.data["provider_sessions"][role] = host.session_id
        if provider == "grok" and host.session_id:
            self.c.data.setdefault("grok_permission_sessions", {})[role] = host.session_id
        if session_replaced:
            self.c.data["session_prompt_sent"][role] = False
            if "task_prompt_sent" in self.c.data:
                self.c.data["task_prompt_sent"][role] = False
        if resumed_confirmed or not saved:
            self.c.data.setdefault("resume_error", {r: None for r in ("implementer", "reviewer")})[role] = None
        self.c.save()
        if resumed_confirmed:
            self.c.event("session_resumed", role=role, session_id=host.session_id, session_resumed=True)
        if (provider == "opencode" and not self.c.data["roles"][role].get("model")
                and getattr(host, "resolved_model", None)):
            # The OpenCode default can follow the latest saved session, also one of the other role.
            self.ui.show(f"The {role} uses the OpenCode default model: {host.resolved_model}.")
        needs_prompt = not self.c.data["session_prompt_sent"][role]
        continuing = self._session_has_context(role, host)
        return host, needs_prompt, bool(not continuing and needs_prompt and replacement_notice)

    def _check_log_writer(self, role, host):
        """Stop before a task turn when the session agent cannot write the protocol log.

        A chat turn writes no log, so chats do not use this check.
        """
        agent = getattr(host, "read_only_agent", lambda: None)()
        if not agent:
            return
        msg = (f"The {role} OpenCode session uses the read-only `{agent}` agent, so it cannot write the {role} log. "
               f"Mash did not send the turn. Set `default_agent` in your OpenCode configuration to an agent that "
               f"can write files, for example `build`, then retry. If the session still uses `{agent}`, "
               f"use /reset-session {role} to start a new session.")
        self._set_resume_error(role, msg)
        raise HostStartError(msg)

    def _allow(self, req):
        if req.name == "approval/request":
            return self._allow_muse(req)
        if req.name == "session/request_permission":
            options = req.raw["params"].get("options", [])
            for option in options:
                if option.get("kind") == "allow_once":
                    return Decision.allow(choice=option["optionId"])
            raise ValueError("The provider sent no approval for one action. Task work stopped.")
        if req.kind == FS_WRITE or req.choices == ["allow", "deny"]:
            return Decision.allow(choice="allow" if req.kind != FS_WRITE else None)
        for choice in ("accept", "allow"):
            if choice in req.choices:
                return Decision.allow(choice=choice)
        for choice in req.choices:
            if isinstance(choice, dict) and "acceptWithExecpolicyAmendment" in choice:
                raise ValueError("The provider requires a saved approval rule. Task work stopped.")
        if req.name in {"item/permissions/requestApproval", "mcpServer/elicitation/request"}:
            return Decision.allow()
        raise ValueError("The provider sent no supported approval choice.")

    def _allow_muse(self, req):
        # One-action approval only: the session stays in promptUnmatched and
        # no session or persistent grant is ever created automatically.
        decisions = req.ids.get("muse_decisions", {})
        scopes = req.ids.get("muse_scopes", {})
        for choice in req.choices:
            if decisions.get(choice) == "approved" and scopes.get(choice) == "once":
                return Decision.allow(choice=choice)
        raise ValueError("Muse sent no one-action approval choice. Task work stopped.")

    def policy(self, req):
        role = self.c.data["current_role"]
        provider = self.c.data["roles"][role]["provider"]
        if req.kind == QUESTION:
            self.ui.discard_input()
            if req.name == FORM:
                return self._answer_form(req, role, provider)
            answers = {}
            questions = []
            answer_list = []
            muse = req.name == "userInput/request"
            items = []
            for q in req.questions:
                raw_header = q.get("header")
                header = (raw_header.strip() if isinstance(raw_header, str)
                          and raw_header.strip() and raw_header.strip() != q["text"] else None)
                items.append(dict(question=q, header=header, hints=[
                    "Select an option number or enter text." + (" Use commas between option numbers for more than one option." if q.get("multi") else "")]))

            def parse(index, raw):
                q = req.questions[index]
                if muse:
                    return _muse_host.question_answer(q, raw)
                options = q.get("options", [])
                def selection(v):
                    v = v.strip()
                    return options[int(v)-1] if v.isdigit() and 1 <= int(v) <= len(options) else v
                return [selection(v) for v in raw.split(",")] if q.get("multi") else selection(raw)

            parsed = self.ui.ask_questions(role, provider, items, parse)
            for q, item, answer in zip(req.questions, items, parsed):
                q_header = item["header"]
                if muse:
                    answers[q["id"]] = answer
                    q_rec = dict(id=q["id"], question=q["text"],
                                 options=q["options"],
                                 multi_select=bool(q.get("multi")))
                    if q_header:
                        q_rec["header"] = q_header
                    questions.append(q_rec)
                    answer_list.append(next(iter(answer.values())))
                    continue
                q_rec = dict(question=q["text"], options=q.get("options", []), multi_select=bool(q.get("multi")))
                if q_header:
                    q_rec["header"] = q_header
                questions.append(q_rec)
                answer_list.append(answer)
                key = q.get("answer_key", q["text"])
                answers[key] = ", ".join(answer) if isinstance(answer, list) else answer
            self._record_answers(role, questions, answer_list)
            return Decision.answer(answers)
        if req.kind == FS_READ:
            return Decision.allow()
        if self.c.data["yolo"] or req.ids.get("approved_write") or is_assigned_log(req, self.c.data, self.c.directory):
            decision = self._allow(req)
        else:
            choices = ["allow", "deny"] if req.kind == FS_WRITE else req.choices
            if not choices and req.name in {"item/permissions/requestApproval", "mcpServer/elicitation/request"}:
                choices = ["accept", "decline"]
            if not choices:
                raise ValueError(f"The provider sent no supported permission choices: {req.name}")
            raw = self.ui.ask_permission(role, provider, req, self.c.data["workspace"], choices)
            if raw == "/yolo":
                self.set_yolo(True)
                decision = self._allow(req)
            else:
                action = "deny" if isinstance(raw, str) and raw in {"deny", "decline", "cancel"} else "allow"
                if req.name == "approval/request":
                    picked = (req.ids.get("muse_decisions") or {}).get(raw, "")
                    action = "deny" if picked in _muse_host.DENIED else "allow"
                if req.name == "session/request_permission":
                    option = next(o for o in req.raw["params"]["options"] if o["optionId"] == raw)
                    action = "deny" if option["kind"].startswith("reject_") else "allow"
                    if provider == "grok" and option["kind"] == "allow_always":
                        grants = self.c.data.setdefault("grok_persistent_grants", [])
                        if role not in grants:
                            grants.append(role)
                        self.c.save()
                decision = Decision(action, choice=raw)
        self.c.event("permission", request=req.to_dict(), decision=decision.__dict__)
        return decision

    def _record_answers(self, role, questions, answers):
        turns = self.c.data.get("chat_turns") or []
        is_chat = bool(getattr(self.c, "chat", False))
        record = {
            "role": role,
            "questions": questions,
            "answers": answers,
            "turn_number": None if is_chat else self.c.data.get("turn_number"),
            "chat_turn_number": turns[-1]["number"] if is_chat and turns else None,
            "time": now(),
        }
        request_id = getattr(self.ui, "last_question_request_id", None)
        if type(request_id) is int:
            record["request_id"] = request_id
        self.c.data["ask_user_history"].append(record)
        self.c.save()
        self.c.event("ask_user", **record)

    def _answer_form(self, req, role, provider):
        message = req.raw["params"].get("message") or "The agent has a question."
        questions = [dict(id=q["id"], question=q["text"], options=q["options"],
                          multi_select=q["multi"]) for q in req.questions]
        for record, q in zip(questions, req.questions):
            if q.get("header"):
                record["header"] = q["header"]
        items = []
        for q in req.questions:
            hints = []
            if q["multi"]:
                hints.append("Use commas between option numbers.")
            if q.get("other_adds"):
                hints.append("To add your own answer, type /other followed by your answer, "
                             "after any option numbers. Example: 1, /other TEXT")
            elif q["other"]:
                hints.append("To enter your own answer, type /other followed by your answer.")
            hints.append("Enter /decline to decline or /cancel to cancel this form.")
            items.append(dict(question=q, header=q.get("header"), hints=hints))

        def parse(index, raw):
            text = raw.strip()
            if text == "/decline":
                raise _FormExit(Decision.deny())
            if text == "/cancel":
                raise _FormExit(Decision.cancel())
            return form_answer(req.questions[index], text)

        intro = f"{provider} / {role}\n{message}"
        prev_form_req_id = None
        while True:
            try:
                if type(prev_form_req_id) is int:
                    parsed = self.ui.ask_questions(role, provider, items, parse, message=intro, form=True,
                                                   form_request_id=prev_form_req_id)
                else:
                    parsed = self.ui.ask_questions(role, provider, items, parse, message=intro, form=True)
            except _FormExit as exit_:
                return exit_.decision
            form_req_id = getattr(self.ui, "last_question_request_id", None)
            intro = None
            content = {}
            answers = []
            for values, answer in parsed:
                content.update(values)
                answers.append(answer)
            for q, answer in zip(req.questions, answers):
                echo = f"{q['text']}\n{self.ui.detail(answer)}"
                if hasattr(self.ui, "show_form_echo"):
                    self.ui.show_form_echo(echo, form_request_id=form_req_id)
                else:
                    self.ui.show(echo)
            choice = self.ui.choose("Review your answers.", ["Send answers", "Change answers", "Decline", "Cancel"],
                                    form_request_id=form_req_id)
            if choice == 0:
                self._record_answers(role, questions, answers)
                return Decision.answer(content)
            if choice == 2:
                return Decision.deny()
            if choice == 3:
                return Decision.cancel()
            prev_form_req_id = form_req_id

    def _choose_action(self, prompt, choices):
        # The worker and the phone use the same action IDs even if a label changes.
        actions = list(choices)
        index = self.ui.choose(prompt, list(choices.values()), actions=actions)
        return actions[index]

    def resolve_limit(self):
        if not self.c.data["pending_review_limit_decision"]:
            return True
        action = self._choose_action("The review limit was reached.", {
            "add_reviews": "Add reviews", "accept_blockers": "Accept with blockers", "abort": "Abort",
        })
        if action == "add_reviews":
            while True:
                raw = self.ui.ask("Number of additional reviews: ")
                try:
                    count = int(raw)
                    self.c.resolve_limit("add", count)
                    break
                except ValueError:
                    self.ui.show("Enter a positive integer.")
        else:
            self.c.resolve_limit("accept" if action == "accept_blockers" else "abort")
        return self.c.incomplete

    def show_notices(self):
        while self.c.notices:
            self.ui.show(self.c.notices.pop(0))

    def run_chat(self, text):
        """Run one chat turn: send the user message to the only agent and save its reply.

        A chat has no log and no review. The reply is the Agent text of the
        turn. A stopped or failed turn keeps the partial reply.
        """
        c = self.c
        role = "implementer"
        self.validate_efforts()
        number = c.begin_chat_turn(text)
        attached = None
        attached_ids = ()
        steering = None
        entered = 0
        try:
            while True:
                turn = c.data["chat_turns"][-1]
                opening = turn.get("steer_id")
                self.ui.begin_turn(role, c.data["roles"][role]["provider"], c.data["roles"][role]["model"],
                                   number, c.directory / f"{role}-wire.ndjson", chat=True)
                if opening:
                    self.ui.chat_message(number, text, steer_id=opening)
                else:
                    self.ui.chat_message(number, text)
                factory = getattr(self.ui, "open_steering", None)
                steering = factory(c, number) if factory else None
                if steering and turn.get("steers"):
                    carried = c.chat_records()[-1]["steers"]
                    if any(e["status"] != "queued" for e in carried):
                        raise ValueError("Cannot read the pending mid-turn messages.")
                    steering.in_flight = attached_ids
                    steering.carry(carried)
                entered = number
                if not self._chat_turn(number, text, steering, attached):
                    return
                attached = steering.attach_uuid
                # The first message becomes the opening. The rest of the
                # same Claude command are already on the provider's queue.
                attached_ids = steering.in_flight[1:] if attached else ()
                steer_id, text = steering.pending[0]
                self.ui.chat_steer_status(number, steer_id, "promoted", destination=number + 1)
                number += 1
        except BaseException:
            # Stop also covers the gap between promotion and run_turn.
            self.stop()
            if c.chat_running:
                turn = c.data["chat_turns"][-1]
                if turn["number"] > entered and turn.get("steer_id"):
                    # A stop can precede even the return from _chat_turn.
                    sent = set(attached_ids)
                    if steering:
                        sent.update(steering.in_flight)
                    for entry in turn.get("steers", []):
                        sid = entry["steer_id"]
                        status = "unknown" if sid in sent else "not_sent"
                        c.finish_steer(turn["number"], sid, status, "The turn stopped.")
                        self.ui.chat_steer_status(turn["number"], sid, status, "The turn stopped.")
                c.recover_chat()
            raise

    def _chat_turn(self, number, text, steering, attached):
        c = self.c
        role = "implementer"
        selection = c.data["roles"][role]
        outcome = "failed"
        dispatched = False
        active_host = None
        delivered_sid = None
        transcript_turns = []
        try:
            if c.data["accepted_turns"] or (c.task_derived_chat and c.data.get("exchange_layout_version")):
                c.sync_exchange()
                self.show_notices()
            force_replacement = False
            while True:
                active_host = None
                transcript_turns = []
                if attached:
                    host = self.hosts.get(role)
                    if host is None or not host.alive or host.session_id != c.data["provider_sessions"][role]:
                        raise RuntimeError("Cannot continue the queued Claude message.")
                    new = False
                else:
                    host, new, _ = self.host(role)
                active_host = host
                fresh_session = not self._session_has_context(role, host)
                prompt, transcript_turns = chat_prompt_details(
                    c, text, new_session=fresh_session, number=number,
                )
                self.ui.show(f"[mash -> {role} / {selection['provider']} / {selection['model'] or 'provider default'} / effort: {selection.get('effort') or 'provider default'}]")
                if self.ui.debug:
                    self.ui.debug_text(prompt)
                c.event("prompt", role=role, text=prompt, chat_turn=number)
                # Mash includes the notice of a stopped turn only once. A turn
                # that does not reply sets it again (Conversation.end_chat_turn).
                # A retry in a new session gets it again (see below).
                was_continue = bool(c.data.get("chat_continue_pending"))
                c.data["chat_continue_pending"] = False
                c.save()

                def tick(elapsed, result):
                    self._sync_host_session(role, host)
                # Start collecting current-turn output after session setup and
                # before the new prompt so replayed history is not captured.
                self.ui.start_capture()
                if isinstance(host, TestHost):
                    host.set_turn("chat")
                if steering:
                    if steering.cancelled():
                        raise KeyboardInterrupt
                    host.steering = steering
                dispatched = True
                options = {"attach_uuid": attached} if attached else {}
                result = None
                try:
                    result = host.run_turn(prompt, self.policy, on_tick=tick, **options)
                finally:
                    record_provider_run(c, host, selection, "chat", role, number, None, result)
                dispatched = False
                if steering and result.status != "session_unavailable":
                    steering.close()
                if result.status != "session_mismatch":
                    self._sync_host_session(role, host)
                if result.status == COMPLETED:
                    # Only a completed turn proves that the session received its
                    # initial instructions; keep them pending after a rejected start.
                    host.needs_role_prompt = False
                    host.needs_replacement_notice = False
                    c.data["session_prompt_sent"][role] = True
                    self._mark_prompted(role, host)
                    delivered_sid = host.session_id
                    notices = c.data.get("new_session_notice_pending", [])
                    if role in notices:
                        notices.remove(role)
                elif (result.status == "cancelled" and host.alive
                      and not getattr(host, "session_mismatch", False)
                      and getattr(host, "turn_accepted", False)):
                    self._mark_prompted(role, host)
                    delivered_sid = host.session_id
                    if new:
                        host.needs_role_prompt = True
                elif new:
                    host.needs_role_prompt = True
                c.save()
                c.event("result", chat_turn=number, status=result.status, errors=result.errors)
                if (result.status == "session_unavailable" and not force_replacement and not attached
                        and not (steering and steering.target)):
                    self.ui.show(f"The saved {role} session is not available. Start a new session in the same host mode.")
                    host.stop()
                    self.hosts.pop(role, None)
                    c.data["provider_sessions"][role] = None
                    c.data["session_prompt_sent"][role] = False
                    self._clear_prompted(role)
                    if "task_prompt_sent" in c.data:
                        c.data["task_prompt_sent"][role] = False
                    c.data.setdefault("resume_error", {r: None for r in ("implementer", "reviewer")})[role] = None
                    # The old session did not run the turn. The new session
                    # gets the same notices, and the reply starts again.
                    c.data["chat_continue_pending"] = was_continue
                    c.save()
                    self.ui.end_stream()
                    self.ui.stop_capture()
                    self.ui.activities.pop(role, None)
                    force_replacement = True
                    continue
                break
            if result.status == COMPLETED:
                outcome = "replied"
                self._set_resume_error(role, None)
            elif result.status == "cancelled":
                outcome = "interrupted"
                self.ui.show("The turn was stopped. The workspace may contain partial changes.")
            elif result.status == "session_mismatch":
                self.hosts.pop(role, None)
                host.stop()
                msg = (
                    f"The {role} provider returned a different session ID. Saved session kept. "
                    f"Retry, or use /reset-session {role} to start a fresh session."
                )
                self._set_resume_error(role, msg)
                self.ui.show(msg)
            else:
                errors = "; ".join(str(e) for e in result.errors or []) or result.status
                if getattr(host, "resume_requested", None) and not getattr(host, "resume_confirmed", False):
                    msg = (
                        f"Cannot confirm saved {role} session resume ({errors}). Saved session kept. "
                        f"Retry, or use /reset-session {role} to start a fresh session."
                    )
                    self._set_resume_error(role, msg)
                    self.ui.show(msg)
                else:
                    self._set_resume_error(role, None)
                    self.ui.show(f"The turn failed: {errors}")
                self.hosts.pop(role, None)
                host.stop()
        except (KeyboardInterrupt, EOFError):
            outcome = "interrupted"
            if self._cancel_host(role) and dispatched:
                live_host = self.hosts.get(role)
                if (live_host is not None and live_host.alive
                        and not getattr(live_host, "session_mismatch", False)
                        and getattr(live_host, "turn_accepted", False)):
                    self._mark_prompted(role, live_host)
                    delivered_sid = live_host.session_id
            self.ui.show("The turn was stopped. The workspace may contain partial changes.")
        except Exception as exc:
            self.stop()
            if (not isinstance(exc, HostResumeError) and active_host is not None
                    and getattr(active_host, "resume_requested", None)
                    and not getattr(active_host, "resume_confirmed", False)):
                msg = (
                    f"Cannot confirm saved {role} session resume ({exc}). Saved session kept. "
                    f"Retry, or use /reset-session {role} to start a fresh session."
                )
                self._set_resume_error(role, msg)
                self.ui.show(msg)
            else:
                self.ui.show(f"Error: {exc}")
        finally:
            self.ui.end_stream()
            reply = self.ui.stop_capture()
            if steering and active_host:
                active_host.steering = None
            promote = steering.finish(outcome) if steering else False
            if steering and steering.attach_uuid and not promote and active_host is not None:
                # Stop can arrive after Claude queued the next command but
                # before we commit to reading its output in the next turn.
                if self.hosts.get(role) is active_host:
                    active_host.stop()
                    self.hosts.pop(role)
            c.end_chat_turn(
                number,
                outcome,
                reply,
                delivered_session_id=delivered_sid,
                delivered_transcript_turns=transcript_turns if delivered_sid else None,
                promote=promote,
            )
            self.show_notices()
            self.ui.discard_input()
        return promote

    def run(self, role="implementer", manual=False, follow_up=""):
        self.validate_efforts()
        dispatched_role = None
        steering = None
        active_host = None
        active_role = None
        try:
            if self.c.data["turn_phase"] == "finalizing":
                self.c.finalize()
                self.ui.show("Saved log acceptance is complete. Select a role to continue.")
                return
            if not self.resolve_limit():
                return
            if follow_up:
                self.c.data.setdefault("user_instructions", []).append({"role": role, "text": follow_up})
                self.c.save()
                self.ui.user_instructions(role, follow_up)
            block = f"manual-{role}" if manual else "first-implementer"
            while self.c.incomplete:
                continuation = self.c.prepare(role)
                self.show_notices()
                failures = self.c.data["validation_failures"]
                validation_error = ""
                force_replacement = False
                while True:
                    self.c.sync_exchange()
                    self.show_notices()
                    active_host = None
                    active_role = role
                    host, new, replacement = self.host(role)
                    active_host = host
                    self._check_log_writer(role, host)
                    fresh_session = not self._session_has_context(role, host)
                    replacement = bool(fresh_session and (
                        replacement or force_replacement
                        or role in self.c.data.get("replacement_pending", [])
                        or role in self.c.data.get("new_session_notice_pending", [])
                    ))
                    prompt = turn_prompt(self.c, block, follow_up=follow_up,
                        continuation=continuation, replacement=replacement,
                        validation_error=validation_error, new_session=fresh_session)
                    # Send the role prompt when the session is new, when schema 3
                    # has not yet delivered task instructions to this session, or
                    # during a schema-2 chat-to-review handoff.
                    schema = self.c.data.get("schema_version", 1)
                    needs_task_prompt = (
                        new
                        or (schema == 3 and not self.c.data["task_prompt_sent"][role])
                        or (schema == 2 and role == "implementer" and self.c.data.get("review_handoff_pending"))
                    )
                    if needs_task_prompt:
                        prompt = role_prompt(role) + "\n\n" + prompt
                    selection = self.c.data["roles"][role]
                    self.ui.begin_turn(role, selection["provider"], selection["model"],
                        self.c.data["turn_number"], self.c.directory / f"{role}-wire.ndjson")
                    self.ui.show(f"[mash -> {role} / {selection['provider']} / {selection['model'] or 'provider default'} / effort: {selection.get('effort') or 'provider default'}]")
                    if self.ui.debug:
                        self.ui.debug_text(prompt)
                    self.c.event("prompt", role=role, text=prompt)
                    attempt = self.c.data["attempt_id"]
                    clarify = self.c.data["clarify_notes"][role]
                    self.c.data.setdefault("reopen_notes", {r: None for r in ("implementer", "reviewer")})
                    was_resume = role in self.c.data["resume_pending"]
                    self.c.data["clarify_notes"][role] = None
                    if role in self.c.data["resume_pending"]:
                        self.c.data["resume_pending"].remove(role)
                    self.c.save()
                    def tick(elapsed, result):
                        self._sync_host_session(role, host)
                    if isinstance(host, TestHost):
                        host.set_turn("task", self.c.data["assigned_log_path"])
                    factory = getattr(self.ui, "open_steering", None)
                    steering = factory(self.c, self.c.data["turn_number"]) if factory else None
                    if steering:
                        if steering.cancelled():
                            raise KeyboardInterrupt
                        host.steering = steering
                    dispatched_role = role
                    result = None
                    try:
                        result = host.run_turn(prompt, self.policy, on_tick=tick)
                    finally:
                        record_provider_run(self.c, host, selection, "task", role, self.c.data["turn_number"], attempt, result)
                    dispatched_role = None
                    if steering:
                        host.steering = None
                        steering.finish(result.status)
                        steering = None
                    if result.status != "session_mismatch":
                        self._sync_host_session(role, host)
                    if result.status == COMPLETED:
                        host.needs_role_prompt = False
                        host.needs_replacement_notice = False
                        self.c.data["session_prompt_sent"][role] = True
                        if needs_task_prompt and "task_prompt_sent" in self.c.data:
                            self.c.data["task_prompt_sent"][role] = True
                        self._mark_prompted(role, host)
                        notices = self.c.data.get("new_session_notice_pending", [])
                        if role in notices:
                            notices.remove(role)
                    elif (result.status == "cancelled" and host.alive
                          and not getattr(host, "session_mismatch", False)
                          and getattr(host, "turn_accepted", False)):
                        self._mark_prompted(role, host)
                        if new:
                            host.needs_role_prompt = True
                            if replacement:
                                host.needs_replacement_notice = True
                    elif new:
                        host.needs_role_prompt = True
                        if replacement:
                            host.needs_replacement_notice = True
                    self.c.save()
                    self.c.event("result", attempt_id=attempt, status=result.status, errors=result.errors)
                    if result.status == COMPLETED and self.c.data["reopen_notes"][role]:
                        # Only a completed turn proves that the provider got the
                        # follow-up. After a stop or a failure, send it again.
                        self.c.data["reopen_notes"][role] = None
                        self.c.save()
                    if result.status == "session_unavailable" and not force_replacement:
                        self.ui.show(f"The saved {role} session is not available. Start a new session in the same host mode.")
                        host.stop()
                        self.hosts.pop(role, None)
                        self.c.data["provider_sessions"][role] = None
                        self.c.data["session_prompt_sent"][role] = False
                        self._clear_prompted(role)
                        if "task_prompt_sent" in self.c.data:
                            self.c.data["task_prompt_sent"][role] = False
                        self.c.data.setdefault("resume_error", {r: None for r in ("implementer", "reviewer")})[role] = None
                        notices = self.c.data.setdefault("new_session_notice_pending", [])
                        if role not in notices:
                            notices.append(role)
                        self.c.data["clarify_notes"][role] = clarify
                        if was_resume:
                            self.c.data["resume_pending"].append(role)
                        self.c.prepare(role)
                        force_replacement = True
                        continue
                    if result.status == "session_mismatch":
                        self.c.interrupt("failed")
                        self.hosts.pop(role, None)
                        host.stop()
                        msg = (
                            f"The {role} provider returned a different session ID. Saved session kept. "
                            f"Retry, or use /reset-session {role} to start a fresh session."
                        )
                        self._set_resume_error(role, msg)
                        self.ui.show(msg)
                        return
                    if result.status != COMPLETED:
                        self.c.interrupt("interrupted" if result.status == "cancelled" else "failed")
                        if result.status != "cancelled" or not host.alive:
                            host.stop()
                            self.hosts.pop(role, None)
                        if result.status != "cancelled":
                            if getattr(host, "resume_requested", None) and not getattr(host, "resume_confirmed", False):
                                errors = "; ".join(str(e) for e in result.errors or []) or result.status
                                msg = (
                                    f"Cannot confirm saved {role} session resume ({errors}). Saved session kept. "
                                    f"Retry, or use /reset-session {role} to start a fresh session."
                                )
                                self._set_resume_error(role, msg)
                                self.ui.show(msg)
                                return
                            self._set_resume_error(role, None)
                        self.ui.show("The turn did not complete. The workspace may contain partial changes. Select /implementer or /reviewer to continue, or use /chat to chat with the implementer.")
                        return
                    self._set_resume_error(role, None)
                    try:
                        if not self.c.begin_finalization(attempt):
                            self.ui.show("The result does not match the active attempt. Mash did not accept the log.")
                            return
                    except LogValidationError as exc:
                        validation_error = str(exc)
                    else:
                        self.c.finalize()
                        self.ui.show_log(Path(self.c.data["assigned_log_path"]))
                        break
                    failures += 1
                    self.c.data["validation_failures"] += 1
                    self.c.interrupt("invalid_log")
                    self.ui.show(validation_error)
                    if failures >= 2:
                        action = self._choose_action("Log validation failed again.", {"retry": "Retry", "abort": "Abort"})
                        if action == "abort":
                            self.c.data["status"] = "aborted"
                            self.c.save()
                            return
                    self.c.prepare(role, retry=True)
                    block, follow_up, continuation = "invalid-log-retry", "", False
                if not self.c.incomplete or not self.resolve_limit():
                    break
                role = self.c.data["next_role"]
                block = "reviewer" if role == "reviewer" else "implementer-after-review"
                follow_up = ""
        except (KeyboardInterrupt, EOFError):
            if self.c.data["turn_phase"] == "finalizing":
                self.ui.show("Log acceptance is pending. Resume to finish it.")
            elif self.c.data["turn_phase"] == "running":
                interrupted_role = self.c.data["current_role"]
                if steering:
                    steering.close()
                confirmed = self._cancel_host(interrupted_role)
                if steering:
                    active_host.steering = None
                    steering.finish("interrupted")
                self.c.interrupt()
                if confirmed and dispatched_role == interrupted_role:
                    live_host = self.hosts.get(interrupted_role)
                    if (live_host is not None and live_host.alive
                            and not getattr(live_host, "session_mismatch", False)
                            and getattr(live_host, "turn_accepted", False)):
                        self._mark_prompted(interrupted_role, live_host)
                        self.c.save()
                self.ui.show("The turn was interrupted. The workspace may contain partial changes. Select /implementer or /reviewer to continue, or use /chat to chat with the implementer.")
            elif self.c.data["pending_review_limit_decision"]:
                self.ui.show("Cancelled. The review limit still needs a decision.")
            else:
                self.ui.show("Cancelled.")
        except Exception as exc:
            if self.c.data["turn_phase"] != "finalizing":
                self.stop()
                if steering:
                    active_host.steering = None
                    steering.finish("failed")
                self.c.interrupt("failed")
            if (not isinstance(exc, HostResumeError) and active_host is not None and active_role
                    and getattr(active_host, "resume_requested", None)
                    and not getattr(active_host, "resume_confirmed", False)):
                msg = (
                    f"Cannot confirm saved {active_role} session resume ({exc}). Saved session kept. "
                    f"Retry, or use /reset-session {active_role} to start a fresh session."
                )
                self._set_resume_error(active_role, msg)
                self.ui.show(msg)
            else:
                self.ui.show(f"Error: {exc}")
        finally:
            self.show_notices()
            self.ui.end_stream()
            self.ui.discard_input()
            if not self.c.incomplete:
                self.stop()
                if self.c.data["status"] == "completed":
                    self.ui.show("Conversation completed: " + ("The reviewer reported no blocking issue." if self.c.data["completion_reason"] == "reviewer_approved" else "The user accepted the result with blockers."))
                    self.ui.show(REOPEN_HINT)
                else:
                    self.ui.show("Conversation aborted.")

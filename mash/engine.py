"""Run one implementer and one reviewer in a deterministic loop."""
import json
from pathlib import Path
from .permissions import is_assigned_log
from .hosts import HOSTS, HostResumeError
from .antigravity_host import FORM, form_answer
from . import muse_host as _muse_host  # noqa: F401  (registers muse in HOSTS)
from .models import validate_efforts
from .prompts import chat_prompt, role_prompt, turn_prompt
from .protocol import Scene, Decision, QUESTION, FS_READ, FS_WRITE, COMPLETED
from .state import LogValidationError
from .test_agent import TestHost


# Terminal-only text. The GUI worker removes it (see gui_worker.TERMINAL_ONLY).
REOPEN_HINT = "Enter a new task, or use /reopen TEXT to continue this conversation."
YOLO_WARNING = ("Warning: Yolo approves tool actions for both roles without permission questions. "
                "User questions still require an answer.")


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
                if self.c.data["roles"][role]["provider"] == "grok":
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

    def _cancel_host(self, role):
        """Cancel the active turn via the provider protocol; escalate if unconfirmed (FR-7.11a)."""
        host = self.hosts.get(role)
        if host is None:
            return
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
        if confirmed and host.alive:
            if host.session_id and host.session_id != self.c.data["provider_sessions"].get(role):
                self.c.data["provider_sessions"][role] = host.session_id
                self.c.save()
            return
        self.ui.show("Stop the provider process group because mash cannot confirm that all work stopped.")
        host.stop()
        self.hosts.pop(role, None)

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
        if role in self.hosts and self.hosts[role].alive:
            host = self.hosts[role]
            notice_pending = role in self.c.data.get("new_session_notice_pending", [])
            needs_prompt = (not self.c.data["session_prompt_sent"][role]
                            or getattr(host, "needs_role_prompt", False))
            return host, needs_prompt, (
                notice_pending or getattr(host, "needs_replacement_notice", False)
            )
        if role in self.hosts:
            self.hosts.pop(role).stop()
        saved = self.c.data["provider_sessions"][role]
        provider = self.c.data["roles"][role]["provider"]
        if provider == "grok" and saved and self.c.data.get("grok_permission_sessions", {}).get(role) != saved:
            self.reset_grok_session(role)
            saved = None
        replacement = (role in self.c.data.get("replacement_pending", [])
                       or role in self.c.data.get("new_session_notice_pending", []))
        try:
            host = self._start_host(role, provider, resume=saved)
        except Exception as exc:
            host = self.hosts.get(role)
            if host is not None:
                host.stop()
            if isinstance(exc, HostResumeError):
                raise
            if not saved:
                raise
            self.ui.show(f"The saved {role} session is not available. Start a new session in the same host mode.")
            replacement = True
            notices = self.c.data.setdefault("new_session_notice_pending", [])
            if role not in notices:
                notices.append(role)
            host = self._start_host(role, provider)
        self.c.data["provider_sessions"][role] = host.session_id
        if provider == "grok":
            self.c.data.setdefault("grok_permission_sessions", {})[role] = host.session_id
        if not saved or replacement:
            self.c.data["session_prompt_sent"][role] = False
        self.c.save()
        return host, not self.c.data["session_prompt_sent"][role], replacement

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
                header = q["header"] if "answer_key" in q and q.get("header") and q["header"] != q["text"] else None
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
            for q, answer in zip(req.questions, parsed):
                if muse:
                    answers[q["id"]] = answer
                    questions.append(dict(id=q["id"], question=q["text"],
                                          options=q["options"],
                                          multi_select=bool(q.get("multi"))))
                    answer_list.append(next(iter(answer.values())))
                    continue
                questions.append(dict(question=q["text"], options=q.get("options", []), multi_select=bool(q.get("multi"))))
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
        record = {"role": role, "questions": questions, "answers": answers}
        self.c.data["ask_user_history"].append(record)
        self.c.save()
        self.c.event("ask_user", **record)

    def _answer_form(self, req, role, provider):
        message = req.raw["params"].get("message") or "The agent has a question."
        questions = [dict(id=q["id"], question=q["text"], options=q["options"],
                          multi_select=q["multi"]) for q in req.questions]
        items = []
        for q in req.questions:
            hints = []
            if q["multi"]:
                hints.append("Use commas between option numbers.")
            if q["other"]:
                hints.append("To enter your own answer, type /other followed by your answer.")
            hints.append("Enter /decline to decline or /cancel to cancel this form.")
            items.append(dict(question=q, header=None, hints=hints))

        def parse(index, raw):
            text = raw.strip()
            if text == "/decline":
                raise _FormExit(Decision.deny())
            if text == "/cancel":
                raise _FormExit(Decision.cancel())
            return form_answer(req.questions[index], text)

        intro = f"{provider} / {role}\n{message}"
        while True:
            try:
                parsed = self.ui.ask_questions(role, provider, items, parse, message=intro, form=True)
            except _FormExit as exit_:
                return exit_.decision
            intro = None
            content = {}
            answers = []
            for values, answer in parsed:
                content.update(values)
                answers.append(answer)
            for q, answer in zip(req.questions, answers):
                self.ui.show(f"{q['text']}\n{self.ui.detail(answer)}")
            choice = self.ui.choose("Review your answers.", ["Send answers", "Change answers", "Decline", "Cancel"])
            if choice == 0:
                self._record_answers(role, questions, answers)
                return Decision.answer(content)
            if choice == 2:
                return Decision.deny()
            if choice == 3:
                return Decision.cancel()

    def resolve_limit(self):
        if not self.c.data["pending_review_limit_decision"]:
            return True
        choice = self.ui.choose("The review limit was reached.", ["Add reviews", "Accept with blockers", "Abort"])
        if choice == 0:
            while True:
                raw = self.ui.ask("Number of additional reviews: ")
                try:
                    count = int(raw)
                    self.c.resolve_limit("add", count)
                    break
                except ValueError:
                    self.ui.show("Enter a positive integer.")
        else:
            self.c.resolve_limit("accept" if choice == 1 else "abort")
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
        selection = c.data["roles"][role]
        outcome = "failed"
        self.ui.begin_turn(role, selection["provider"], selection["model"], number,
                           c.directory / f"{role}-wire.ndjson", chat=True)
        self.ui.chat_message(number, text)
        try:
            force_replacement = False
            while True:
                host, new, _ = self.host(role)
                prompt = chat_prompt(c, text, new_session=new, number=number)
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
                    if host.session_id != c.data["provider_sessions"][role]:
                        c.data["provider_sessions"][role] = host.session_id
                        c.save()
                # Start collecting current-turn output after session setup and
                # before the new prompt so replayed history is not captured.
                self.ui.start_capture()
                if isinstance(host, TestHost):
                    host.set_turn("chat")
                result = host.run_turn(prompt, self.policy, on_tick=tick)
                c.data["provider_sessions"][role] = host.session_id
                if result.status == COMPLETED:
                    # Only a completed turn proves that the session received its
                    # initial instructions; keep them pending after a rejected start.
                    host.needs_role_prompt = False
                    host.needs_replacement_notice = False
                    c.data["session_prompt_sent"][role] = True
                    notices = c.data.get("new_session_notice_pending", [])
                    if role in notices:
                        notices.remove(role)
                elif new:
                    host.needs_role_prompt = True
                c.save()
                c.event("result", chat_turn=number, status=result.status, errors=result.errors)
                if result.status == "session_unavailable" and not force_replacement:
                    self.ui.show(f"The saved {role} session is not available. Start a new session in the same host mode.")
                    host.stop()
                    self.hosts.pop(role, None)
                    c.data["provider_sessions"][role] = None
                    c.data["session_prompt_sent"][role] = False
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
            elif result.status == "cancelled":
                outcome = "interrupted"
                self.ui.show("The turn was stopped. The workspace may contain partial changes.")
            else:
                errors = "; ".join(str(e) for e in result.errors or []) or result.status
                self.ui.show(f"The turn failed: {errors}")
                host.stop()
        except (KeyboardInterrupt, EOFError):
            outcome = "interrupted"
            self._cancel_host(role)
            self.ui.show("The turn was stopped. The workspace may contain partial changes.")
        except Exception as exc:
            self.stop()
            self.ui.show(f"Error: {exc}")
        finally:
            self.ui.end_stream()
            reply = self.ui.stop_capture()
            c.end_chat_turn(number, outcome, reply)
            self.show_notices()
            self.ui.discard_input()

    def run(self, role="implementer", manual=False, follow_up=""):
        self.validate_efforts()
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
                    host, new, replacement = self.host(role)
                    replacement = (replacement or force_replacement
                                   or role in self.c.data.get("replacement_pending", [])
                                   or role in self.c.data.get("new_session_notice_pending", []))
                    prompt = turn_prompt(self.c, block, follow_up=follow_up,
                        continuation=continuation, replacement=replacement,
                        validation_error=validation_error, new_session=new)
                    # After a chat, the live session got only the chat
                    # instructions. Send the role prompt until mash accepts
                    # the first implementation log.
                    if new or (role == "implementer" and self.c.data.get("review_handoff_pending")):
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
                        if host.session_id != self.c.data["provider_sessions"][role]:
                            self.c.data["provider_sessions"][role] = host.session_id
                            self.c.save()
                    if isinstance(host, TestHost):
                        host.set_turn("task", self.c.data["assigned_log_path"])
                    result = host.run_turn(prompt, self.policy, on_tick=tick)
                    self.c.data["provider_sessions"][role] = host.session_id
                    if result.status == COMPLETED:
                        host.needs_role_prompt = False
                        host.needs_replacement_notice = False
                        self.c.data["session_prompt_sent"][role] = True
                        notices = self.c.data.get("new_session_notice_pending", [])
                        if role in notices:
                            notices.remove(role)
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
                        notices = self.c.data.setdefault("new_session_notice_pending", [])
                        if role not in notices:
                            notices.append(role)
                        self.c.data["clarify_notes"][role] = clarify
                        if was_resume:
                            self.c.data["resume_pending"].append(role)
                        self.c.prepare(role)
                        force_replacement = True
                        continue
                    if result.status != COMPLETED:
                        self.c.interrupt("interrupted" if result.status == "cancelled" else "failed")
                        if result.status != "cancelled" or not host.alive:
                            host.stop()
                            self.hosts.pop(role, None)
                        self.ui.show("The turn did not complete. The workspace may contain partial changes. Select /implementer or /reviewer to continue.")
                        return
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
                        choice = self.ui.choose("Log validation failed again.", ["Retry", "Abort"])
                        if choice == 1:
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
                self.c.interrupt()
                self._cancel_host(self.c.data["current_role"])
                self.ui.show("The turn was interrupted. The workspace may contain partial changes. Select /implementer or /reviewer to continue.")
            elif self.c.data["pending_review_limit_decision"]:
                self.ui.show("Cancelled. The review limit still needs a decision.")
            else:
                self.ui.show("Cancelled.")
        except Exception as exc:
            if self.c.data["turn_phase"] != "finalizing":
                self.c.interrupt("failed")
                self.stop()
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

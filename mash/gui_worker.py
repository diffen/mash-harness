"""Run one conversation for the desktop GUI.

`mash serve` starts one worker process for each open conversation. The worker
reads JSON lines on stdin and writes JSON lines on stdout. The engine runs in
the main thread, so a stop request uses SIGINT, as Ctrl-C does in the terminal.
See PROTOCOL.md for the message formats.
"""
import argparse
import io
import json
import os
import queue
import re
import signal
import sys
import threading
import time
from pathlib import Path

from .activity import Activity
from .config import PROVIDERS
from .exchange import initialize_workspace
from .output import Output, run_and_exit
from .state import atomic_write
from .steering import Steering
from .ui import UI, safe_text

JOURNAL = "gui-events.ndjson"
# GUI settings for one conversation, in the canonical conversation directory.
GUI_SETTINGS = "gui-settings.json"
ROLES = ("implementer", "reviewer")


STEER_PROVIDERS = {"antigravity", "claude", "codex", "test"}


def gui_providers():
    """Return the providers that the GUI offers.

    The offline `test` provider is for development and tests. The terminal
    hides it in its menus. The GUI shows it only if MASH_GUI_TEST_PROVIDER is 1.
    """
    if os.environ.get("MASH_GUI_TEST_PROVIDER") == "1":
        return PROVIDERS
    return tuple(p for p in PROVIDERS if p != "test")


def read_gui_settings(directory):
    try:
        data = json.loads((Path(directory) / GUI_SETTINGS).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def last_seq(path):
    """Return the largest `seq` in a saved journal, or 0."""
    largest = 0
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    seq = json.loads(line).get("seq")
                except (ValueError, AttributeError):
                    continue
                if type(seq) is int:
                    largest = max(largest, seq)
    except OSError:
        pass
    return largest


def clean_choice(choice):
    choice = choice if isinstance(choice, dict) else {}
    return {key: choice.get(key) or None for key in ("provider", "model", "effort")}


def check_provider(role, provider):
    """Refuse a provider name before mash runs it as a command."""
    if provider not in gui_providers():
        raise ValueError(f"Select a known provider for the {role}.")

# Terminal-only text. The GUI shows this information in its own controls.
TERMINAL_ONLY = (
    "Use /save-defaults to keep these choices for future runs.",
    " Also applies to new conversations in this workspace during this mash session.",
    "These role settings also apply to new conversations in this workspace during this mash session.",
    "Role settings apply to new tasks in this mash process. Personal configuration did not change.",
    "Role settings apply to new conversations in this mash process. Personal configuration did not change.",
    " If you restart mash, use /resume first.",
    "Enter a new task.",
    "Enter text to start a new conversation.",
    "Enter a new task, or use /reopen TEXT to continue this conversation.",
    "Enter a new task, use /reopen TEXT to continue this conversation, or use /chat to chat with the implementer.",
    "Enter a new request, use /reopen TEXT to continue this conversation, or use /chat to chat with the implementer.",
    ", or use /chat to chat with the implementer",
    "Enter the next message.",
)
COMMAND_NAMES = re.compile(r"(?<![\w/])/(implementer|reviewer)\b")
RESET_COMMAND = re.compile(r"(?<![\w/])/reset-session(?:\s+(?:implementer|reviewer))?\b")


def gui_text(text):
    """Remove terminal-only sentences and use GUI button names."""
    for phrase in TERMINAL_ONLY:
        text = text.replace(phrase, "")
    text = RESET_COMMAND.sub("Start fresh session", text)
    return COMMAND_NAMES.sub(lambda m: f"Run {m[1]}", text).strip()


def chat_run(run):
    """Return only the display fields for one Chat dispatch."""
    if (isinstance(run, dict) and run.get("mode") == "chat" and type(run.get("turn")) is int
            and isinstance(run.get("provider"), str)):
        model = run.get("model")
        return dict(number=run["turn"], provider=safe_text(run["provider"]),
                    model=safe_text(model) if isinstance(model, str) else None)
    return None


def summary(c, *, detail=True):
    """Return the conversation fields that the GUI shows."""
    d = c.data
    blockers = None
    review = d["latest_accepted_logs"].get("reviewer")
    if review:
        try:
            with open(review, encoding="utf-8", errors="replace") as f:
                first = f.readline().strip()
            blockers = {"Blockers: Yes": True, "Blockers: No": False}.get(first)
        except OSError:
            pass
    keys = ("id", "task", "workspace", "status", "next_role", "turn_number", "turn_phase",
            "current_role", "roles", "yolo", "max_reviews", "accepted_turns",
            "completion_reason", "pending_review_limit_decision", "created_at", "updated_at")
    out = {key: d.get(key) for key in keys}
    if c.panel:
        from .brainstorm import panel_status, snapshot
        out.update(mode="brainstorm", panel_status=panel_status(d["brainstorm"]))
        if detail:
            out["panel"] = snapshot(d["brainstorm"], d["workspace"], c.directory)
    else:
        out["mode"] = "chat" if c.chat else "task"
    turns = d.get("chat_turns") or []
    runs = d.get("provider_runs")
    if turns and runs and (latest := chat_run(runs[-1])):
        out["last_chat_run"] = latest
    raw_resume_error = d.get("resume_error") or {r: None for r in ROLES}
    resume_error = {
        r: (gui_text(safe_text(raw_resume_error.get(r))) if raw_resume_error.get(r) else None)
        for r in ROLES
    }
    out.update(**c.name_fields(), incomplete=c.incomplete, review_count=c.review_count, blockers=blockers,
               directory=str(c.directory), chat=c.chat, chat_origin=c.chat_origin,
               has_task_to_chat=c.has_task_to_chat,
               suspended_reviewer=d.get("suspended_reviewer"),
               has_saved_session={r: bool(d["provider_sessions"].get(r)) for r in ROLES},
               resume_error=resume_error,
               chat_turn_count=len(turns), chat_running=c.chat_running,
               last_chat_outcome=turns[-1]["outcome"] if turns else None)
    return out


class RemoteUI(UI):
    """A UI that sends structured events and waits for GUI answers."""

    def __init__(self, emit, debug=False, next_id=None, on_saved=None):
        super().__init__(reader=self._no_reader, output=io.StringIO(), debug=debug)
        self.emit = emit
        self.answers = queue.Queue()
        self.pending = None
        self._next_request = 0
        # The worker gives request IDs from its event sequence, so that the IDs
        # stay unique when a later worker opens the same conversation.
        self.next_id = next_id or self._count
        self.on_saved = on_saved
        self._stream_text = []
        self._deferred_events = []
        self._previous_form = None
        self._last_request_id = None
        self.last_question_request_id = None
        self.conversation = None

    def _count(self):
        self._next_request += 1
        return self._next_request

    def conversation_saved(self, conversation):
        self.conversation = conversation
        if self.on_saved is not None:
            self.on_saved(conversation)

    @staticmethod
    def _no_reader(prompt):
        raise EOFError("The GUI worker has no terminal input.")

    def enable_history(self, path):
        pass

    def discard_input(self):
        pass

    def show(self, text):
        text = gui_text(safe_text(text))
        if not text:
            return
        with self.lock:
            self.end_stream()
            self.emit({"type": "note", "text": text})

    def show_user_text(self, text):
        # User text is exact. Do not apply the GUI wording changes.
        with self.lock:
            self.end_stream()
            self.emit({"type": "note", "text": safe_text(text)})

    def show_form_echo(self, text, *, form_request_id=None):
        # Form echoes preserve exact question and answer text and tag the form request ID.
        text = safe_text(text)
        if not text:
            return
        with self.lock:
            self.end_stream()
            event = {"type": "note", "text": text}
            if type(form_request_id) is int:
                event["form_request_id"] = form_request_id
            self.emit(event)

    def show_reopen(self, conversation, text, reviews):
        # User text is exact. Do not apply the GUI wording changes.
        reopenings = conversation.data.get("reopenings") or []
        turn_number = reopenings[-1]["turn_number"] if reopenings else conversation.data["turn_number"]
        with self.lock:
            self.end_stream()
            self.emit({
                "type": "reopen",
                "number": len(reopenings) or 1,
                "turn_number": turn_number,
                "text": safe_text(text),
                "reviews": reviews,
                "max_reviews": conversation.data["max_reviews"],
            })

    def show_mode_change(self, transition):
        if not transition:
            return
        with self.lock:
            self.end_stream()
            if transition.get("kind") == "task_to_chat":
                self.emit({
                    "type": "mode_change",
                    "number": transition["number"],
                    "kind": "task_to_chat",
                    "after_turn_number": transition["after_turn_number"],
                    "after_chat_turn": transition["after_chat_turn"],
                    "previous_status": transition.get("previous_status"),
                })
            else:
                self.emit({
                    "type": "mode_change",
                    "number": transition["number"],
                    "kind": "chat_to_task",
                    "after_turn_number": transition["after_turn_number"],
                    "after_chat_turn": transition["after_chat_turn"],
                    "reviews": transition.get("reviews"),
                    "max_reviews": transition.get("max_reviews"),
                    "resume_planned": bool(transition.get("resume_planned")),
                    "text": safe_text(transition.get("text") or ""),
                })

    def debug_text(self, text):
        # Debug output is exact. Do not apply the GUI wording changes.
        with self.lock:
            self._end_display_stream()
            self.emit({"type": "debug", "text": safe_text(text)})

    def tool_line(self, role, text, *, break_capture=True, tool_id=None):
        with self.lock:
            event = {"type": "activity", "role": role, "text": safe_text(text)}
            if tool_id is not None:
                event["tool_id"] = safe_text(tool_id)
            if break_capture:
                self.end_stream()
                self.emit(event)
            elif self._stream_key is not None:
                # Keep the open display stream contiguous across a transport
                # recovery notice; emit the notice when the stream block ends.
                self._deferred_events.append(event)
            else:
                self.emit(event)

    def stream(self, key, text, *, tool_id=None):
        with self.lock:
            tid = safe_text(tool_id) if tool_id is not None else None
            stream_key = (key[0], key[1], tid)
            if self._stream_key != stream_key:
                if self._stream_key is not None:
                    self.end_stream()
                self._stream_key = stream_key
            text = safe_text(text)
            self._capture_text(key, text)
            self._stream_text.append(text)
            event = {"type": "stream", "role": key[0], "kind": key[1], "text": text}
            if tid is not None:
                event["tool_id"] = tid
            self.emit(event, persist=False)

    def _end_display_stream(self):
        if self._stream_key is not None:
            role, kind, tid = self._stream_key
            text = "".join(self._stream_text)
            self._stream_key, self._stream_text = None, []
            # Live chunks are not saved. The journal keeps one record for each block.
            # The GUI replaces its live chunks with this complete block.
            if text:
                event = {"type": "stream", "role": role, "kind": kind, "text": text, "final": True}
                if tid is not None:
                    event["tool_id"] = tid
                self.emit(event)
            else:
                self.emit({"type": "stream_end"}, persist=False)
        if self._deferred_events:
            deferred, self._deferred_events = self._deferred_events, []
            for event in deferred:
                self.emit(event)

    def end_stream(self):
        with self.lock:
            self._capture_open = False
            self._end_display_stream()

    def begin_turn(self, role, provider, model, number, record, chat=False):
        with self.lock:
            self.end_stream()
            self.activities[role] = Activity(self, role, provider, record)
            event = {"type": "turn", "role": role, "provider": provider, "model": model,
                     "number": number, "record": str(record)}
            if chat:
                event["chat"] = True
            self.emit(event)

    def chat_message(self, number, text, *, steer_id=None):
        # User text is exact. Do not apply the GUI wording changes.
        with self.lock:
            self.end_stream()
            event = {"type": "message", "number": number, "text": safe_text(text)}
            if steer_id:
                event["steer_id"] = steer_id
            self.emit(event)

    def chat_steer(self, number, entry):
        with self.lock:
            self.end_stream()
            self.emit({**entry, "type": "steer", "number": number, "text": safe_text(entry["text"])})

    def chat_steer_status(self, number, steer_id, status, reason=None, destination=None):
        with self.lock:
            event = dict(type="steer_status", number=number, steer_id=steer_id, status=status)
            if self.conversation and not self.conversation.chat:
                event["task_role"] = self.conversation.data["current_role"]
            if reason:
                event["reason"] = safe_text(reason)
            if destination:
                event["destination"] = destination
            self.emit(event)

    def user_instructions(self, role, text):
        # User text is exact. Do not apply the GUI wording changes.
        with self.lock:
            self.end_stream()
            self.emit({"type": "instructions", "role": role, "text": safe_text(text)})

    def show_log(self, path):
        path = Path(path)
        # Show the canonical accepted bytes. The workspace copy can change
        # after acceptance.
        source = path
        if self.conversation is not None:
            canonical = self.conversation.directory / "history" / path.name
            if canonical.is_file():
                source = canonical
        body = source.read_text(encoding="utf-8", errors="replace")
        role = "reviewer" if path.name.endswith("-review-log.md") else "implementer"
        self.end_stream()
        self.emit({"type": "log", "role": role, "path": str(path), "text": safe_text(body)})

    # Requests block the engine thread until the GUI sends an answer.

    def request(self, kind, **body):
        # Publication and the wait are in one cleanup scope. A Stop (SIGINT)
        # can arrive at any point after the request is published. The request
        # then always gets `request_closed`.
        published = None
        cancelled = True
        try:
            with self.lock:
                self.end_stream()
                request = {"type": "request", "id": self.next_id(), "kind": kind, **body}
                if getattr(self, "panel_attempt", None):
                    request.update(attempt=self.panel_attempt,role=self.panel_member)
                published = request
                self.pending = request
                self.emit(request)
            while True:
                msg = self.answers.get()
                if msg.get("cancel_panel"):
                    if msg.get("attempt") == getattr(self, "panel_attempt", None):
                        raise InterruptedError("Stopped.")
                    continue
                if msg.get("request_id") == request["id"]:
                    value = msg.get("value")
                    cancelled = False
                    self._last_request_id = request["id"]
                    return value if isinstance(value, dict) else {}
        finally:
            if published is not None:
                self._close_request(published["id"], cancelled)

    def _close_request(self, request_id, cancelled):
        # A SIGINT during the cleanup must not prevent `request_closed`.
        # Complete it, then give the stop to the caller.
        stopped = False
        while True:
            try:
                with self.lock:
                    self.pending = None
                    self.emit({"type": "request_closed", "id": request_id, "cancelled": cancelled})
                break
            except KeyboardInterrupt:
                stopped = True
        if stopped:
            raise KeyboardInterrupt

    def answered(self, text, *, request_id=None, answers=None, action=None):
        """Record the user's answer in the timeline. Mash records answers to agent questions separately."""
        event = {"type": "answered", "text": safe_text(text)}
        if request_id is not None:
            event["request_id"] = request_id
        if answers is not None:
            event["answers"] = [safe_text(item) for item in answers]
        if action is not None:
            event["action"] = action
        self.emit(event)

    def ask(self, prompt):
        while True:
            value = self.request("ask", prompt=safe_text(prompt)).get("text")
            if isinstance(value, str):
                self.answered(value, request_id=self._last_request_id)
                return value

    def choose(self, prompt, choices, cancel=False, *, form_request_id=None, actions=None):
        extra = {"form_request_id": form_request_id} if type(form_request_id) is int else {}
        if actions is not None:
            extra["actions"] = actions
        while True:
            value = self.request("choose", prompt=safe_text(prompt),
                                 choices=[safe_text(c) for c in choices], cancel=cancel, **extra)
            index = value.get("index")
            if index is None and cancel:
                self.answered("Cancelled", request_id=self._last_request_id)
                return None
            if type(index) is int and 0 <= index < len(choices):
                self.answered(choices[index], request_id=self._last_request_id)
                return index

    def ask_permission(self, role, provider, req, workspace, choices):
        lines = [safe_text(line) for line in self.permission_lines(role, provider, req, workspace)]
        labels = [safe_text(self.permission_choice(req, choice)) for choice in choices]
        params = req.raw.get("params") or {}
        options = params.get("options", [])
        details = (req.target or req.raw.get("summary") or req.raw.get("input")
                   or (params.get("toolCall") or {}).get("title") or params.get("permissions"))
        scopes = []
        for choice in choices:
            kind = choice
            if req.name == "session/request_permission":
                kind = next((o.get("kind") for o in options if o.get("optionId") == choice), None)
            elif req.name == "approval/request":
                kind = (req.ids.get("muse_decisions") or {}).get(choice)
            scope = "unknown"
            if kind in ("allow_once", "accept", "allow", "approved"):
                scope = "once"
            elif kind in ("decline", "deny", "cancel", "reject_once", "denied", "abort"):
                scope = "deny"
            elif kind in ("acceptForSession", "approvedForSession"):
                scope = "session"
            elif kind in ("allow_always", "reject_always"):
                scope = "persistent"
            if scope != "deny" and not details:
                scope = "unknown"
            scopes.append(scope)
        while True:
            value = self.request("permission", role=role, provider=provider, lines=lines,
                                 choices=labels, scopes=scopes)
            if value.get("yolo") is True:
                self.answered("Approve all actions (YOLO)", request_id=self._last_request_id)
                return "/yolo"
            index = value.get("index")
            if type(index) is int and 0 <= index < len(choices):
                self.answered(labels[index], request_id=self._last_request_id)
                return choices[index]

    def ask_questions(self, role, provider, items, parse, message=None, form=False, *, form_request_id=None):
        values = [""] * len(items)
        # "Change answers" in a provider form asks the same items again. Show
        # the previous answers, so that the user can edit them.
        if form and self._previous_form is not None and self._previous_form[0] is items:
            values = list(self._previous_form[1])
        self._previous_form = None
        errors = [None] * len(items)
        prev_req_id = form_request_id if (form and type(form_request_id) is int) else None
        retry_of_id = None
        while True:
            shown = []
            for item, value, error in zip(items, values, errors):
                q = item["question"]
                shown.append({"header": safe_text(item.get("header") or ""), "text": safe_text(q["text"]),
                              "options": [safe_text(o) for o in q.get("options", [])],
                              "multi": bool(q.get("multi")), "other": bool(q.get("other")),
                              "other_adds": bool(q.get("other_adds")),
                              "hints": [safe_text(h) for h in item.get("hints", ())],
                              "value": value, "error": error})
            extra = {}
            if type(prev_req_id) is int:
                extra["form_request_id"] = prev_req_id
            elif type(retry_of_id) is int:
                extra["retry_of"] = retry_of_id
            answer = self.request("questions", role=role, provider=provider, form=form,
                                  message=safe_text(message or ""), items=shown, **extra)
            req_id = self._last_request_id
            if form and answer.get("action") in {"decline", "cancel"}:
                act = answer["action"]
                self.answered("Declined" if act == "decline" else "Cancelled", request_id=req_id, action=act)
                parse(0, "/" + act)
            raw = answer.get("answers")
            if not isinstance(raw, list) or len(raw) != len(items) or not all(isinstance(v, str) for v in raw):
                if form:
                    prev_req_id = req_id
                else:
                    retry_of_id = req_id
                continue
            values = raw
            parsed, errors = [], [None] * len(items)
            for index, text in enumerate(raw):
                try:
                    parsed.append(parse(index, text))
                except ValueError as exc:
                    errors[index] = str(exc)
                    parsed.append(None)
                except Exception:
                    if form and text.strip() in {"/decline", "/cancel"}:
                        act = text.strip()[1:]
                        self.answered("Declined" if act == "decline" else "Cancelled", request_id=req_id, action=act)
                    raise
            if not any(errors):
                described = [self._describe_parsed(val, form=form) for val in parsed]
                self.last_question_request_id = req_id
                self.answered("\n".join(described), request_id=req_id, answers=described)
                if form:
                    self._previous_form = (items, list(raw))
                return parsed
            if form:
                prev_req_id = req_id
            else:
                retry_of_id = req_id

    @staticmethod
    def _describe_parsed(value, *, form=False):
        if form and isinstance(value, tuple) and len(value) == 2:
            value = value[1]
        if isinstance(value, dict) and value:
            value = next(iter(value.values()))
        if isinstance(value, list):
            return ", ".join(str(item) for item in value)
        return "" if value is None else str(value)


class Worker:
    def __init__(self, args):
        from .cli import Application, parser
        from .config import read_config
        self.lock = threading.Lock()
        self.output = Output()
        self.seq = 0
        self.debug = args.debug
        self.journal_path = None
        self.buffer = []
        self.commands = queue.Queue()
        self.busy = False
        # Command cancellation (see cancel). `current` is the ID of the
        # command that runs. Commands with an ID up to `cancelled` do not run.
        self.run_lock = threading.Lock()
        self.current = None
        self.cancelled = 0
        self.conversation = None
        if args.conversation:
            # Continue the sequence of the saved journal. The clock can move
            # back between two workers.
            self.seq = last_seq(Path(args.state_dir) / args.conversation / JOURNAL)
        self.ui = RemoteUI(self.emit, debug=args.debug, next_id=self.next_seq, on_saved=self.saved)
        self.steering = None
        self.ui.open_steering = self.open_steering
        self.ui.panel_activity = lambda attempt, text: self.write(
            dict(type="panel_activity", attempt=attempt, text=text))
        argv = ["--workspace", args.workspace, "--state-dir", args.state_dir]
        self.app = Application(parser().parse_args(argv), read_config(), self.ui)
        # The GUI header shows the roles, limits, and state. Do not repeat them.
        self.app.locking = True
        self.app.summary = lambda: None
        # The GUI shows the saved chat turns. Do not repeat the last one as notes.
        self.app.show_last_chat_turn = lambda c: None

    # Output

    def write(self, msg):
        self.output.write(msg)

    def next_seq(self):
        with self.lock:
            self.seq = max(self.seq + 1, time.time_ns() // 1000)
            return self.seq

    def emit(self, event, persist=True, live=True):
        # The sequence number orders events across worker restarts. The GUI
        # uses it to merge saved events with live events without duplicates.
        event = {**event, "seq": self.next_seq()}
        if live:
            self.write({"type": "event", "event": event})
        if not persist:
            return
        with self.lock:
            if self.journal_path is None:
                self.buffer.append(event)
                return
            self._append([event])

    def _append(self, events):
        fd = os.open(self.journal_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as f:
            for event in events:
                f.write(json.dumps(event, ensure_ascii=False) + "\n")

    def saved(self, c):
        if self.conversation is None:
            self.conversation = c
            if self.debug and not read_gui_settings(c.directory).get("debug"):
                # Later workers of this conversation also show debug output.
                atomic_write(c.directory / GUI_SETTINGS, (json.dumps({"debug": True}) + "\n").encode())
            with self.lock:
                self.journal_path = c.directory / JOURNAL
                self._append(self.buffer)
                self.buffer = []
            self.write({"type": "created", "id": c.data["id"]})
        if c is self.conversation:
            self.write({"type": "state", "conversation": summary(c)})

    def set_busy(self, value):
        self.busy = value
        self.write({"type": "busy", "value": value})

    # Input

    def open_steering(self, c, number):
        provider = c.data["roles"][c.data["current_role"]]["provider"]
        if provider not in STEER_PROVIDERS or provider not in gui_providers():
            return None
        command = self.current

        def publish(target):
            self.write(dict(type="steering", command=command, target=target, supported=bool(target)))

        def refuse(steer_id, reason):
            self.write(dict(type="steer_refused", steer_id=steer_id, reason=reason))

        self.steering = Steering(c, number, self.ui, publish, lambda: command <= self.cancelled, refuse)
        # Antigravity reports its version only when the host starts.
        if provider not in ("test", "antigravity"):
            self.write(dict(type="steering", command=command, target=None, supported=True))
        return self.steering

    def read_input(self):
        for line in sys.stdin:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            kind = msg.get("type")
            if kind == "panel":
                self.panel_control(msg["params"], live=True)
            elif kind == "answer":
                self.ui.answers.put(msg)
            elif kind == "interrupt":
                self.cancel(msg.get("upto"))
            elif kind == "steer":
                with self.run_lock:
                    active = self.steering
                    accepted = (self.current is not None and self.current == msg.get("command")
                                and self.current > self.cancelled and active is not None
                                and active.submit(msg["target"], msg["steer_id"], msg["text"]))
                if not accepted:
                    self.write(dict(type="steer_refused", steer_id=msg["steer_id"]))
            elif kind == "command":
                # The server refuses user commands during a turn. Commands that
                # arrive during a short step, such as open, wait in the queue.
                self.commands.put(msg)
        # The server closed the pipe. Stop the active turn, then exit.
        self.commands.put({"type": "command", "name": "shutdown"})
        if self.busy:
            os.kill(os.getpid(), signal.SIGINT)

    def panel_control(self, params, live=False):
        from .brainstorm import LIVE, Panel
        panel = self.app.engine
        try:
            if not isinstance(panel, Panel):
                raise ValueError("Open a brainstorm.")
            if live and (params["action"] not in LIVE or not panel.running):
                raise ValueError("Refresh the current run.")
            receipt = panel.control(**params)
        except (KeyError, ValueError, OSError, RuntimeError, TypeError) as exc:
            self.write(dict(type="panel_result", operation=params["operation"], error=str(exc)))
            return
        self.write(dict(type="panel_result", operation=params["operation"], receipt=receipt))
        if not live and panel.p["phase"] == "running":
            panel.run()

    def handle(self, name, params):
        app = self.app
        if name == "panel":
            return self.panel_control(params)
        if name == "start":
            if app.engine is not None:
                raise ValueError("This worker already has a conversation.")
            settings = params.get("settings") or {}
            if settings.get("mode") == "brainstorm":
                from .brainstorm import check_config
                if "roles" in settings or "max_reviews" in settings or type(settings.get("yolo", False)) is not bool:
                    raise ValueError("Invalid panel settings.")
                for name, row in check_config(settings.get("brainstorm")).items():
                    check_provider(name, row["provider"])
                topic = str(params.get("task") or "").strip()
                if not topic:
                    raise ValueError("Enter a discussion topic.")
                return app.start_panel(topic, settings["brainstorm"], settings.get("yolo", False))
            if "brainstorm" in settings or settings.get("mode") not in (None, "chat", "task"):
                raise ValueError("Invalid conversation mode.")
            given = settings.get("roles") or {}
            if settings.get("mode") and (not isinstance(given, dict) or "reviewer" not in given or
                    (given["reviewer"] is None) != (settings["mode"] == "chat")):
                raise ValueError("The selected mode and reviewer do not agree.")
            for role in ROLES:
                choice = given.get(role)
                if role == "reviewer" and role in given and choice is None:
                    # No reviewer: the conversation is a chat.
                    app.defaults["roles"][role] = None
                elif choice:
                    choice = clean_choice(choice)
                    check_provider(role, choice["provider"])
                    app.defaults["roles"][role] = choice
            if "max_reviews" in settings and app.defaults["roles"]["reviewer"] is not None:
                from .config import positive
                app.defaults["max_reviews"] = positive(settings["max_reviews"])
            if "yolo" in settings:
                yolo = bool(settings["yolo"])
                app.defaults.update(yolo=yolo, permission_mode="bypass" if yolo else "relay")
            task = str(params.get("task") or "").strip()
            if not task:
                raise ValueError("Enter a chat message." if app.defaults["roles"]["reviewer"] is None else "Enter a task.")
            for role, choice in app.defaults["roles"].items():
                if choice is None:
                    continue
                if not choice["provider"]:
                    raise ValueError("Select a provider for each role.")
                check_provider(role, choice["provider"])
            # start_task probes each provider and validates the efforts before
            # it creates the conversation.
            app.start_task(task)
        elif name == "open":
            app.open_conversation(Path(app.state_dir) / str(params["id"]), completed=bool(params.get("completed")))
            self.saved(app.engine.c)
        elif name == "reopen":
            from .config import positive
            text = str(params.get("text") or "").strip()
            if not text:
                raise ValueError("Enter the follow-up instructions.")
            app.continue_conversation(text, positive(params.get("reviews")))
        elif name == "message":
            text = str(params.get("text") or "")
            if not text.strip():
                raise ValueError("Enter a message.")
            if app.current_chat is None:
                raise ValueError("This conversation is not a chat. Run a role to continue it.")
            app.chat_message(text)
        elif name == "add_reviewer":
            from .config import positive
            choice = clean_choice(params.get("choice"))
            if not choice["provider"]:
                raise ValueError("Select a reviewer provider.")
            check_provider("reviewer", choice["provider"])
            app.add_reviewer(choice, positive(params.get("reviews")), str(params.get("text") or ""))
        elif name == "enter_chat":
            app.enter_chat(str(params.get("text") or ""))
        elif name == "reinstate_review":
            from .config import positive
            choice = clean_choice(params.get("choice"))
            if not choice["provider"]:
                raise ValueError("Select a reviewer provider.")
            check_provider("reviewer", choice["provider"])
            app.reinstate_review(choice, positive(params.get("reviews")), str(params.get("text") or ""))
        elif name == "reset_session":
            c = app.current
            if not c:
                raise ValueError("Select a role in an incomplete conversation.")
            role = params.get("role")
            if role is None and c.chat:
                role = "implementer"
            if role not in ROLES:
                raise ValueError("Select the implementer or the reviewer.")
            app.reset_session(role)
        elif name == "run":
            role = params.get("role")
            if role not in ("implementer", "reviewer"):
                raise ValueError("Select the implementer or the reviewer.")
            text = str(params.get("text") or "").strip()
            app.command(f"/{role} {text}" if text else f"/{role}")
        elif name == "yolo":
            app.command("/yolo" if params.get("enabled") else "/yolo off")
        elif name == "max_reviews":
            app.command(f"/max-reviews {int(params['value'])}")
        elif name == "clarify":
            text = str(params.get("text") or "").strip()
            if not text:
                raise ValueError("Enter a note.")
            app.command(f"/clarify {text}")
        elif name == "abort":
            app.command("/abort")
        elif name == "set_role":
            self.set_role(params.get("role"), params.get("choice"))
        else:
            raise ValueError(f"Unknown command: {name}")
        c = app.engine.c if app.engine else self.conversation
        if c is not None:
            self.write({"type": "state", "conversation": summary(c)})

    def set_role(self, role, choice):
        """Change one role as `/roles ROLE` does, with the same checks.

        All checks run before apply_roles stops the session of the old choice.
        """
        from .config import probe, probe_error
        from .models import validate_efforts
        app = self.app
        if role not in ROLES:
            raise ValueError("Select the implementer or the reviewer.")
        choice = clean_choice(choice)
        if not choice["provider"]:
            raise ValueError("Select a provider.")
        check_provider(role, choice["provider"])
        c = app.current
        if not c:
            raise ValueError("You can change a role only in an incomplete conversation.")
        if c.chat and role != "implementer":
            raise ValueError("A chat has no reviewer. Add a reviewer instead.")
        if c.data["turn_phase"] == "finalizing":
            raise ValueError("Finish the pending log acceptance before you change a role. Run the implementer or the reviewer first.")
        error = probe_error(choice["provider"], probe(choice["provider"]))
        if error:
            raise ValueError(error)
        validate_efforts({role: choice}, Path(c.data["workspace"]))
        app.apply_roles({role: choice}, role)

    def cancel(self, upto):
        """Stop the commands with an ID up to `upto`, as Ctrl-C does.

        A command that waits in the queue does not start. A command that runs
        gets SIGINT. The run loop and this method use `run_lock`, so a command
        cannot start between the check and the signal.
        """
        if type(upto) is not int:
            return
        with self.run_lock:
            self.cancelled = max(self.cancelled, upto)
            if self.current is not None and self.current <= self.cancelled:
                os.kill(os.getpid(), signal.SIGINT)

    def _finish(self, command_id):
        # A late SIGINT can arrive here. Repeat until the cleanup is complete.
        while True:
            try:
                with self.run_lock:
                    self.current = None
                    self.steering = None
                if command_id is not None:
                    # The server accepts the next command after this message.
                    # Send `done` before `busy: false` so a client reacting to
                    # `worker {busy: false}` never races with `outstanding`.
                    self.write({"type": "done", "id": command_id})
                self.set_busy(False)
                return
            except KeyboardInterrupt:
                continue

    def run(self):
        threading.Thread(target=self.read_input, daemon=True).start()
        self.write({"type": "ready", "pid": os.getpid()})
        try:
            while True:
                try:
                    msg = self.commands.get()
                except KeyboardInterrupt:
                    continue
                name = msg.get("name")
                if name == "shutdown":
                    break
                command_id = msg.get("id")
                try:
                    with self.run_lock:
                        skip = type(command_id) is int and command_id <= self.cancelled
                        if not skip and type(command_id) is int:
                            self.current = command_id
                    if skip:
                        self.ui.show("Stopped. The command did not start.")
                    else:
                        self.set_busy(True)
                        self.handle(name, msg.get("params") or {})
                except KeyboardInterrupt:
                    try:
                        self.ui.show("Stopped.")
                    except KeyboardInterrupt:
                        pass
                except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
                    self.ui.end_stream()
                    self.emit({"type": "error", "text": safe_text(f"Error: {exc}")})
                finally:
                    self._finish(command_id)
                if name == "open" and self.app.engine is None:
                    break
                if name != "open" and self.conversation is not None and not self.conversation.incomplete:
                    # A completed or aborted conversation accepts no more commands.
                    # A worker that opened a completed conversation waits for `reopen`.
                    break
        finally:
            if self.app.engine is not None:
                c = self.app.engine.c
                if c.incomplete:
                    c.save_on_exit()
                self.app.engine.stop()
            self.write({"type": "exit"})
        return 0


def main(argv=None):
    # Stop sends SIGINT to this process (Worker.cancel). A program that starts
    # `mash serve` in the background can give it an ignored SIGINT, and Python
    # keeps that setting. Then Stop has no effect. Always use the Python handler.
    signal.signal(signal.SIGINT, signal.default_int_handler)
    p = argparse.ArgumentParser(prog="mash worker")
    p.add_argument("--workspace", required=True)
    p.add_argument("--state-dir", required=True)
    p.add_argument("--conversation")
    p.add_argument("--completed", action="store_true", help="Open a completed conversation for `reopen`.")
    p.add_argument("--debug", action="store_true")
    args = p.parse_args(argv)
    workspace = Path(args.workspace).expanduser().resolve()
    initialize_workspace(workspace)
    args.workspace = str(workspace)
    args.state_dir = str(Path(args.state_dir).expanduser().resolve())
    worker = Worker(args)
    if args.conversation:
        worker.commands.put({"type": "command", "name": "open",
                             "params": {"id": args.conversation, "completed": args.completed}})
    run_and_exit(worker.run, worker.output)

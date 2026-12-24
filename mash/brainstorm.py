"""Brainstorm. One owner serializes panel changes. Each member owns a provider host."""

import copy
import hashlib
import io
import json
import os
import queue
import re
import select
import sys
import threading
import uuid
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

from .engine import Engine, record_provider_run, reported_setting
from .hosts import HostResumeError
from .prompts import BRAINSTORM_BLOCKS, TRANSCRIPT_LIMIT, _render
from .protocol import COMPLETED, FS_READ, QUESTION
from .state import atomic_write, now
from .steering import Steering
from .ui import UI

PASS_TOKEN = "<PASS>"
SAME_RUN = {"send", "broadcast", "pause", "stop", "stop_discussion"}
LIVE = SAME_RUN | {"preview", "cancel", "remove"}
CONTROLS = LIVE | {"discuss", "continue", "publish", "yolo", "skip", "retry"}
MAX_ROUNDS = 10000
# Every enabled adapter needs a tested boundary for final text.
ACP_PROVIDERS = {"grok", "opencode", "antigravity"}
FINAL_PROVIDERS = ACP_PROVIDERS | {"test", "codex", "muse", "claude"}


def check_config(cfg):
    if not isinstance(cfg, dict) or not isinstance(cfg.get("members"), list) or len(cfg["members"]) < 2:
        raise ValueError("Select at least two agents.")
    rounds = cfg.get("rounds", 1)
    if (
        type(rounds) is not int
        or not 0 <= rounds <= MAX_ROUNDS
        or type(cfg.get("limit", 10)) is not int
        or not 1 <= cfg.get("limit", 10) <= MAX_ROUNDS
    ):
        raise ValueError("Use a positive round limit. Use zero rounds for Until quiet.")
    if (
        cfg.get("length", "normal") not in ("brief", "normal", "detailed")
        or type(cfg.get("independent", True)) is not bool
    ):
        raise ValueError("Invalid discussion settings.")
    choices = {}
    for i, row in enumerate(cfg["members"], 1):
        if not isinstance(row, dict):
            raise ValueError("Invalid member.")
        if any(
            v is not None and (not isinstance(v, str) or v.startswith("-") or "\0" in v)
            for v in (row.get(k) for k in ("provider", "model", "effort"))
        ) or not row.get("provider"):
            raise ValueError(f"Check the provider settings for Agent{i}.")
        if row["provider"] not in FINAL_PROVIDERS:
            raise ValueError(f"Agent{i}: Brainstorm cannot identify final replies for this provider.")
        choices[f"Agent{i}"] = {k: row.get(k) for k in ("provider", "model", "effort")}
    return choices


def initial(cfg):
    members = {
        name: dict(choice=choice, status="included", session=None, seen=[], referenced=[])
        for name, choice in check_config(cfg).items()
    }
    return dict(
        members=members,
        rounds=cfg.get("rounds", 1),
        limit=cfg.get("limit", 10),
        independent=cfg.get("independent", True),
        length=cfg.get("length", "normal"),
        run=0,
        revision=0,
        seq=0,
        round=0,
        phase="idle",
        reason="Ready",
        preview=None,
        entries=[],
        turns=[],
        passes=[],
        queue=[],
        receipts={},
        opening=False,
    )


def validate(p):
    if (
        not isinstance(p, dict)
        or not isinstance(p.get("members"), dict)
        or p.get("phase") not in ("idle", "paused", "running")
        or not all(isinstance(p.get(k), list) for k in ("entries", "turns", "queue", "passes"))
        or not all(type(p.get(k)) is int and p[k] >= 0 for k in ("run", "seq", "revision", "round"))
        or not isinstance(p.get("receipts"), dict)
        or type(p.get("opening")) is not bool
        or "preview" not in p
    ):
        raise ValueError("Invalid panel state.")
    for i, (name, m) in enumerate(p["members"].items(), 1):
        if (
            name != f"Agent{i}"
            or not isinstance(m, dict)
            # Older panels can have inactive members. Never schedule them on resume.
            or m.get("status") not in ("included", "removed", "suspended")
            or not isinstance(m.get("seen"), list)
            or not all(type(v) is int for v in m["seen"])
            or not isinstance(m.get("referenced", []), list)
            or not all(type(v) is int for v in m.get("referenced", []))
            or "session" not in m
            or (m["session"] is not None and not isinstance(m["session"], str))
            or (m["status"] == "removed" and m["session"])
        ):
            raise ValueError("Invalid member identity.")
    check_config(dict(p, members=[m.get("choice") for m in p["members"].values()]))
    turns = {}
    for t in p["turns"]:
        if (
            not isinstance(t, dict)
            or t.get("name") not in p["members"]
            or type(t.get("id")) is not int
            or t["id"] in turns
            or t.get("state")
            not in ("working", "queued", "waiting", "ready", "pass", "reply", "failed", "stopped", "skipped")
            or not isinstance(t.get("attempt"), str)
            or ("resolved_model" in t and not isinstance(t["resolved_model"], str))
            or ("input_through" in t and (
                type(t["input_through"]) is not int or not t["id"] <= t["input_through"] <= p["seq"]
            ))
            or ("held" in t and (t["state"] != "ready" or not isinstance(t["held"], str)))
            or ("pass_after" in t and (t["state"] != "pass" or type(t["pass_after"]) is not int))
        ):
            raise ValueError("Invalid saved panel turn.")
        turns[t["id"]] = t["name"]
    last = 0
    for e in p["entries"]:
        if (
            not isinstance(e, dict)
            or type(e.get("id")) is not int
            or not last < e["id"] <= p["seq"]
            or e["id"] in turns
            or not isinstance(e.get("text"), str)
            or ("time" in e and not isinstance(e["time"], str))
            or e.get("kind") not in ("message", "membership", "reply", "question", "answer")
            or (e.get("turn") is not None and e["turn"] not in turns)
            or (e.get("name") not in ("User", "Mash") and e.get("name") not in p["members"])
        ):
            raise ValueError("Invalid saved panel entry.")
        last = e["id"]
    for job in p["queue"]:
        if (
            not isinstance(job, dict)
            or p["members"].get(job.get("name"), {}).get("status") != "included"
            or not isinstance(job.get("messages"), list)
            or ("turn" in job and turns.get(job["turn"]) != job["name"])
        ):
            raise ValueError("Invalid saved panel schedule.")


def display_text(entry):
    """Show public questions and answers as text in prompts, the terminal and search."""
    text = entry["text"]
    if entry["kind"] not in ("question", "answer"):
        return text
    try:
        values = json.loads(text)
    except ValueError:
        return text
    if not isinstance(values, list):
        return text

    def render(value):
        if isinstance(value, list):
            return ", ".join(map(render, value))
        if isinstance(value, dict):
            return ", ".join(f"{k}: {render(v)}" for k, v in value.items())
        return str(value)

    items = []
    for index, value in enumerate(values, 1):
        if entry["kind"] == "question" and isinstance(value, dict):
            lines = [str(value[k]) for k in ("header", "text", "description") if value.get(k)]
            if value.get("options"):
                label = "Choices (select multiple)" if value.get("multi") else "Choices"
                lines.append(f"{label} — {render(value['options'])}")
            item = "\n".join(lines)
        else:
            item = render(value)
        items.append(f"{index}. {item}" if len(values) > 1 else item)
    return "\n".join(items)


def transcript_entry(entry):
    """Keep mash labels separate from quoted discussion text."""
    speaker = entry["name"]
    if entry["kind"] == "message" and entry.get("targets"):
        speaker += " to " + ", ".join(entry["targets"])
    elif entry["kind"] == "question":
        speaker += " asked User"
    elif entry["kind"] == "answer" and entry.get("question"):
        speaker += f" answered [{entry['question']}]"
    lines = display_text(entry).splitlines() or [""]
    body = "\n".join("> " + line if line else ">" for line in lines)
    return f"[{entry['id']}] {speaker}\n{body}"


def mention_target(text, members, workspace):
    match = re.match(r"^@(Agent[1-9][0-9]*)(?=\s|$)", text)
    if match and match[1] in members and not os.path.lexists(Path(workspace) / match[1]):
        return match[1]
    return None


def panel_status(p):
    live = [t for t in p["turns"] if t["state"] in ("working", "waiting")]
    return dict(
        run=p["run"],
        revision=p["revision"],
        phase=p["phase"],
        reason=p["reason"],
        waiting=next((t["name"] for t in live if t["state"] == "waiting"), None),
        working=[t["name"] for t in live if t["state"] == "working"],
    )


@lru_cache(maxsize=128)
def _legacy_claude_model(path, session, size):
    """Older panels only recorded Claude's model in the session init message."""
    try:
        with path.open("rb") as wire:
            # Bound the cost of opening old discussions with large tool outputs.
            wire.seek(max(0, size - 2 * 1024 * 1024))
            lines = wire.read(2 * 1024 * 1024).splitlines()
    except OSError:
        return None
    for line in reversed(lines):
        if b"init" not in line:
            continue
        try:
            event = json.loads(line)
            if not isinstance(event, dict) or event.get("channel") != "stdout":
                continue
            msg = json.loads(event.get("line"))
        except (ValueError, TypeError, RecursionError):
            continue
        if (isinstance(msg, dict) and msg.get("type") == "system" and msg.get("subtype") == "init"
                and msg.get("session_id") == session and isinstance(msg.get("model"), str)):
            return msg["model"].strip() or None
    return None


def snapshot(p, workspace=None, directory=None):
    out = {k: v for k, v in p.items() if k not in ("members", "receipts", "queue", "turns", "passes", "ended")}
    out["members"] = {
        n: {k: m[k] for k in ("status", "choice")} for n, m in p["members"].items()
    }
    out["turns"] = []
    for t in p["turns"]:
        turn = {k: v for k, v in t.items() if k not in ("held", "input_through")}
        if t["state"] == "ready":
            # Only the user sees this result until publish() updates the shared history.
            turn["opening_reply"] = t.get("held")  # None means a pass.
        out["turns"].append(turn)
    # A running turn takes the public history up to its start. Broadcasts
    # after that point still wait for steering or the next turn. Delivery
    # stays pending in storage until the provider confirms it.
    through = max(
        (t.get("input_through", t["id"] - 1) for t in p["turns"] if t["state"] in ("working", "waiting", "queued")),
        default=0,
    )
    if through:
        if p["opening"]:
            through = 1
        out["entries"] = [
            dict(e, in_turn=True)
            if e["id"] <= through and e.get("delivery") in ("pending", "not_sent", "unknown")
            else e
            for e in p["entries"]
        ]
    for turn in out["turns"]:
        if turn.get("resolved_model"):
            out["members"][turn["name"]]["resolved_model"] = turn["resolved_model"]
    for name, member in out["members"].items():
        choice = member["choice"]
        sid = p["members"][name]["session"]
        if (directory and sid and choice["provider"] == "claude" and not choice["model"]
                and "resolved_model" not in member):
            path = directory / f"{name}-wire.ndjson"
            try:
                if path.is_symlink() or not path.is_file():
                    continue
                model = _legacy_claude_model(path, sid, path.stat().st_size)
            except OSError:
                continue
            if model:
                member["resolved_model"] = model
    if workspace:
        out["file_names"] = [n for n in p["members"] if os.path.lexists(Path(workspace) / n)]
    out["remaining"] = len(p["queue"])
    out["next"] = next((x["name"] for x in p["queue"] if not x.get("turn")), None)
    return out


class Delivery(Steering):
    """Use provider steering with the existing panel entry as the durable input."""

    chat = False

    def __init__(self, member):
        self.member = member
        self.delivered = []
        super().__init__(
            self, member.turn["id"], self, lambda target: None, member.cancelled.is_set, lambda *args: None
        )

    def accept(self):
        with self.lock:
            self.pending.extend(self.inbox)
            self.inbox.clear()

    def event(self, kind, **fields):
        self.member.c.event("brainstorm_steer", member=self.member.name, **fields)

    def finish_steers(self, number, ids, status, reason):
        if status == "applied":
            self.delivered.extend(ids)
        with self.member.panel.lock:
            for entry in self.member.panel.p["entries"]:
                if entry["id"] in ids:
                    entry["delivery"] = status
            self.member.panel.save()

    def chat_steer_status(self, *args):
        pass


class Capture(UI):
    """Collect complete prose blocks after the last tool or question."""

    final = None
    activity = None

    def start_capture(self):
        self.final = self.activity = self.message_id = None
        self.before_pass = ""
        self.unframed = False
        super().start_capture()

    def provider_event(self, role, provider, channel, line):
        if provider in FINAL_PROVIDERS and channel in ("stdout", "event"):
            try:
                event = json.loads(line)
            except (TypeError, ValueError):
                event = None
            if isinstance(event, dict) and isinstance(event.get("params"), dict):
                self.message_boundary(provider, event.get("method"), event["params"])
        super().provider_event(role, provider, channel, line)

    def message_boundary(self, provider, method, params):
        item = params.get("item")
        if method == "item/completed" and isinstance(item, dict):
            if (
                provider == "codex"
                and item.get("type") == "agentMessage"
                and item.get("phase") == "final_answer"
            ):
                self.final = item.get("text")
            if provider == "muse" and item.get("kind") == "agentMessage":
                self.final = item.get("text")
        if provider == "muse" and method == "item/delta" and params.get("field", "text") == "text":
            self.final = None
            key = params.get("itemId")
        elif provider in ACP_PROVIDERS and method == "session/update":
            update = params.get("update")
            if not isinstance(update, dict) or update.get("sessionUpdate") != "agent_message_chunk":
                return
            key = update.get("messageId")
            self.unframed = key is None
        else:
            return
        if key is not None and key != self.message_id:
            self.end_stream()
            self.message_id = key

    def stop_capture(self):
        # A transport chunk can be a single word. Test only a complete block,
        # after all its deltas have arrived. Keep ordinary paragraphs intact.
        with self.lock:
            last = next((s.strip() for s in reversed(self._capture or []) if s.strip()), "")
            text = super().stop_capture()
            separate_pass = last == PASS_TOKEN or (
                self.unframed and re.search(rf"\n\s*\n[ \t]*{re.escape(PASS_TOKEN)}\Z", last) is not None
            )
            # The provider can also supply a final pass in its terminal event.
            # Keep earlier prose for the private result in either case.
            self.before_pass = text.rstrip().removesuffix(PASS_TOKEN).strip() if separate_pass else text
            if isinstance(self.final, str):
                return self.final
            return PASS_TOKEN if separate_pass else text

    def boundary(self):
        self.final = None
        with self.lock:
            if self._capture is not None:
                self._capture.clear()
                self._capture_open = False

    def tool_line(self, role, text, *, break_capture=True, tool_id=None):
        if break_capture:
            self.boundary()
            self.activity = str(text)[:180]


class Member(Engine):
    """Use normal host startup, resume checks, permissions and native forms."""

    def __init__(self, panel, name):
        self.panel, self.name = panel, name
        m = panel.p["members"][name]
        c = copy.copy(panel.c)
        # Keep intermediate host updates private until the result is committed.
        c.data = dict(
            c.data,
            current_role=name,
            roles={name: m["choice"]},
            provider_sessions={name: m["session"]},
            session_prompt_sent={name: bool(m["session"])},
            prompted_sessions={},
            grok_permission_sessions={name: m["session"]},
            grok_persistent_grants=[],
            resume_error={},
            replacement_pending=[],
        )
        c.save = lambda: None
        self.capture = Capture(output=io.StringIO())
        self.delivery = None
        super().__init__(c, self.capture, panel.factory)
        self.efforts_validated = True

    def _record_answers(self, role, questions, answers):
        self.answers = answers

    def set_yolo(self, enabled):
        with self.panel.lock:
            self.panel.set_yolo(enabled)
            self.panel.save()

    def policy(self, req):
        panel, turn = self.panel, self.turn
        self.capture.boundary()
        if req.kind == FS_READ or (
            req.kind != QUESTION and (self.c.data["yolo"] or req.ids.get("approved_write"))
        ):
            self.check()
            return super().policy(req)
        with panel.lock:
            self.check()
            self.note_model()
            turn["state"] = "queued"
            panel.save()
        with panel.request_slot(self):
            with panel.lock:
                self.check()
                turn["state"] = "waiting"
                question = None
                if req.kind == QUESTION:
                    fields = ("text", "header", "options", "multi", "description", "required")
                    public = [{k: q[k] for k in fields if k in q} for q in req.questions]
                    question = panel.entry(
                        self.name, json.dumps(public, ensure_ascii=False), "question", turn["id"]
                    )
                panel.save()
            # Provider reader threads must always write to the private capture.
            relay = copy.copy(self)
            relay.answers = None
            relay.ui = (
                panel.ui
                if panel.remote
                else UI(reader=lambda prompt: panel.read_answer(self, prompt), output=panel.ui.output)
            )
            relay.ui.panel_attempt = turn["attempt"]
            relay.ui.panel_member = self.name
            decision = None
            try:
                relay.ui.show(f"{self.name} needs input.")
                decision = Engine.policy(relay, req)
                return decision
            finally:
                relay.ui.panel_attempt = None
                self.capture.boundary()
                with panel.lock:
                    if question and not question.get("closed"):
                        question["closed"] = True
                        answer = relay.answers
                        if answer is None:
                            answer = "Declined" if decision and decision.action == "deny" else "Cancelled"
                        panel.entry(
                            "User",
                            json.dumps(answer, ensure_ascii=False) if relay.answers is not None else answer,
                            "answer",
                            turn["id"],
                            question=question["id"],
                        )
                    if not self.cancelled.is_set():
                        turn["state"] = "working"
                    panel.save()

    def check(self):
        if self.cancelled.is_set():
            raise InterruptedError("Turn stopped.")

    def note_model(self):
        """Record the reported default for this turn without changing the provider choice."""
        if self.c.data["roles"][self.name]["model"]:
            return False
        model = reported_setting(self.hosts.get(self.name), "model")
        if not model or model == self.turn.get("resolved_model"):
            return False
        self.turn["resolved_model"] = model
        return True

    def tick(self, *_):
        self.check()
        with self.panel.lock:
            if self.note_model():
                self.panel.save()

    def respond(self):
        name, panel = self.name, self.panel
        for retry in range(2):
            self.check()
            host, fresh, _ = self.host(name)
            with panel.lock:
                self.check()
                prompt, ids, referenced = panel.prompt(self.turn, fresh)
                panel.c.event("brainstorm_prompt", member=name, attempt=self.turn["attempt"], text=prompt)
                if panel.ui.debug:
                    panel.ui.debug_text(prompt)
                self.delivery = Delivery(self)
                if host.provider in ("test", "codex", "claude", "antigravity"):
                    host.steering = self.delivery
            self.capture.output.seek(0)
            self.capture.output.truncate()
            self.capture.start_capture()
            if host.provider == "test":
                host.set_turn("chat")
            self.check()
            result = None
            try:
                result = host.run_turn(prompt, self.policy, on_tick=self.tick)
            except (InterruptedError, KeyboardInterrupt):
                # Cancel from the turn thread. No second reader can consume
                # messages that confirm the cancellation.
                if self._cancel_host(name) and host.session_id and getattr(host, "turn_accepted", False):
                    self.confirmed = (host.session_id, ids + self.delivery.delivered, referenced)
                    self.c.data["session_prompt_sent"][name] = True
                raise
            finally:
                if getattr(host, "steering", None) is self.delivery:
                    host.steering = None
                self.delivery.finish(result.status if result else "failed")
                captured = self.capture.stop_capture()
                with panel.lock:
                    record_provider_run(panel.c, host, self.c.data["roles"][name], "brainstorm",
                                        name, self.turn["id"], self.turn["attempt"], result)
                if result is None or result.status != COMPLETED or self.cancelled.is_set():
                    panel.c.event(
                        "brainstorm_partial", member=name, attempt=self.turn["attempt"], text=captured
                    )
            self.check()
            if result.status == "session_unavailable" and not retry:
                self.stop()
                with panel.lock:
                    self.turn.pop("resolved_model", None)
                self.c.data["provider_sessions"][name] = None
                self.c.data["session_prompt_sent"][name] = False
                continue
            if result.status == "session_mismatch" or getattr(host, "session_mismatch", False):
                raise HostResumeError("Session mismatch. Retry or skip this turn.")
            if result.status != COMPLETED:
                # A rejected request did not consume this prompt. Keep only
                # the old binding and delivery record, never the failed host.
                if result.status == "failed" and getattr(host, "turn_accepted", None) is False and not captured:
                    self.rejected = True
                raise RuntimeError(" ".join(map(str, result.errors)) or result.status)
            if host.session_id and not self._sync_host_session(name, host):
                raise HostResumeError("Session mismatch.")
            self.c.data["session_prompt_sent"][name] = True
            host.needs_role_prompt = False
            # Codex can report the final message as one complete item.
            final = (
                next(
                    (
                        item.get("text")
                        for item in reversed(((result.terminal or {}).get("turn") or {}).get("items") or [])
                        if item.get("type") == "agentMessage" and item.get("phase") == "final_answer"
                    ),
                    None,
                )
                if isinstance(result.terminal, dict)
                else None
            )
            if host.provider == "claude" and isinstance(result.terminal, dict):
                final = result.terminal.get("result")
            text = (final if isinstance(final, str) else captured).strip()
            if not text:
                raise RuntimeError("The agent sent no final answer.")
            return text, ids + self.delivery.delivered, host.session_id, referenced


def recover(p, *, preview=False):
    """Close orphan attempts on a private snapshot or under the owner's lock."""
    pending = [t for t in p["turns"] if t["state"] in ("queued", "waiting", "working")]
    questions = [e for e in p["entries"] if e["kind"] == "question" and not e.get("closed")]
    if not (pending or questions or p["phase"] == "running" or p["preview"]):
        return False
    p.update(phase="paused" if p["queue"] else "idle", reason="Interrupted", preview=None)
    for t in pending:
        t.update(state="stopped", error="Interrupted. Check prior actions before retrying.")
        t.pop("activity", None)
        p["members"][t["name"]].update(session=None, seen=[], referenced=[])
    for q in questions:
        q["closed"] = True
        p["passes"] = []
        p["seq"] += 1
        answer = dict(
            id=p["seq"], name="User", text="Interrupted", kind="answer", turn=q["turn"], question=q["id"]
        )
        # Only the owner can assign a time. Read-only previews must stay stable.
        if not preview:
            answer["time"] = now()
        p["entries"].append(answer)
    return True


class Panel:
    def __init__(self, c, ui, factory=None):
        self.c, self.ui, self.factory = c, ui, factory
        self.p = p = c.data["brainstorm"]
        self.lock = threading.RLock()
        self.requests = threading.Lock()
        self.forms = queue.Queue()
        self.wake = threading.Event()
        self.sessions = {}
        self.active = {}
        self.running = False
        self.remote = hasattr(ui, "answers")
        c.observer = ui.conversation_saved if self.remote else None
        if recover(p):
            self.save()
        elif c.observer:
            c.observer(c)

    @contextmanager
    def request_slot(self, member):
        while not self.requests.acquire(timeout=0.1):
            member.check()
        try:
            yield
        finally:
            self.requests.release()

    def save(self):
        p = self.p
        if p["preview"]:
            preview = p["preview"]
            jobs = [x for x in p["queue"] if x["name"] == preview["member"]]
            preview.update(
                lost=len(jobs),
                messages=sorted({i for x in jobs for i in x["messages"]}),
                held=any(t["name"] == preview["member"] and "held" in t for t in p["turns"]),
            )
        self.p["revision"] += 1
        self.c.save()
        self.wake.set()

    def included(self):
        return [n for n, m in self.p["members"].items() if m["status"] == "included"]

    def sequence(self):
        self.p["seq"] += 1
        return self.p["seq"]

    def entry(self, name, text, kind, turn=None, *, finished_at=None, **extra):
        e = dict(id=self.sequence(), time=finished_at or now(), name=name, text=text, kind=kind, turn=turn, **extra)
        self.p["entries"].append(e)
        if kind != "question":
            self.p["passes"] = []
        # The native form presents the question once during a live turn.
        if not self.c.observer and kind != "question" and not (kind == "reply" and self.p["opening"]):
            self.ui.show(f"{name} — {display_text(e)}")
        return e

    def set_yolo(self, enabled):
        self.c.data.update(yolo=enabled, permission_mode="bypass" if enabled else "relay")
        for session in self.sessions.values():
            session.c.data.update(yolo=enabled, permission_mode=self.c.data["permission_mode"])
        if not enabled:
            for name, m in self.p["members"].items():
                if m["choice"]["provider"] == "grok":
                    self._discard_session(name)

    def _discard_session(self, name):
        self.p["members"][name].update(session=None, seen=[], referenced=[])
        session = self.sessions.pop(name, None)
        if session:
            session.stop()

    def prompt(self, t, fresh):
        p, name = self.p, t["name"]
        m = p["members"][name]
        seen = set() if fresh else set(m["seen"])
        # The session received a path. We cannot confirm that it read the file.
        referenced = set() if fresh else set(m.get("referenced", []))
        unseen = [
            e for e in p["entries"]
            if e["id"] not in seen and e["id"] not in referenced
            and (not p["opening"] or e["id"] == 1 or e["turn"] == t["id"])
        ]
        rendered = [transcript_entry(e) for e in unseen]
        history = "\n\n".join(rendered)
        t.pop("notice", None)
        start = 0
        if len(history) > TRANSCRIPT_LIMIT:
            # The file has the same public view as this attempt. It cannot include
            # private results or other opening members' exchanges.
            path = self.c.directory / ("public-" + t["attempt"] + ".txt")
            atomic_write(path, history.encode())
            size = len(history)
            while size > TRANSCRIPT_LIMIT:
                size -= len(rendered[start]) + 2
                start += 1
            notice = f"{name}: Read entries {unseen[0]['id']} through {unseen[start - 1]['id']} by ID in {path}."
            self.ui.show(notice)
            t["notice"] = notice
            referenced.update(e["id"] for e in unseen[:start])
            history = "\n\n".join(rendered[start:]) or "All new entries are in the file above."
        ids = list(seen) + [e["id"] for e in unseen[start:]]

        blocks = []
        if fresh:
            blocks.append("role")
            blocks.append("rules")
        blocks.append("turn")
        if p["opening"]:
            blocks.append("opening")
        elif p["independent"]:
            # Each member has one opening turn, even if skipped. A direct call
            # can be the next turn without advancing the round number.
            prior = sum(1 for turn in p["turns"] if turn["name"] == name and turn["id"] < t["id"])
            if prior == 1:
                blocks.append("after-opening")
        if t.get("retry"):
            blocks.append("retry")
        if t.get("notice"):
            blocks.append("archive")
        blocks.append("history")
        targets = t.get("targets") or []
        if targets:
            blocks.append("direct")
        blocks.append("files")
        if t.get("summary"):
            blocks.append("summary")
        if m["choice"]["provider"] in ACP_PROVIDERS:
            blocks.append("separate-progress")
        blocks.append("finish")
        values = {
            "name": name,
            "workspace": self.c.data["workspace"],
            "round": str(t["round"]),
            "members": ", ".join(self.included()),
            "notice": t.get("notice", ""),
            "history": history or "No new entries.",
            "targets": ", ".join(targets),
            "message-ids": ", ".join(map(str, t["messages"])),
            "length": {
                "brief": "50–100 words",
                "normal": "100–250 words",
                "detailed": "as much detail as needed",
            }[p["length"]],
            "pass-token": PASS_TOKEN,
        }
        return _render([BRAINSTORM_BLOCKS[key] for key in blocks], values), ids, referenced

    def message(self, text, targets=(), summary=False, rounds=None):
        p = self.p
        names = self.included()
        if not names or not isinstance(text, str) or (not text.strip() and rounds is None):
            raise ValueError("Enter a message and select active members.")
        if not isinstance(targets, (list, tuple)) or any(n not in names for n in targets):
            raise ValueError("Select included members.")
        idle = p["phase"] == "idle"
        count = p["rounds"] if rounds is None else rounds
        if type(count) is not int or count < 0 or count > MAX_ROUNDS:
            raise ValueError("Invalid round count.")
        if type(summary) is not bool or (summary and len(targets) != 1) or len(set(targets)) != len(targets):
            raise ValueError("Check the selected recipients.")
        if idle:
            p.update(
                run=p["run"] + 1,
                phase="running",
                reason="",
                passes=[],
                opening=p["independent"] and not p["turns"] and not targets,
            )
        q = p["queue"]
        ids = [self.entry("User", text, "message")["id"]] if text else []
        if targets:
            pos = next((i for i, x in enumerate(q) if not x.get("turn") and not x.get("targets")), len(q))
            q[pos:pos] = [
                dict(name=n, targets=list(targets), messages=ids, summary=summary)
                for n in names
                if n in targets
            ]
        elif idle:
            for r in range(count or p["limit"]):
                q.extend(
                    dict(name=n, first=i == 0, messages=ids if not r else [], auto=bool(r or not ids))
                    for i, n in enumerate(names)
                )
        else:
            pending = [x for x in q if x.get("pending")]
            if pending:
                for x in pending:
                    x["messages"].extend(ids)
            else:
                pos = next(
                    (i for i, x in enumerate(q) if x.get("first") and not x.get("turn") and x.get("auto")),
                    len(q),
                )
                q[pos:pos] = [
                    dict(name=n, first=i == 0, messages=list(ids), pending=True) for i, n in enumerate(names)
                ]

        if ids:
            entry = p["entries"][-1]
            entry.update(targets=list(targets), delivery="pending")
            return entry

    def control(self, action, **args):
        with self.lock:
            p = self.p
            op = args.pop("operation", None)
            digest = hashlib.sha256(json.dumps([action, args], sort_keys=True).encode()).hexdigest()
            if op in p["receipts"]:
                receipt = p["receipts"][op]
                if receipt["digest"] != digest:
                    raise ValueError("Operation ID already used.")
                return receipt
            if p["preview"] and action not in LIVE:
                raise ValueError("Finish the removal first.")
            if self.running and action not in LIVE:
                raise ValueError("Pause and wait for active turns to finish.")
            name = args.get("member")
            member = p["members"].get(name)
            if args.get("run", p["run"]) != p["run"]:
                raise ValueError("The run changed. Refresh the conversation.")
            if args.get("revision", p["revision"]) > p["revision"]:
                raise ValueError("Invalid revision.")
            if action not in SAME_RUN and args.get("revision", p["revision"]) != p["revision"]:
                raise ValueError("Panel changed. Refresh the conversation.")
            entry = None
            if action == "send":
                if p["phase"] == "idle" and (
                    self.running or args.get("revision", p["revision"]) < p.get("ended", 0)
                ):
                    raise ValueError("The discussion ended.")
                targets = args.get("targets", [])
                if not targets and not args.get("everyone") and isinstance(args.get("text"), str):
                    target = mention_target(args["text"], p["members"], self.c.data["workspace"])
                    if "mention" in args and args["mention"] != target:
                        raise ValueError("The file or recipient changed. Refresh and check the message.")
                    if target:
                        targets = [target]
                entry = self.message(args["text"], targets, args.get("summary", False))
            elif action == "broadcast":
                if p["phase"] != "running":
                    raise ValueError("The discussion ended.")
                text = args.get("text")
                if not isinstance(text, str) or not text.strip():
                    raise ValueError("Enter a message for the panel.")
                entry = self.entry("User", text, "message", targets=[], delivery="pending")
            elif action == "discuss":
                if p["phase"] != "idle":
                    raise ValueError("Wait for the discussion to end.")
                text = args.get("text", "")
                rounds = args.get("rounds", p["rounds"])
                if not isinstance(text, str) or rounds is None:
                    raise ValueError("Invalid discussion request.")
                entry = self.message(text if text.strip() else "", rounds=rounds)
            elif action == "stop_discussion":
                self.stop_discussion()
            elif action == "pause":
                if p["phase"] != "running":
                    raise ValueError("No active run.")
                p.update(phase="paused", reason="Paused")
            elif action == "continue" and p["phase"] == "paused" and not p["preview"]:
                if self.failed():
                    raise ValueError("Retry or skip the interrupted turn first.")
                p.update(phase="running", reason="")
            elif action == "publish" and p["opening"] and not self.active:
                for job in p["queue"][:]:
                    if job.get("turn"):
                        self.skip(job)
                self.publish()
            elif action == "yolo" and type(args.get("enabled")) is bool:
                self.set_yolo(args["enabled"])
            elif not member or member["status"] == "removed":
                raise ValueError("Select a current member.")
            elif action == "stop":
                self.cancel(name, args["attempt"])
            elif action == "preview":
                if p["preview"]:
                    raise ValueError("Finish the current removal first.")
                p["preview"] = dict(
                    member=name, id=uuid.uuid4().hex, lost=sum(x["name"] == name for x in p["queue"])
                )
            elif action in ("remove", "cancel"):
                preview = p["preview"]
                if not preview or preview["member"] != name or preview["id"] != args["preview"]:
                    raise ValueError("Check the removal again.")
                if action == "remove":
                    if name in self.active:
                        raise ValueError("Wait or stop the turn first.")
                    self.remove_member(name)
                p["preview"] = None
            elif action in ("skip", "retry"):
                job = next((x for x in self.failed() if x["name"] == name), None)
                if not job:
                    raise ValueError("No failed turn for this member.")
                if action == "skip":
                    self.skip(job)
                    self.publish()
                else:
                    job["retry"] = True
                    p.update(phase="running", reason="")
            else:
                raise ValueError("Invalid panel action.")
            receipt = dict(digest=digest, revision=p["revision"] + 1, run=p["run"])
            if entry:
                receipt["message"] = entry["id"]
            if op:
                p["receipts"][op] = receipt
            self.save()
            if action == "remove":
                self._discard_session(name)
            if entry and not p["opening"]:
                for n, session in self.active.items():
                    delivery = session.delivery
                    if delivery and (not entry["targets"] or n in entry["targets"]):
                        delivery.submit(delivery.target, entry["id"], transcript_entry(entry))
            return receipt

    def failed(self):
        return [
            x for x in self.p["queue"] if x.get("turn") and x["name"] not in self.active and not x.get("retry")
        ]

    def update_pause_reason(self):
        if self.p["phase"] == "paused":
            failed = self.failed()
            self.p["reason"] = failed[0]["name"] + " needs attention" if failed else "Paused"

    def skip(self, job):
        p = self.p
        p["queue"].remove(job)
        t = next(t for t in p["turns"] if t["id"] == job["turn"])
        t["state"] = "skipped"
        t.pop("error", None)
        if job["name"] in p["passes"]:
            p["passes"].remove(job["name"])
        self.update_pause_reason()

    def remove_member(self, name):
        p = self.p
        p["members"][name].update(status="removed", session=None, seen=[], referenced=[])
        lost = set()
        for i, job in enumerate(p["queue"]):
            if job["name"] != name:
                continue
            lost.update(job["messages"])
            if job.get("turn"):
                t = next(t for t in p["turns"] if t["id"] == job["turn"])
                t["state"] = "skipped"
                t.pop("error", None)
            if job.get("first") and not job.get("turn") and i + 1 < len(p["queue"]):
                p["queue"][i + 1]["first"] = True
        for e in p["entries"]:
            if e["id"] in lost:
                e.setdefault("cancelled", []).append(name)
        p["queue"] = [x for x in p["queue"] if x["name"] != name]
        self.update_pause_reason()
        p["passes"] = []
        self.entry("Mash", name + " left.", "membership")
        self.publish()

    def stop_discussion(self):
        p = self.p
        if p["phase"] == "idle":
            raise ValueError("The discussion ended.")
        for name, session in self.active.items():
            self.cancel(name, session.turn["attempt"])
            # Only restore this binding if the host confirms cancellation.
            p["members"][name].update(session=None, seen=[], referenced=[])
        for job in p["queue"][:]:
            if job.get("turn"):
                self.skip(job)
        p["queue"].clear()
        p.update(preview=None, passes=[])
        self.publish(stopping=True)

    def cancel(self, name, attempt):
        session = self.active.get(name)
        if not session or session.turn["attempt"] != attempt:
            raise ValueError("That attempt ended.")
        if session.cancelled.is_set():
            return
        self.p.update(phase="paused", reason="Stopped")
        session.cancelled.set()
        if session.turn["state"] == "waiting" and hasattr(self.ui, "answers"):
            self.ui.answers.put({"cancel_panel": True, "attempt": attempt})
        host = session.hosts.get(name)
        if host:
            finished = session.finished

            def interrupt():
                # Give the next provider tick and the normal confirmation
                # deadline time to finish. Force cleanup only on a stall.
                if not finished.wait(2 + self.c.data["ctrl_c_cleanup_seconds"]):
                    host.stop()

            threading.Thread(target=interrupt, daemon=True).start()

    def publish_pass(self, turn):
        # Keep the display position out of the discussion sent to agents.
        turn.update(state="pass", pass_after=self.p["entries"][-1]["id"])

    def publish(self, stopping=False):
        p = self.p
        if self.active and not stopping:
            return
        if p["opening"] and not any(x.get("turn") for x in p["queue"]):
            for t in p["turns"]:
                if "held" in t:
                    e = self.entry(t["name"], t.pop("held"), "reply", t["id"], finished_at=t.pop("finished_at", None))
                    m = p["members"][t["name"]]
                    if m["session"]:
                        m["seen"].append(e["id"])
                    t["state"] = "reply"
                elif t["state"] == "ready":
                    self.publish_pass(t)
            p["opening"] = False
        if not p["queue"]:
            p.update(phase="idle", reason="Discussion stopped" if stopping else "Run ended", ended=p["revision"] + 1)

    def work(self, session, job):
        t = session.turn
        name = t["name"]
        try:
            text, ids, sid, referenced = session.respond()
            session.check()
            error = None
        except (Exception, KeyboardInterrupt) as exc:
            error = str(exc) or "Turn interrupted."
            preserve = isinstance(exc, HostResumeError) or session.rejected
        finally:
            session.finished.set()
        with self.lock:
            p = self.p
            session.note_model()
            self.active.pop(name, None)
            t.pop("activity", None)
            m = p["members"][name]
            if error or session.cancelled.is_set():
                stopped = session.cancelled.is_set()
                # A panel stop has already closed the turn. Only finish session cleanup.
                if t["state"] != "skipped":
                    t.update(state="stopped" if stopped else "failed", error=error or "Stopped")
                    p.update(phase="paused", reason=name + " needs attention")
                    self.c.event("brainstorm_failure", member=name, attempt=t["attempt"], error=t["error"])
                    if not self.remote:
                        self.ui.show(
                            f"{name}: {t['error']} Use /retry, /skip or /remove followed by {name}."
                        )
                if session.confirmed:
                    sid, delivered, referenced = session.confirmed
                    m.update(session=sid, seen=sorted(set(delivered)), referenced=sorted(referenced))
                elif error and preserve and not stopped:
                    self.sessions.pop(name).stop()
                else:
                    self._discard_session(name)
            else:
                p["queue"].remove(job)
                private = {}
                if text == PASS_TOKEN and session.capture.before_pass:
                    private["before_pass"] = session.capture.before_pass
                self.c.event("brainstorm_result", member=name, attempt=t["attempt"], text=text, **private)
                confirmed = set(ids)
                if text == PASS_TOKEN:
                    if p["opening"]:
                        t["state"] = "ready"
                    else:
                        self.publish_pass(t)
                    if name not in p["passes"] and all(
                        e["id"] in confirmed or e["id"] in referenced or e["turn"] == t["id"]
                        for e in p["entries"]
                    ):
                        p["passes"].append(name)
                elif p["opening"]:
                    t.update(state="ready", held=text, finished_at=now())
                else:
                    self.entry(name, text, "reply", t["id"])
                    t["state"] = "reply"
                if t["state"] == "ready" and not self.c.observer:
                    self.ui.show(f"{name} — {t.get('held', 'PASS')}")
                own = [e["id"] for e in p["entries"] if e["turn"] == t["id"]]
                m.update(session=sid, seen=sorted(set(ids + own)), referenced=sorted(referenced) if sid else [])
                for e in p["entries"]:
                    if e["id"] in confirmed and e.get("delivery") in ("pending", "not_sent", "unknown"):
                        e["delivery"] = "delivered"
                self.publish()
                if (
                    self.included()
                    and set(p["passes"]) == set(self.included())
                    and all(x.get("auto") for x in p["queue"])
                ):
                    p["queue"].clear()
                    p.update(phase="idle", reason="Everyone passed", ended=p["revision"] + 1)
                elif p["phase"] == "idle":
                    p["reason"] = "Request served" if job.get("targets") else "Round limit reached"
            self.save()

    def prepare(self, job):
        p = self.p
        name = job["name"]
        if job.get("turn"):
            t = next(t for t in p["turns"] if t["id"] == job["turn"])
            job.pop("retry", None)
            t.pop("error", None)
            t["retry"] = True
            # A retry reuses its old turn ID with the current history.
            t["input_through"] = p["seq"]
        else:
            if job.get("first") or not p["round"]:
                p["round"] += 1
            if job.get("pending"):
                for x in p["queue"]:
                    x.pop("pending", None)
            job["turn"] = self.sequence()
            t = dict(
                id=job["turn"],
                name=name,
                round=p["round"],
                targets=job.get("targets"),
                messages=job["messages"],
                summary=job.get("summary", False),
            )
            p["turns"].append(t)
        t.pop("resolved_model", None)
        t.update(state="working", attempt=uuid.uuid4().hex)
        if name not in self.sessions:
            self.sessions[name] = Member(self, name)
        session = self.sessions[name]
        session.turn = t
        session.delivery = None
        session.last_activity = session.capture.activity = None
        session.cancelled = threading.Event()
        session.finished = threading.Event()
        session.confirmed = None
        session.rejected = False
        self.active[name] = session
        if not self.c.observer:
            self.ui.show(f"Round {t['round']} · {name} working")
        return threading.Thread(target=self.work, args=(session, job), daemon=True)

    def run(self, text=None):
        with self.lock:
            if text:
                self.message(text)
                self.save()
            self.running = True
        try:
            while True:
                with self.lock:
                    p = self.p
                    self.wake.clear()
                    for session in self.active.values():
                        activity = session.capture.activity
                        if activity and session.last_activity != activity:
                            session.last_activity = activity
                            if self.remote:
                                self.ui.panel_activity(session.turn["attempt"], activity)
                            else:
                                self.ui.show(f"{session.name} · {activity}")
                    if not self.active:
                        if p["phase"] != "running" or not p["queue"]:
                            return
                        if not p["preview"]:
                            if p["opening"] and not p["turns"]:
                                threads = [self.prepare(job) for job in p["queue"][: len(self.included())]]
                            else:
                                job = next((x for x in p["queue"] if x.get("retry")), p["queue"][0])
                                if job.get("turn") and not job.get("retry"):
                                    p.update(phase="paused", reason=job["name"] + " needs attention")
                                    self.save()
                                    return
                                threads = [self.prepare(job)]
                            # Commit all opening attempts together before any provider starts.
                            self.save()
                            for thread in threads:
                                thread.start()
                if not self.wake.wait(0.1) and not self.remote:
                    self.poll_terminal()
        except (KeyboardInterrupt, EOFError):
            self.stop()
        finally:
            self.running = False
            if not self.remote:
                self.ui.show(self.p["reason"] or self.p["phase"])

    def read_answer(self, member, prompt):
        # Only the terminal owner reads stdin. Ctrl-C can cancel a waiting form.
        answers = queue.Queue()
        self.forms.put((member, prompt, answers))
        self.wake.set()
        while True:
            member.check()
            try:
                return answers.get(timeout=0.1)
            except queue.Empty:
                pass

    def poll_terminal(self):
        try:
            member, prompt, answers = self.forms.get_nowait()
        except queue.Empty:
            if sys.stdin.isatty() and select.select([sys.stdin], [], [], 0)[0]:
                self.terminal(self.ui.ask_command(""), live=True)
            return
        while not member.cancelled.is_set():
            value = self.ui.reader(prompt)
            if not value.startswith(
                ("/panel", "/send ", "/ask ", "/pause", "/stop ", "/remove ", "/summarize ")
            ):
                answers.put(value)
                return
            self.terminal(value, live=True)

    def terminal(self, text, live=False):
        try:
            cmd, _, extra = text.strip().partition(" ")
            if cmd in ("/panel", "/help", "/status"):
                self.ui.show(
                    "Members: " + ", ".join(n + " (" + m["status"] + ")" for n, m in self.p["members"].items())
                )
                self.ui.show(
                    "/send TEXT, /ask Agent1,Agent2 TEXT, /pause, /continue, /discuss [rounds], /summarize Agent1"
                )
                self.ui.show(
                    f"{self.p['reason']} · {len(self.p['queue'])} turns left. /yolo [off], /clear to leave."
                )
                self.ui.show(
                    "/stop, /retry, /skip or /remove followed by Agent1 etc. /publish"
                )
                return
            name = extra.strip()
            if cmd == "/remove":
                if not self.p["preview"]:
                    self.control("preview", member=name)
                elif name and self.p["preview"]["member"] != name:
                    raise ValueError("Finish the current removal first.")
                preview = self.p["preview"]
                name = preview["member"]
                if name in self.active:
                    attempt = self.active[name].turn["attempt"]
                    answer = self.ui.ask("Wait, stop or cancel? ").lower()
                    if answer == "stop":
                        self.control("stop", member=name, attempt=attempt)
                    elif answer != "wait":
                        self.control("cancel", member=name, preview=preview["id"])
                        return
                    self.ui.show("After the turn, use /remove again to confirm.")
                    return
                if self.included() == [name]:
                    self.ui.show("This is the last member. Removal makes this discussion read-only.")
                self.ui.show(
                    f"Pending messages: {preview['messages']}. Earlier replies stay, including held replies."
                )
                revision = self.p["revision"]
                ok = self.ui.ask(
                    f"Remove {name} permanently? {preview['lost']} pending turns. Type yes: "
                )
                self.control(
                    "remove" if ok == "yes" else "cancel", member=name, preview=preview["id"], revision=revision
                )
            elif cmd == "/ask":
                targets, _, body = extra.partition(" ")
                self.control("send", text=body, targets=targets.split(","))
            elif cmd == "/yolo" and extra in ("", "off"):
                self.control("yolo", enabled=not extra)
                self.ui.show(
                    "Automatic approval is off." if extra else "All members can run tools without approval."
                )
            elif cmd == "/discuss":
                self.control("discuss", rounds=int(extra) if extra else self.p["rounds"])
            elif cmd == "/summarize":
                self.control("send", targets=[name], text="Summarize the discussion.", summary=True)
            elif cmd.startswith("/") and cmd != "/send":
                self.control(
                    cmd[1:],
                    member=name,
                    attempt=self.active[name].turn["attempt"] if name in self.active else "",
                )
            else:
                body = extra if cmd == "/send" else text
                self.control("send", text=body, everyone=cmd == "/send")
            if not live and self.p["phase"] == "running":
                self.run()
        except (KeyError, ValueError, RuntimeError, TypeError) as exc:
            self.ui.show(f"{exc} Use /panel for controls.")

    def stop(self):
        with self.lock:
            for name, s in list(self.active.items()):
                self.cancel(name, s.turn["attempt"])
        while self.active:
            self.wake.wait(0.1)
            self.wake.clear()
        for session in self.sessions.values():
            session.stop()


def configure(app, topic):
    ui = app.ui
    providers = app.available_providers()
    if not providers:
        return
    members = []
    for i in range(int(ui.ask("Panel size [3]: ") or 3)):
        choice = app.select_role(f"Agent{i + 1}", providers, None, None, {}, {})
        if not choice:
            return
        members.append(choice)
    rounds = int(ui.ask("Discussion rounds [1], 0 for Until quiet: ") or 1)
    limit = int(ui.ask("Round limit [10]: ") or 10) if rounds == 0 else 10
    ui.show(f"Up to {len(members) * (rounds or limit)} turns before additional requests.")
    length = ui.ask("Length (brief, normal, detailed) [normal]: ") or "normal"
    ui.show(
        "When enabled, agents give their first opinions simultaneously, without seeing each other’s answers. "
        "This helps prevent groupthink. Subsequent rounds proceed normally (turn-by-turn)."
    )
    cfg = dict(
        members=members,
        rounds=rounds,
        limit=limit,
        length=length,
        independent=ui.ask("Independent initial response? [Y/n] ").strip().lower() in ("", "y", "yes"),
    )
    topic = topic or ui.ask("Topic: ")
    if topic.strip():
        ui.show("Use /panel for controls. During a question use /send for a separate message.")
        app.start_panel(topic, cfg, app.defaults["yolo"])

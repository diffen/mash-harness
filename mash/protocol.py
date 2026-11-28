"""Provider requests, decisions, results, and file roots."""
from __future__ import annotations
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable


PERMISSION = "permission"
QUESTION = "question"
FS_WRITE = "fs_write"
FS_READ = "fs_read"
OTHER = "other"


@dataclass
class Req:
    """One host request that mash must answer."""

    seq: int
    kind: str
    rid: Any
    name: str
    target: str | None = None
    choices: list[str] = field(default_factory=list)
    questions: list[dict[str, Any]] = field(default_factory=list)
    ids: dict[str, Any] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict)
    ts: float = 0.0
    replied_ts: float | None = None
    decision: str | None = None
    reply: Any = None

    @property
    def wait_seconds(self) -> float | None:
        if self.replied_ts is None:
            return None
        return self.replied_ts - self.ts

    def to_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq, "kind": self.kind, "request_id": self.rid,
            "name": self.name, "target": self.target, "choices": self.choices,
            "questions": self.questions, "ids": self.ids,
            "ts": self.ts, "replied_ts": self.replied_ts,
            "wait_seconds": self.wait_seconds, "decision": self.decision,
            "reply": self.reply,
            "raw": self.raw,
        }


@dataclass
class Decision:
    """What mash sends back for one request."""

    action: str                       # allow | deny | answer | cancel | ignore
    answers: dict[str, Any] | None = None
    reason: str = "Denied by the user"
    delay: float = 0.0                # seconds to wait before the reply
    choice: str | None = None         # exact provider choice, when set

    @staticmethod
    def allow(delay: float = 0.0, choice: str | None = None) -> "Decision":
        return Decision("allow", delay=delay, choice=choice)

    @staticmethod
    def deny(reason: str = "Denied by the user",
             delay: float = 0.0, choice: str | None = None) -> "Decision":
        return Decision("deny", reason=reason, delay=delay, choice=choice)

    @staticmethod
    def answer(answers: dict[str, Any], delay: float = 0.0) -> "Decision":
        return Decision("answer", answers=answers, delay=delay)

    @staticmethod
    def cancel() -> "Decision":
        return Decision("cancel")

    @staticmethod
    def ignore() -> "Decision":
        """Do not reply. Used for cancellation cases."""
        return Decision("ignore")


COMPLETED = "completed"
FAILED = "failed"
CANCELLED = "cancelled"
TIMEOUT = "timeout"
DIED = "process_died"


@dataclass
class TurnResult:
    status: str = TIMEOUT
    session_id: str | None = None
    turn_id: str | None = None
    prompt: str = ""
    started: float = 0.0
    ended: float = 0.0
    requests: list[Req] = field(default_factory=list)
    event_types: list[str] = field(default_factory=list)
    event_log: list[dict[str, Any]] = field(default_factory=list)
    text: str = ""
    reasoning_chars: int = 0
    tool_events: int = 0
    terminal: Any = None
    errors: list[str] = field(default_factory=list)

    def of_kind(self, kind: str) -> list[Req]:
        return [r for r in self.requests if r.kind == kind]

    @property
    def questions(self) -> list[Req]:
        return self.of_kind(QUESTION)

    @property
    def duration(self) -> float:
        return self.ended - self.started

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status, "session_id": self.session_id,
            "turn_id": self.turn_id, "prompt": self.prompt,
            "started": self.started, "ended": self.ended,
            "duration_seconds": round(self.duration, 3),
            "requests": [r.to_dict() for r in self.requests],
            "event_types": self.event_types,
            "event_count": len(self.event_log),
            "text": self.text[:4000],
            "reasoning_chars": self.reasoning_chars,
            "tool_events": self.tool_events,
            "terminal": self.terminal,
            "errors": self.errors,
        }


Policy = Callable[[Req], Decision]


def allow_all(_req: Req) -> Decision:
    return Decision.allow()


# --------------------------------------------------------------------------
# Workspaces
# --------------------------------------------------------------------------


@dataclass
class Scene:
    """One temporary workspace plus a conversation directory beside it.

    Layout follows FR-5.10b: `history/` is an extra writable root; the
    conversation directory that holds `conversation.json` is not.
    """

    root: Path
    workspace: Path
    conversation: Path
    history: Path

    @property
    def conversation_json(self) -> Path:
        return self.conversation / "conversation.json"

    def log_path(self, turn: int, role: str) -> Path:
        return self.history / f"turn-{turn:03d}-{role}-log.md"


CLAUDE_CONTROL_TYPES = ("control_request", "sdk_control_request")


def claude_control_parts(msg: dict[str, Any]) -> tuple[dict[str, Any], Any, str]:
    payload = msg.get("request")
    if not isinstance(payload, dict):
        payload = msg
    rid = msg.get("request_id")
    if rid is None or rid == "":
        rid = payload.get("request_id")
    subtype = str(payload.get("subtype") or "")
    return payload, rid, subtype


def send_claude_control_error(proc: Any, rid: Any, subtype: str) -> None:
    if rid is None or rid == "":
        return
    detail = (f"Unsupported control request subtype: {subtype}"
              if subtype else "Unsupported control request.")
    proc.send_line({
        "type": "control_response",
        "response": {"subtype": "error", "request_id": rid,
                     "error": detail},
    })


"""Atomic conversation records and turn acceptance."""
from __future__ import annotations
from bisect import bisect_left
from contextlib import contextmanager
from functools import lru_cache
import copy
import fcntl
import hashlib
import shutil
import json
import os
import re
import stat
import sys
import tempfile
import time
import unicodedata
import uuid
from datetime import datetime, timezone
from pathlib import Path
from .exchange import (check_exchange, ensure_directory, exchange_root,
                       prepare_exchange, regular_file)

ROLES = ("implementer", "reviewer")
# Outcomes of a chat turn (a turn of a conversation without a reviewer).
CHAT_OUTCOMES = ("replied", "interrupted", "failed")
MISSING = "The assigned log file is missing or empty."
INVALID = "The first line of the review log is not exactly Blockers: Yes or Blockers: No."
UNWRITTEN = "The agent did not write the assigned log during this attempt."


class LogValidationError(ValueError):
    """The assigned log is missing, unwritten, or invalid."""


def _log_stamp(info):
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def now():
    return datetime.now(timezone.utc).isoformat()


def atomic_write(path: Path, data: bytes):
    fd, name = tempfile.mkstemp(prefix=".mash-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(name):
            os.unlink(name)


@contextmanager
def _directory_lock(directory, *, probe=False):
    # Lock the directory itself. A file created during rmtree can prevent rmdir.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if probe else 0))
        if not os.path.samestat(os.fstat(fd), os.lstat(directory)):
            raise ValueError("The conversation directory changed.")
        yield fd
    finally:
        os.close(fd)


# Bidirectional controls, zero-width space, word joiner and byte order mark.
# Preserve joiners used in scripts and emoji. Reject the extra control
# characters that Python strip() removes but JavaScript trim() keeps.
_NAME_CONTROLS = re.compile(r"[\x1c-\x1f\x85\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]")


def conversation_name(value):
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("Enter a conversation name as text.")
    if _NAME_CONTROLS.search(value):
        raise ValueError("Remove invisible controls from the conversation name.")
    value = value.strip()
    if len(value) > 200 or any(unicodedata.category(c) in {"Cc", "Cs", "Zl", "Zp"} for c in value):
        raise ValueError("Use one line of up to 200 characters without control characters.")
    return value or None


@lru_cache(maxsize=128)
def _warn_metadata(path, stamp):
    # Key the warning by file version so list and search do not repeat it.
    print(f"Cannot read {path}. Check the conversation metadata.", file=sys.stderr)


def read_name(directory, *, for_edit=False):
    path = directory / "metadata.json"
    raw = None
    try:
        if not regular_file(path, missing=True):
            return dict(name=None, name_revision=0)
        raw = path.read_bytes()
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Invalid conversation metadata.")
        revision = data.get("name_revision", 0)
        if type(revision) is not int or revision < 0:
            raise ValueError("Invalid name revision.")
        return dict(data, name=conversation_name(data.get("name")), name_revision=revision)
    except (OSError, ValueError, RecursionError) as exc:
        if for_edit and raw is None:
            raise ValueError(f"Cannot read {path}. Check the conversation metadata.") from exc
        try:
            stamp = tuple(_log_stamp(path.lstat()))
        except OSError:
            stamp = None
        _warn_metadata(path, stamp)
        if for_edit:
            # Only an explicit edit under the directory lock can replace
            # damaged bytes. Preserve them first. A failed copy stops the edit.
            atomic_write(directory / f"metadata.damaged-{uuid.uuid4().hex}.json", raw)
            # The old revision is unknown. Start above normal cached counters
            # with a microsecond timestamp that fits a JavaScript integer.
            return dict(name_revision=time.time_ns() // 1000)
        return dict(name=None, name_revision=0)


def valid_steer_id(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


def _check_steers(data):
    seen = set()

    def check_id(value):
        if not valid_steer_id(value) or value in seen:
            raise ValueError("Invalid or repeated mid-turn message ID.")
        seen.add(value)

    def check_time(value):
        if not isinstance(value, str) or datetime.fromisoformat(value).tzinfo is None:
            raise ValueError("Invalid mid-turn message time.")

    task_entries = data.get("task_steers", [])
    if not isinstance(task_entries, list):
        raise ValueError("Invalid task messages.")
    for entry in task_entries:
        if (not isinstance(entry, dict) or entry.get("task_role") not in ROLES
                or type(entry.get("number")) is not int or not 1 <= entry["number"] <= data["turn_number"]
                or not isinstance(entry.get("text"), str) or not entry["text"].strip()
                or (entry.get("status") == "queued" and (
                    data["turn_phase"] != "running" or entry["number"] != data["turn_number"]
                    or entry["task_role"] != data["current_role"] or data["roles"]["reviewer"] is None))):
            raise ValueError("Invalid mid-turn task message.")

    for turn in [*data.get("chat_turns", []), {"steers": task_entries, "outcome": None}]:
        if "steer_id" in turn:
            check_id(turn["steer_id"])
        entries = turn.get("steers", [])
        if not isinstance(entries, list):
            raise ValueError("Invalid mid-turn messages.")
        for index, entry in enumerate(entries, 1):
            if (not isinstance(entry, dict) or type(entry.get("index")) is not int
                    or entry["index"] != index or entry.get("status") not in
                    ("queued", "applied", "not_sent", "unknown")
                    or (entry["status"] == "queued" and turn["outcome"] is not None)
                    or not isinstance(entry.get("reason", ""), str)
                    or ("applied_at" in entry) != (entry["status"] == "applied")):
                raise ValueError("Invalid mid-turn message.")
            check_id(entry.get("steer_id"))
            check_time(entry.get("sent_at"))
            if "applied_at" in entry:
                check_time(entry["applied_at"])


class ConversationTurnNumbers:
    """Display positions from saved turns, independent of the GUI journal."""

    def __init__(self, data):
        # Chat turns in older records precede all Task turns. Each Task ID
        # counts once even when it was retried or ended without a log.
        self._after = [turn.get("after_turn_number", 0) for turn in data.get("chat_turns", [])]
        self.chat = {number: number + after for number, after in enumerate(self._after, 1)}

    def task(self, number):
        # Only chats after a strictly smaller Task ID precede this turn.
        return number + bisect_left(self._after, number)


class Conversation:
    def __init__(self, directory, data):
        self.directory = Path(directory).resolve()
        self.data = data
        self.notices = []
        # Optional callable. Mash calls it with this conversation after each
        # save. The engine sets it from its UI (see UI.conversation_saved).
        self.observer = None

    owner = None

    @staticmethod
    def claim(directory, *, probe=False):
        # Hold this file until the application releases the conversation.
        flags = os.O_RDWR | os.O_NOFOLLOW
        try:
            fd = os.open(Path(directory) / "owner.lock", flags)
        except FileNotFoundError:
            # Serialize creation with deletion. Release the directory lock
            # before trying to acquire ownership. A phone probe never waits.
            try:
                with _directory_lock(directory, probe=probe) as parent:
                    fd = os.open("owner.lock", flags | os.O_CREAT, 0o600, dir_fd=parent)
            except BlockingIOError as exc:
                raise ValueError("In use by another process.") from exc
        owner = os.fdopen(fd, "rb+")
        try:
            # A phone status check briefly holds this lock. Give a new owner
            # time to acquire it. A read-only probe must never wait for an owner.
            for attempt in range(6):
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return owner
                except BlockingIOError as exc:
                    if probe or attempt == 5:
                        raise ValueError("In use by another process. Close it in Terminal or the other app.") from exc
                    time.sleep(0.02)
        except BaseException:
            owner.close()
            raise

    @classmethod
    def create(cls, state_dir, workspace, task, settings, *, claim=False):
        state_dir = Path(state_dir).expanduser().resolve()
        workspace = Path(workspace).expanduser().resolve()
        if state_dir == workspace or workspace in state_dir.parents:
            raise ValueError("The state directory must be outside the workspace.")
        # A conversation without a reviewer is a chat: one agent, no protocol logs.
        chat = settings["roles"].get("reviewer") is None
        identifier = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S-") + uuid.uuid4().hex[:12]
        directory = state_dir / identifier
        directory.mkdir(parents=True, mode=0o700)
        directory.chmod(0o700)
        (directory / "history").mkdir(mode=0o700)
        if chat:
            (directory / "chat").mkdir(mode=0o700)
        data = dict(schema_version=1, id=identifier, task=task, workspace=str(workspace),
            status="in_progress", next_role="implementer", turn_number=0, turn_phase=None,
            current_role=None, assigned_log_path=None, previous_role=None, previous_outcome=None,
            latest_accepted_logs={r: None for r in ROLES}, pending_finalization=None,
            accepted_turns=[], pending_review_limit_decision=False, completion_reason=None,
            session_prompt_sent={r: False for r in ROLES},
            prompted_sessions={r: None for r in ROLES},
            provider_sessions={r: None for r in ROLES}, clarify_notes={r: None for r in ROLES},
            ask_user_history=[], resume_pending=[], attempt_id=None, validation_failures=0,
            role_changes=[], replacement_pending=[], user_instructions=[], provider_runs=[],
            reopenings=[], reopen_notes={r: None for r in ROLES},
            created_at=now(), updated_at=now(), **settings)
        for choice in data["roles"].values():
            if choice is not None:
                choice.setdefault("effort", None)
        if chat:
            # Schema 2: a mash version without chat support refuses the file,
            # also after a reviewer is added (see Conversation.load).
            # A chat has no review loop and no exchange directory. Mash
            # prepares the exchange when the user adds a reviewer.
            data.update(schema_version=2, next_role=None, max_reviews=None,
                        chat_turns=[], chat_continue_pending=False,
                        review_handoff_pending=False, conversions=[],
                        exchange_layout_version=1,
                        exchange_root=str(exchange_root(workspace, identifier)))
        else:
            data.update(exchange_layout_version=1,
                        exchange_root=str(prepare_exchange(workspace, identifier)))
        if "brainstorm" in data:
            data.update(schema_version=4, mode="brainstorm")
        obj = cls(directory, data)
        if claim:
            obj.owner = cls.claim(directory)
        obj.save()
        return obj

    @classmethod
    def load(cls, directory):
        directory = Path(directory).resolve()
        data = json.loads((directory / "conversation.json").read_text())
        if not isinstance(data, dict) or data.get("schema_version") not in (1, 2, 3, 4) or data.get("id") != directory.name:
            raise ValueError("Invalid conversation schema or identifier.")
        if data.get("status") not in {"in_progress", "interrupted", "completed", "aborted"}:
            raise ValueError("Invalid conversation status.")
        required = {"task", "workspace", "next_role", "turn_number", "turn_phase", "current_role",
                    "assigned_log_path", "previous_role", "previous_outcome", "latest_accepted_logs",
                    "pending_finalization", "accepted_turns", "pending_review_limit_decision",
                    "completion_reason", "roles", "provider_sessions", "session_prompt_sent",
                    "clarify_notes", "ask_user_history", "resume_pending", "attempt_id",
                    "validation_failures", "max_reviews", "ctrl_c_cleanup_seconds", "yolo",
                    "permission_mode", "created_at", "updated_at"}
        if required - data.keys():
            raise ValueError("Conversation state is incomplete.")
        for key in ("roles", "provider_sessions", "session_prompt_sent", "clarify_notes", "latest_accepted_logs"):
            if not isinstance(data[key], dict) or set(data[key]) != set(ROLES):
                raise ValueError(f"Invalid saved role data: {key}")
        chat = data["roles"]["reviewer"] is None
        if data["schema_version"] == 4:
            from .brainstorm import validate
            if data.get("mode") != "brainstorm" or not chat:
                raise ValueError("Invalid Brainstorm state.")
            validate(data.get("brainstorm"))
        elif data.get("brainstorm") is not None:
            raise ValueError("Unsupported panel.")
        elif data["schema_version"] == 2:
            cls._check_chat_fields(data)
        elif data["schema_version"] == 3:
            cls._check_schema3_fields(data)
        elif chat:
            raise ValueError("Invalid saved role settings.")
        limit = data["max_reviews"]
        if (data["turn_phase"] not in {None, "running", "finalizing", "accepted"}
                or type(data["turn_number"]) is not int or data["turn_number"] < 0
                or (limit is not None if chat else (type(limit) is not int or limit <= 0))):
            raise ValueError("Invalid saved turn state or review limit.")
        _check_steers(data)
        for role, choice in data["roles"].items():
            if choice is None and role == "reviewer" and chat:
                continue
            if not isinstance(choice, dict):
                raise ValueError("Invalid saved role settings.")
            effort = choice.get("effort")
            if effort is not None and (not isinstance(effort, str) or not effort.strip()):
                raise ValueError("Invalid saved reasoning effort.")
            choice.setdefault("effort", None)
        obj = cls(directory, data)
        for key in ("role_changes", "replacement_pending", "user_instructions", "reopenings", "provider_runs"):
            if not isinstance(data.get(key, []), list):
                raise ValueError(f"Invalid saved {key}.")
            data.setdefault(key, [])
        if any(role not in ROLES for role in data["replacement_pending"]):
            raise ValueError("Invalid pending replacement role.")
        notices = data.setdefault("new_session_notice_pending", [])
        if not isinstance(notices, list) or any(role not in ROLES for role in notices):
            raise ValueError("Invalid pending new-session notice role.")
        resume_err = data.setdefault("resume_error", {r: None for r in ROLES})
        if (not isinstance(resume_err, dict) or set(resume_err) != set(ROLES)
                or any(v is not None and not isinstance(v, str) for v in resume_err.values())):
            raise ValueError("Invalid saved resume error state.")
        prompted = data.setdefault("prompted_sessions", {r: None for r in ROLES})
        if (not isinstance(prompted, dict) or set(prompted) != set(ROLES)
                or any(v is not None and (not isinstance(v, str) or not v.strip()) for v in prompted.values())):
            raise ValueError("Invalid saved prompted session state.")
        notes = data.setdefault("reopen_notes", {r: None for r in ROLES})
        if (not isinstance(notes, dict) or set(notes) != set(ROLES)
                or any(v is not None and not isinstance(v, str) for v in notes.values())):
            raise ValueError("Invalid saved follow-up instructions.")
        if any(notes.values()) and not data["reopenings"]:
            raise ValueError("Saved follow-up instructions have no reopen record.")
        sessions = data.setdefault("grok_permission_sessions", {})
        grants = data.setdefault("grok_persistent_grants", [])
        if not isinstance(sessions, dict) or any(r not in ROLES or not isinstance(s, str) for r, s in sessions.items()):
            raise ValueError("Invalid saved Grok permission sessions.")
        if not isinstance(grants, list) or any(r not in ROLES for r in grants):
            raise ValueError("Invalid saved Grok approvals.")
        layout = data.get("exchange_layout_version")
        if layout is not None and (type(layout) is not int or layout != 1):
            raise ValueError("Unsupported exchange layout.")
        expected = exchange_root(Path(data["workspace"]), data["id"])
        if layout and data.get("exchange_root") != str(expected):
            raise ValueError("Invalid saved exchange root.")
        for path in data["latest_accepted_logs"].values():
            if path and (Path(path).parent != directory / "history" or Path(path).resolve().parent != directory / "history"):
                raise ValueError("Invalid saved canonical log path.")
        assigned = data.get("assigned_log_path")
        if assigned:
            parent = expected / "history" if layout else directory / "history"
            if Path(assigned).parent != parent:
                raise ValueError("Invalid saved assigned log path.")
            if data["current_role"] not in ROLES or Path(assigned).name != obj.log_path(data["turn_number"], data["current_role"]).name:
                raise ValueError("Invalid saved assigned log name.")
        migration = data.get("exchange_migration_pending", [])
        if not isinstance(migration, list) or any(role not in ROLES for role in migration):
            raise ValueError("Invalid pending exchange migration.")
        pending = data.get("pending_finalization")
        if data["turn_phase"] == "finalizing":
            if not isinstance(pending, dict):
                raise ValueError("Missing finalization data.")
            if layout and not pending.get("digest"):
                raise ValueError("Missing finalization digest.")
            role_file = Path(pending["role_file"])
            expected_parent = directory / ("pending" if pending.get("digest") else "history")
            if role_file.parent != expected_parent or role_file.resolve().parent != expected_parent:
                raise ValueError("Invalid finalization source.")
            source = pending.get("other_source")
            if source and (Path(source).parent != directory / "history" or Path(source).resolve().parent != directory / "history"):
                raise ValueError("Invalid finalization history source.")
        return obj

    @staticmethod
    def _check_delivered_to_sessions(value):
        return value is None or (
            isinstance(value, list)
            and all(isinstance(sid, str) and bool(sid.strip()) for sid in value)
        )

    @classmethod
    def _check_chat_fields(cls, data):
        """Check the fields of a conversation that started as a chat (schema 2)."""
        turns = data.get("chat_turns")
        if not isinstance(turns, list):
            raise ValueError("Invalid saved chat turns.")
        for index, turn in enumerate(turns, 1):
            delivered = turn.get("delivered_session_id") if isinstance(turn, dict) else None
            delivered_to = turn.get("delivered_to_sessions") if isinstance(turn, dict) else None
            if (not isinstance(turn, dict) or type(turn.get("number")) is not int or turn["number"] != index
                    or turn.get("outcome") not in (None, *CHAT_OUTCOMES)
                    or (turn.get("outcome") is None and index != len(turns))
                    or (delivered is not None and (not isinstance(delivered, str) or not delivered.strip()))
                    or not cls._check_delivered_to_sessions(delivered_to)):
                raise ValueError("Invalid saved chat turn.")
        if not isinstance(data.get("conversions"), list):
            raise ValueError("Invalid saved reviewer additions.")
        for key in ("chat_continue_pending", "review_handoff_pending"):
            if not isinstance(data.get(key), bool):
                raise ValueError(f"Invalid saved {key}.")
        chat = data["roles"]["reviewer"] is None
        if chat and (data["status"] not in {"in_progress"} or data["turn_phase"] is not None
                     or data["turn_number"] != 0 or data["accepted_turns"]
                     or data["next_role"] is not None or data["conversions"]):
            raise ValueError("Invalid saved chat state.")
        if not chat and len(data["conversions"]) != 1:
            raise ValueError("Invalid saved reviewer additions.")

    @staticmethod
    def _check_role_choice(choice):
        if not isinstance(choice, dict):
            return False
        provider = choice.get("provider")
        if not isinstance(provider, str) or not provider.strip():
            return False
        effort = choice.get("effort")
        if effort is not None and (not isinstance(effort, str) or not effort.strip()):
            return False
        choice.setdefault("effort", None)
        return True

    @classmethod
    def _check_schema3_fields(cls, data):
        """Check the fields of a schema 3 conversation (task-to-chat mode)."""
        if not cls._check_role_choice(data["roles"]["implementer"]):
            raise ValueError("Invalid saved implementer role.")
        chat = data["roles"]["reviewer"] is None
        if not chat and not cls._check_role_choice(data["roles"]["reviewer"]):
            raise ValueError("Invalid saved reviewer role.")
        if type(data.get("chat_origin")) is not bool:
            raise ValueError("Invalid saved chat_origin.")
        tps = data.get("task_prompt_sent")
        if (not isinstance(tps, dict) or set(tps) != set(ROLES)
                or any(type(v) is not bool for v in tps.values())):
            raise ValueError("Invalid saved task_prompt_sent.")
        turns = data.get("chat_turns")
        if not isinstance(turns, list):
            raise ValueError("Invalid saved chat turns.")
        prev_after = 0
        for index, turn in enumerate(turns, 1):
            after = turn.get("after_turn_number") if isinstance(turn, dict) else None
            delivered = turn.get("delivered_session_id") if isinstance(turn, dict) else None
            delivered_to = turn.get("delivered_to_sessions") if isinstance(turn, dict) else None
            if (not isinstance(turn, dict) or type(turn.get("number")) is not int or turn["number"] != index
                    or type(after) is not int or after < 0 or after < prev_after
                    or turn.get("outcome") not in (None, *CHAT_OUTCOMES)
                    or (turn.get("outcome") is None and index != len(turns))
                    or (delivered is not None and (not isinstance(delivered, str) or not delivered.strip()))
                    or not cls._check_delivered_to_sessions(delivered_to)):
                raise ValueError("Invalid saved chat turn.")
            prev_after = after
        handed = data.get("chat_handed_off_through")
        if (not isinstance(handed, dict) or set(handed) != set(ROLES)
                or any(type(v) is not int or v < 0 or v > len(turns) for v in handed.values())):
            raise ValueError("Invalid saved chat_handed_off_through.")
        if not isinstance(data.get("conversions"), list):
            raise ValueError("Invalid saved reviewer additions.")
        for key in ("chat_continue_pending", "review_handoff_pending",
                    "chat_handoff_pending", "chat_handoff_interrupted"):
            if type(data.get(key)) is not bool:
                raise ValueError(f"Invalid saved {key}.")
        suspended = data.get("suspended_reviewer")
        if chat:
            if (data["status"] != "in_progress" or data["turn_phase"] is not None
                    or data["next_role"] is not None or data["assigned_log_path"] is not None
                    or data["max_reviews"] is not None or data["pending_review_limit_decision"] is not False
                    or not cls._check_role_choice(suspended)):
                raise ValueError("Invalid saved chat state.")
        else:
            if type(data["max_reviews"]) is not int or data["max_reviews"] <= 0 or suspended is not None:
                raise ValueError("Invalid saved task state.")
        transitions = data.get("mode_transitions")
        if not isinstance(transitions, list) or not transitions:
            raise ValueError("Invalid saved mode transitions.")
        required_t2c = {
            "number", "kind", "time", "after_turn_number", "after_chat_turn",
            "paused_reviewer", "previous_status", "previous_completion_reason",
            "previous_turn_phase", "previous_role", "previous_max_reviews",
        }
        required_c2t = {
            "number", "kind", "time", "after_turn_number", "after_chat_turn",
            "reviewer", "resume_planned", "reviews", "max_reviews", "text",
        }
        c2t_numbers = set()
        prev_t_turn = 0
        prev_t_chat = 0
        for index, item in enumerate(transitions, 1):
            expected_kind = "task_to_chat" if index % 2 == 1 else "chat_to_task"
            if (not isinstance(item, dict) or type(item.get("number")) is not int
                    or item["number"] != index or item.get("kind") != expected_kind
                    or not isinstance(item.get("time"), str) or not item["time"].strip()
                    or type(item.get("after_turn_number")) is not int
                    or item["after_turn_number"] < prev_t_turn
                    or item["after_turn_number"] > data["turn_number"]
                    or type(item.get("after_chat_turn")) is not int
                    or item["after_chat_turn"] < prev_t_chat
                    or item["after_chat_turn"] > len(turns)):
                raise ValueError("Invalid saved mode transition.")
            prev_t_turn = item["after_turn_number"]
            prev_t_chat = item["after_chat_turn"]
            if expected_kind == "task_to_chat":
                if required_t2c - item.keys():
                    raise ValueError("Invalid saved task_to_chat transition.")
                prev_status = item["previous_status"]
                prev_reason = item["previous_completion_reason"]
                prev_phase = item["previous_turn_phase"]
                prev_role = item["previous_role"]
                prev_limit = item["previous_max_reviews"]
                after_turn = item["after_turn_number"]
                if (not cls._check_role_choice(item["paused_reviewer"])
                        or prev_status not in {"completed", "interrupted", "in_progress"}
                        or (prev_reason is not None and prev_reason not in {"reviewer_approved", "user_accepted_with_blockers"})
                        or prev_phase not in {None, "running", "accepted"}
                        or prev_role not in {None, *ROLES}
                        or type(prev_limit) is not int or prev_limit <= 0):
                    raise ValueError("Invalid saved task_to_chat transition.")
                if prev_status == "completed":
                    if prev_reason is None or prev_phase != "accepted" or prev_role != "reviewer" or after_turn < 1:
                        raise ValueError("Invalid saved task_to_chat transition.")
                else:
                    if prev_reason is not None:
                        raise ValueError("Invalid saved task_to_chat transition.")
                    if after_turn == 0:
                        if prev_phase is not None or prev_role is not None:
                            raise ValueError("Invalid saved task_to_chat transition.")
                    else:
                        if prev_role not in ROLES:
                            raise ValueError("Invalid saved task_to_chat transition.")
            else:
                if required_c2t - item.keys():
                    raise ValueError("Invalid saved chat_to_task transition.")
                if (not cls._check_role_choice(item["reviewer"])
                        or type(item["resume_planned"]) is not bool
                        or type(item["reviews"]) is not int or item["reviews"] <= 0
                        or type(item["max_reviews"]) is not int or item["max_reviews"] <= 0
                        or not isinstance(item["text"], str)):
                    raise ValueError("Invalid saved chat_to_task transition.")
                c2t_numbers.add(index)
        expected_last = "task_to_chat" if chat else "chat_to_task"
        if transitions[-1]["kind"] != expected_last:
            raise ValueError("Saved mode transitions do not match conversation mode.")
        rp = data.get("reinstate_pending")
        if not isinstance(rp, dict) or set(rp) != set(ROLES):
            raise ValueError("Invalid saved reinstate_pending.")
        for items in rp.values():
            if not isinstance(items, list):
                raise ValueError("Invalid saved reinstate_pending.")
            prev_n = 0
            for n in items:
                if type(n) is not int or n <= prev_n or n not in c2t_numbers:
                    raise ValueError("Invalid saved reinstate_pending.")
                prev_n = n

    @property
    def panel(self):
        return self.data.get("schema_version") == 4

    @property
    def chat(self):
        """True for a conversation without a reviewer: one agent and no protocol logs."""
        return not self.panel and self.data["roles"]["reviewer"] is None

    @property
    def chat_origin(self):
        """True for a conversation that started as a chat, also after a reviewer was added."""
        if self.data.get("schema_version") == 3:
            return bool(self.data.get("chat_origin"))
        return self.data.get("schema_version") == 2

    @property
    def has_task_to_chat(self):
        """True once this conversation has paused its reviewer to enter chat mode."""
        return any(t.get("kind") == "task_to_chat" for t in (self.data.get("mode_transitions") or []))

    @property
    def task_derived_chat(self):
        """True while in chat mode after at least one task-to-chat transition."""
        return self.chat and self.has_task_to_chat

    @property
    def chat_running(self):
        """True while a chat turn has no outcome: it runs, or its process stopped."""
        turns = self.data.get("chat_turns") or []
        return bool(turns) and turns[-1]["outcome"] is None

    @property
    def incomplete(self):
        return self.data["status"] in {"in_progress", "interrupted"}

    @property
    def review_count(self):
        return sum(t["role"] == "reviewer" for t in self.data["accepted_turns"])

    def save(self):
        self.data["updated_at"] = now()
        atomic_write(self.directory / "conversation.json",
                     (json.dumps(self.data, indent=2, ensure_ascii=False) + "\n").encode())
        if self.observer is not None:
            self.observer(self)

    def save_on_exit(self):
        """Save pending changes on exit. Keep idle conversations in their current order."""
        if self._saved_as(self.data):
            return
        # Loading a conversation can add defaults for fields absent from the file.
        try:
            saved = self.load(self.directory).data
            # Each task resume sets both preambles again. The selection alone
            # does not need a write when the user exits before the first turn.
            saved["resume_pending"] = self.data["resume_pending"]
            if saved == self.data:
                return
        except (OSError, ValueError, KeyError, TypeError):
            # Keep the exit save if the previous record is missing or invalid.
            pass
        self.save()

    def event(self, kind, **values):
        fd = os.open(self.directory / "events.ndjson", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as f:
            f.write(json.dumps({"time": now(), "kind": kind, **values}, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())

    def log_path(self, number, role):
        name = "implementation" if role == "implementer" else "review"
        return self.directory / "history" / f"turn-{number:03d}-{name}-log.md"

    @property
    def exchange_root(self):
        return exchange_root(Path(self.data["workspace"]), self.data["id"])

    def exchange_log_path(self, number, role):
        return self.exchange_root / "history" / self.log_path(number, role).name

    def input_log_path(self, role):
        source = self.data["latest_accepted_logs"][role]
        return str(self.exchange_root / "history" / Path(source).name) if source else None

    def sync_exchange(self):
        d = self.data
        if d.get("exchange_root", str(self.exchange_root)) != str(self.exchange_root):
            raise ValueError("Exchange location does not match the saved conversation.")
        if (self.directory / "history").is_symlink():
            raise ValueError("Canonical history must not be a symlink.")
        prepare_exchange(Path(d["workspace"]), d["id"])
        for turn in d["accepted_turns"]:
            source = self.log_path(turn["turn_number"], turn["role"])
            target = self.exchange_log_path(turn["turn_number"], turn["role"])
            try:
                info = target.lstat()
            except FileNotFoundError:
                info = None
            linked = info is not None and (stat.S_ISLNK(info.st_mode)
                or (stat.S_ISREG(info.st_mode) and info.st_nlink > 1))
            if info is not None and not linked and not stat.S_ISREG(info.st_mode):
                raise ValueError(f"Cannot restore the accepted log because its path is not a regular file: {target}. Move it aside, then retry.")
            source_info = source.lstat()
            # Replacing this workspace link will restore the canonical file's single link.
            canonical_link = (info is not None and stat.S_ISREG(info.st_mode)
                and stat.S_ISREG(source_info.st_mode) and source_info.st_nlink == 2
                and (info.st_dev, info.st_ino) == (source_info.st_dev, source_info.st_ino))
            if not canonical_link:
                regular_file(source)
            body = source.read_bytes()
            if linked or info is None or target.read_bytes() != body:
                atomic_write(target, body)
                if linked:
                    regular_file(source)
                    self.notice(f"Restored the accepted log from canonical history: {target}. Replaced the workspace link without changing its target content.")

    def migrate_exchange(self):
        d = self.data
        if d.get("exchange_layout_version"):
            self.sync_exchange()
            return
        if d["turn_phase"] == "finalizing":
            raise ValueError("Finish saved acceptance before migrating log paths.")
        self.sync_exchange()
        before = copy.deepcopy(d)
        assigned = d.get("assigned_log_path")
        if assigned:
            target = self.exchange_log_path(d["turn_number"], d["current_role"])
            if d["turn_phase"] == "running" and regular_file(Path(assigned), missing=True):
                body = Path(assigned).read_bytes()
                if regular_file(target, missing=True):
                    if target.read_bytes() != body:
                        raise ValueError(f"Conflicting partial logs; preserve both files: {assigned} and {target}")
                else:
                    atomic_write(target, body)
            d["assigned_log_path"] = str(target)
        d.update(exchange_layout_version=1, exchange_root=str(self.exchange_root))
        # Old provider sessions retain instructions and external writable roots.
        # Replace them after migration so the new protocol applies in full.
        for role in ROLES:
            d["provider_sessions"][role] = None
            d["session_prompt_sent"][role] = False
            d.setdefault("prompted_sessions", {r: None for r in ROLES})[role] = None
            if "task_prompt_sent" in d:
                d["task_prompt_sent"][role] = False
        d["exchange_migration_pending"] = list(ROLES)
        try:
            self.save()
        except BaseException:
            if not self._saved_as(d):
                self.data = before
            raise
        self.notice("Migrated log paths to the workspace exchange. Each role will use a new provider session.")

    def notice(self, message):
        self.event("exchange_notice", message=message)
        self.notices.append(message)

    def attachment_batches(self):
        """Return the attachment batches that only this conversation uses."""
        from .attachments import conversation_batches, workspace_batches
        workspace = Path(self.data["workspace"])
        others = workspace_batches(self.directory.parent, workspace, exclude=self.directory)
        return conversation_batches(self.directory) - others

    @contextmanager
    def _name_lock(self):
        with _directory_lock(self.directory):
            if not (self.directory / "conversation.json").is_file():
                raise ValueError("The conversation does not exist.")
            yield

    def name_fields(self):
        data = read_name(self.directory)
        return dict(name=data["name"], name_revision=data["name_revision"])

    def rename(self, name):
        name = conversation_name(name)
        with self._name_lock():
            data = read_name(self.directory, for_edit=True)
            if "name" not in data or name != data["name"]:
                data.update(name=name, name_revision=data["name_revision"] + 1)
                atomic_write(self.directory / "metadata.json", (json.dumps(data) + "\n").encode())
            return dict(id=self.data["id"], name=name, name_revision=data["name_revision"])

    def delete(self):
        with self.claim(self.directory), self._name_lock():
            fresh = self.load(self.directory)
            if fresh.data["updated_at"] != self.data["updated_at"]:
                raise ValueError("The conversation changed. Refresh before deleting it.")
            fresh._delete()

    def _delete(self):
        workspace = Path(self.data["workspace"])
        target = check_exchange(workspace, self.data["id"])
        saved = self.data.get("exchange_root")
        if saved and saved != str(target):
            raise ValueError("Exchange location does not match the saved conversation.")
        # The canonical records name the batches, so remove the batches first.
        # After a failure, the user can delete again.
        from .attachments import remove_batches
        remove_batches(workspace, self.attachment_batches())
        if target.exists():
            shutil.rmtree(target)
        shutil.rmtree(self.directory)

    def prepare(self, role, retry=False):
        d = self.data
        if self.chat:
            raise ValueError("A chat has no implementer or reviewer turns. Send a message, or add a reviewer.")
        if d["turn_phase"] == "finalizing":
            raise ValueError("Finish saved log acceptance before another turn.")
        if d["pending_review_limit_decision"]:
            raise ValueError("Resolve the review limit before another turn.")
        self.migrate_exchange()
        before = copy.deepcopy(d)
        same = d["current_role"] == role and d["turn_phase"] == "running"
        continuation = same and d["previous_outcome"] in {"interrupted", "failed"}
        number = d["turn_number"] if same else d["turn_number"] + 1
        path = self.exchange_log_path(number, role)
        if any(t["turn_number"] == number and t["role"] == role for t in d["accepted_turns"]):
            raise ValueError(f"Cannot use an accepted log as turn output: {path}")
        exists = regular_file(path, missing=True)
        if same and not exists:
            self.notice(f"The partial log is missing: {path}. The next attempt starts with an empty log.")
        created = False
        try:
            if not same and exists:
                if path.stat().st_size:
                    # Reserve a unique name before the move. Keep it if any later step fails.
                    with path.open("rb") as source:
                        os.fsync(source.fileno())
                    fd, name = tempfile.mkstemp(prefix=path.stem + ".recovered-", suffix=".md", dir=path.parent)
                    os.close(fd)
                    backup = Path(name)
                    try:
                        os.replace(path, backup)
                    except OSError:
                        backup.unlink(missing_ok=True)
                        raise
                    directory = os.open(path.parent, os.O_RDONLY)
                    try:
                        os.fsync(directory)
                    finally:
                        os.close(directory)
                    self.notice(f"An extra log file was preserved at {backup}. It is not an accepted log. The new turn starts with an empty log.")
                    exists = False
                else:
                    self.notice(f"Reused an empty extra log file: {path}.")
            if not exists:
                fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                os.close(fd)
                created = True
            if not same:
                d["validation_failures"] = 0
            d.update(turn_number=number, current_role=role, assigned_log_path=str(path), next_role=role,
                     turn_phase="running", status="in_progress", attempt_id=uuid.uuid4().hex,
                     assigned_log_stamp=_log_stamp(path.stat()))
            self.save()
        except BaseException:
            self.data = before
            if created:
                path.unlink(missing_ok=True)
            raise
        self.event("attempt", attempt_id=d["attempt_id"], role=role, retry=retry)
        return continuation

    def interrupt(self, outcome="interrupted"):
        if self.data["turn_phase"] != "running":
            return
        # A signal can arrive between the durable save and the queue update.
        # The normal cancellation path has already resolved known deliveries.
        for entry in self.data.get("task_steers", []):
            if entry["status"] == "queued":
                entry["status"] = "unknown"
        self.data.update(status="interrupted", previous_role=self.data["current_role"],
                         previous_outcome=outcome)
        self.save()

    def _validated_output(self):
        expected = (self.exchange_log_path(self.data["turn_number"], self.data["current_role"])
                    if self.data.get("exchange_layout_version") else
                    self.log_path(self.data["turn_number"], self.data["current_role"]))
        if self.data["assigned_log_path"] != str(expected):
            raise ValueError("Invalid assigned output path.")
        check_exchange(Path(self.data["workspace"]), self.data["id"])
        path = Path(self.data["assigned_log_path"])
        try:
            regular_file(path)
            with path.open("rb") as log:
                stamp = _log_stamp(os.fstat(log.fileno()))
                body = log.read()
        except FileNotFoundError:
            return b"", MISSING, None
        if body and stamp == self.data.get("assigned_log_stamp"):
            return body, UNWRITTEN, None
        error, blockers = self.validate_bytes(body)
        return body, error, blockers

    def validate(self):
        _, error, blockers = self._validated_output()
        return error, blockers

    def validate_bytes(self, body):
        if not body:
            return MISSING, None
        if self.data["current_role"] == "reviewer":
            first = body.split(b"\n", 1)[0].removesuffix(b"\r")
            if first not in (b"Blockers: Yes", b"Blockers: No"):
                return INVALID, None
            return None, first == b"Blockers: Yes"
        return None, None

    def begin_finalization(self, attempt_id):
        d = self.data
        if d["attempt_id"] != attempt_id or d["status"] != "in_progress" or d["turn_phase"] != "running":
            return False
        body, error, blockers = self._validated_output()
        if error:
            raise LogValidationError(error)
        other = "reviewer" if d["current_role"] == "implementer" else "implementer"
        staged = ensure_directory(self.directory / "pending") / (attempt_id + ".md")
        regular_file(staged, missing=True)
        atomic_write(staged, body)
        before = copy.deepcopy(d)
        d["pending_finalization"] = dict(role_file=str(staged),
            digest=hashlib.sha256(body).hexdigest(),
            canonical_destination=str(self.log_path(d["turn_number"], d["current_role"])),
            other_source=d["latest_accepted_logs"][other], blockers=blockers)
        d["turn_phase"] = "finalizing"
        try:
            self.save()
        except BaseException:
            if not self._saved_as(d):
                self.data = before
            raise
        return True

    def finalize(self):
        d = self.data
        before = copy.deepcopy(d)
        if d["turn_phase"] != "finalizing":
            return
        pending = d["pending_finalization"]
        # Required source reads happen before state mutation.
        source = Path(pending["role_file"])
        regular_file(source)
        role_body = source.read_bytes()
        if pending.get("digest") and hashlib.sha256(role_body).hexdigest() != pending["digest"]:
            raise ValueError("The staged log digest does not match. Acceptance remains pending.")
        destination = self.log_path(d["turn_number"], d["current_role"])
        if pending.get("canonical_destination", str(destination)) != str(destination):
            raise ValueError("Invalid canonical destination.")
        if pending["other_source"]:
            regular_file(Path(pending["other_source"]))
        other = "reviewer" if d["current_role"] == "implementer" else "implementer"
        body = Path(pending["other_source"]).read_bytes() if pending["other_source"] else b""
        for target, content in ((destination, role_body), (self.log_path(d["turn_number"], other), body)):
            regular_file(target, missing=True)
            atomic_write(target, content)
        d["latest_accepted_logs"][d["current_role"]] = str(destination)
        if not any(t["turn_number"] == d["turn_number"] for t in d["accepted_turns"]):
            d["accepted_turns"].append(dict(turn_number=d["turn_number"], role=d["current_role"]))
        d.update(turn_phase="accepted", status="in_progress", next_role=other,
                 previous_role=d["current_role"], previous_outcome="accepted")
        if d["current_role"] == "reviewer":
            if pending["blockers"] is False:
                d.update(status="completed", completion_reason="reviewer_approved", next_role=None)
            elif self.review_count >= d["max_reviews"]:
                d["pending_review_limit_decision"] = True
        d["pending_finalization"] = None
        d.pop("assigned_log_stamp", None)
        if d["current_role"] in d.get("exchange_migration_pending", []):
            d["exchange_migration_pending"].remove(d["current_role"])
        if d["current_role"] in d.get("replacement_pending", []):
            d["replacement_pending"].remove(d["current_role"])
        if d["current_role"] == "implementer" and d.get("review_handoff_pending"):
            # The first accepted implementation log ends the chat handoff.
            d["review_handoff_pending"] = False
        if d.get("schema_version") == 3:
            accepted_role = d["current_role"]
            d["chat_handed_off_through"][accepted_role] = len(d.get("chat_turns") or [])
            d["reinstate_pending"][accepted_role] = []
        try:
            self.save()
        except BaseException:
            if not self._saved_as(d):
                self.data = before
            raise

        if pending.get("digest"):
            source.unlink(missing_ok=True)
        if d.get("exchange_layout_version"):
            self.sync_exchange()

    def recover(self):
        if self.chat:
            self.recover_chat()
            if self.data["accepted_turns"] or (self.task_derived_chat and self.data.get("exchange_layout_version")):
                self.sync_exchange()
            return
        if self.data["turn_phase"] == "finalizing":
            self.finalize()
        elif self.data["turn_phase"] == "running" and (
                self.data["status"] != "interrupted"
                or any(e["status"] == "queued" for e in self.data.get("task_steers", []))):
            # A stopped attempt keeps its running phase for a retry. Recover
            # only if the stop or a pending message still needs a saved outcome.
            self.interrupt()
        self.migrate_exchange()

    # Chat turns. A chat has no exchange files: the messages and replies are
    # canonical records in the `chat` directory of the conversation.

    def chat_path(self, number, kind):
        """Return the canonical file of a chat turn. `kind` is "message" or "reply"."""
        return self.directory / "chat" / f"turn-{number:03d}-{kind}.md"

    def begin_chat_turn(self, text):
        """Save the user message and a new chat turn without an outcome. Return its number."""
        if not self.chat:
            raise ValueError("This conversation has a reviewer. Run a role to continue it.")
        if self.chat_running:
            raise ValueError("A chat turn is active. Wait for the reply, or stop the turn.")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Enter a message.")
        d = self.data
        number = len(d["chat_turns"]) + 1
        ensure_directory(self.directory / "chat")
        # A message file without a turn record is a remainder of a failed save.
        path = self.chat_path(number, "message")
        regular_file(path, missing=True)
        atomic_write(path, text.encode("utf-8"))
        before = copy.deepcopy(d)
        d["chat_turns"].append(dict(number=number, after_turn_number=d["turn_number"],
                                    outcome=None, started_at=now(), ended_at=None))
        d["current_role"] = "implementer"
        self._save_or_restore(before)
        self.event("chat_message", number=number)
        return number

    def chat_steer_path(self, number, index):
        return self.chat_path(number, f"steer-{index:03d}")

    def _save_or_restore(self, before):
        try:
            self.save()
        except BaseException:
            if not self._saved_as(self.data):
                self.data = before
            raise

    def has_steer(self, steer_id):
        if any(s["steer_id"] == steer_id for s in self.data.get("task_steers", [])):
            return True
        return any(t.get("steer_id") == steer_id or
                   any(s["steer_id"] == steer_id for s in t.get("steers", []))
                   for t in self.data.get("chat_turns", []))

    def _steer_turn(self, number):
        if self.chat:
            return self.chat_running and number == len(self.data["chat_turns"])
        return self.data["turn_phase"] == "running" and self.data["turn_number"] == number

    def record_steer(self, number, steer_id, text):
        if (not self._steer_turn(number)
                or not valid_steer_id(steer_id) or self.has_steer(steer_id)
                or not isinstance(text, str) or not text.strip()):
            raise ValueError("Invalid mid-turn message or turn.")
        if not self.chat:
            before = copy.deepcopy(self.data)
            entries = self.data.setdefault("task_steers", [])
            entry = dict(index=len(entries) + 1, number=number, task_role=self.data["current_role"],
                         steer_id=steer_id, sent_at=now(), status="queued", text=text)
            entries.append(entry)
            self._save_or_restore(before)
            return entry
        turn = self.data["chat_turns"][-1]
        index = len(turn.get("steers", [])) + 1
        entry = dict(index=index, steer_id=steer_id, sent_at=now(), status="queued")
        path = self.chat_steer_path(number, index)
        regular_file(path, missing=True)
        atomic_write(path, text.encode("utf-8"))
        before = copy.deepcopy(self.data)
        turn.setdefault("steers", []).append(entry)
        self._save_or_restore(before)
        return entry

    def finish_steer(self, number, steer_id, status, reason=None):
        self.finish_steers(number, (steer_id,), status, reason)

    def finish_steers(self, number, steer_ids, status, reason=None):
        """Save one provider response for all messages in the submission."""
        if (not self._steer_turn(number)
                or status not in ("applied", "not_sent", "unknown")):
            raise ValueError("Invalid mid-turn message status.")
        entries = (self.data["chat_turns"][-1].get("steers", []) if self.chat
                   else self.data.get("task_steers", []))
        ids = set(steer_ids)
        batch = [e for e in entries if e["steer_id"] in ids and e["status"] == "queued"
                 and e.get("number", number) == number]
        if not batch or len(batch) != len(steer_ids):
            raise ValueError("The mid-turn message is not pending.")
        before = copy.deepcopy(self.data)
        changes = {"status": status}
        if status == "applied":
            changes["applied_at"] = now()
        if reason:
            changes["reason"] = reason
        for entry in batch:
            entry.update(changes)
        self._save_or_restore(before)

    def _prepare_promotion(self, number, queued):
        # Write all destination files before changing either turn in the index.
        for i, entry in enumerate(queued):
            source = self.chat_steer_path(number, entry["index"])
            target = self.chat_steer_path(number + 1, i) if i else self.chat_path(number + 1, "message")
            regular_file(source)
            regular_file(target, missing=True)
            atomic_write(target, source.read_bytes())
        following = dict(number=number + 1, after_turn_number=self.data["turn_number"],
                         outcome=None, started_at=now(), ended_at=None, steer_id=queued[0]["steer_id"])
        if len(queued) > 1:
            following["steers"] = [dict(e, index=i) for i, e in enumerate(queued[1:], 1)]
        return following

    def end_chat_turn(self, number, outcome, reply, *, delivered_session_id=None,
                      delivered_transcript_turns=None, promote=False):
        """Save the reply and the outcome of the active chat turn."""
        if outcome not in CHAT_OUTCOMES:
            raise ValueError("Unknown chat outcome.")
        d = self.data
        turn = d["chat_turns"][-1] if d.get("chat_turns") else None
        if turn is None or turn["number"] != number or turn["outcome"] is not None:
            raise ValueError("The chat turn is not active.")
        path = self.chat_path(number, "reply")
        regular_file(path, missing=True)
        atomic_write(path, (reply or "").encode("utf-8"))
        queued = [e for e in turn.get("steers", []) if e["status"] == "queued"]
        following = None
        if promote and outcome == "replied" and queued:
            if turn["steers"][-len(queued):] != queued:
                raise ValueError("The order of pending messages is invalid.")
            following = self._prepare_promotion(number, queued)
        before = copy.deepcopy(d)
        if following:
            del turn["steers"][-len(queued):]
            if not turn["steers"]:
                del turn["steers"]
            d["chat_turns"].append(following)
        else:
            for entry in queued:
                entry["status"] = "unknown"
        turn.update(outcome=outcome, ended_at=now(), delivered_session_id=delivered_session_id)
        if delivered_session_id and delivered_transcript_turns:
            delivered_set = set(delivered_transcript_turns)
            for earlier in d["chat_turns"]:
                if earlier["number"] < number and earlier["number"] in delivered_set:
                    sessions = earlier.setdefault("delivered_to_sessions", [])
                    if delivered_session_id not in sessions:
                        sessions.append(delivered_session_id)
        d["chat_continue_pending"] = outcome != "replied"
        if outcome == "replied":
            if "implementer" in d.get("replacement_pending", []):
                d["replacement_pending"].remove("implementer")
            if "chat_handoff_pending" in d:
                d["chat_handoff_pending"] = False
            if "chat_handoff_interrupted" in d:
                d["chat_handoff_interrupted"] = False
            d.setdefault("reopen_notes", {r: None for r in ROLES})["implementer"] = None
            d["clarify_notes"]["implementer"] = None
        self._save_or_restore(before)
        self.event("chat_reply", number=number, outcome=outcome)
        if following:
            self.event("chat_message", number=number + 1, steer_id=following["steer_id"])
            for entry in queued:
                try:
                    self.chat_steer_path(number, entry["index"]).unlink(missing_ok=True)
                except OSError as exc:
                    self.notices.append(f"Cannot remove the old mid-turn file: {exc}")

    def recover_chat(self):
        """Give a chat turn whose process stopped the outcome `interrupted`. Start no turn."""
        if not self.chat_running:
            return
        number = self.data["chat_turns"][-1]["number"]
        reply = self.chat_path(number, "reply")
        body = reply.read_text(encoding="utf-8", errors="replace") if regular_file(reply, missing=True) else ""
        self.end_chat_turn(number, "interrupted", body)

    def chat_records(self):
        """Return the recorded chat turns with their message and reply text."""
        out = []
        for turn in self.data.get("chat_turns") or []:
            record = dict(turn)
            record.setdefault("after_turn_number", 0)
            if turn.get("steers"):
                record["steers"] = []
                for entry in turn["steers"]:
                    path = self.chat_steer_path(turn["number"], entry["index"])
                    try:
                        regular_file(path)
                        text = path.read_bytes().decode("utf-8")
                    except (OSError, ValueError) as exc:
                        # A history reader may have the old snapshot just
                        # after promotion. Do not fail search for the project.
                        self.notices.append(f"Cannot read the mid-turn message: {exc}")
                        record["steers"].append(dict(entry, status="unknown", text="",
                                                     reason="Mash cannot read the saved message."))
                    else:
                        record["steers"].append(dict(entry, text=text))
            for kind in ("message", "reply"):
                path = self.chat_path(turn["number"], kind)
                try:
                    record[kind] = path.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    record[kind] = None if kind == "reply" else ""
            out.append(record)
        return out

    def add_reviewer(self, choice, reviews, text=""):
        """Make a pure initial schema-2 chat a normal implementer-reviewer task. Start no turn.

        The implementer session stays. Its next turn gets the implementer role
        prompt and the handoff block until mash accepts an implementation log.
        """
        if not self.chat:
            raise ValueError("This conversation already has a reviewer.")
        if self.data.get("schema_version") != 2 or self.has_task_to_chat:
            raise ValueError("This chat came from a task. Use reinstate_review to bring back the reviewer.")
        if self.chat_running:
            raise ValueError("A chat turn is active. Wait for the reply, or stop the turn.")
        if not self.data["chat_turns"]:
            raise ValueError("Send a message before you add a reviewer.")
        if not isinstance(choice, dict) or not choice.get("provider"):
            raise ValueError("Select a reviewer provider.")
        if type(reviews) is not int or reviews <= 0:
            raise ValueError("Enter a positive integer.")
        text = (text or "").strip()
        d = self.data
        before = copy.deepcopy(d)
        reviewer = {key: choice.get(key) or None for key in ("provider", "model", "effort")}
        d["conversions"].append(dict(time=now(), chat_turns=len(d["chat_turns"]),
                                     text=text, reviewer=copy.deepcopy(reviewer)))
        if text:
            d.setdefault("user_instructions", []).append({"role": "both", "text": text})
        d["roles"]["reviewer"] = reviewer
        d.update(max_reviews=reviews, status="in_progress", next_role="implementer",
                 current_role=None, turn_number=0, turn_phase=None,
                 previous_role=None, previous_outcome=None, review_handoff_pending=True)
        try:
            self.save()
        except BaseException:
            if not self._saved_as(d):
                self.data = before
            raise
        self.event("reviewer_added", **d["conversions"][-1])

    def enter_chat(self):
        """Pause the reviewer and switch this task conversation to single-agent chat mode."""
        if self.chat:
            raise ValueError("This conversation is already in chat mode.")
        if self.data["status"] == "aborted":
            raise ValueError("An aborted conversation cannot switch to chat mode.")
        if self.data["status"] not in {"completed", "interrupted", "in_progress"}:
            raise ValueError("This conversation state does not permit switching to chat mode.")
        if self.data["turn_phase"] == "finalizing":
            raise ValueError("Finish saved log acceptance before switching to chat mode.")
        if self.data["status"] == "completed":
            fd = os.open(self.directory / "reopen.lock",
                         os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                return self._enter_chat_locked(locked_completed=True)
            finally:
                os.close(fd)
        return self._enter_chat_locked(locked_completed=False)

    def _emit_mode_transition(self, transition):
        payload = {k: v for k, v in transition.items() if k != "kind"}
        payload["transition"] = transition["kind"]
        self.event("mode_transition", **payload)

    def _enter_chat_locked(self, *, locked_completed):
        if locked_completed:
            saved = Conversation.load(self.directory).data
            if saved["status"] == "completed":
                changed = saved["updated_at"] != self.data["updated_at"]
                self.data = saved
                if changed:
                    self.notice("The conversation changed in another mash process. Mash continues from the saved state.")
            else:
                raise ValueError("Another mash process continued this conversation. "
                                 "Use /resume in this process to select it after that process stops.")
        d = self.data
        if self.chat:
            raise ValueError("This conversation is already in chat mode.")
        if d["status"] == "aborted" or d["status"] not in {"completed", "interrupted", "in_progress"}:
            raise ValueError("This conversation state does not permit switching to chat mode.")
        if d["turn_phase"] == "finalizing":
            raise ValueError("Finish saved log acceptance before switching to chat mode.")
        if not d.get("exchange_layout_version"):
            self.migrate_exchange()
            self.notice("Legacy sessions were reset during exchange migration. "
                        "Chat will start a fresh implementer session with the migrated accepted logs.")
        elif d["accepted_turns"]:
            self.sync_exchange()
        ensure_directory(self.directory / "chat")
        d = self.data
        before = copy.deepcopy(d)
        prev_schema = d["schema_version"]
        prev_status = d["status"]
        prev_completion_reason = d["completion_reason"]
        prev_turn_phase = d["turn_phase"]
        prev_max_reviews = d["max_reviews"]
        interrupted = (prev_status == "interrupted" or prev_turn_phase == "running"
                       or d["previous_outcome"] in {"interrupted", "failed", "invalid_log"})
        prev_role = d["current_role"] if prev_turn_phase == "running" else d["previous_role"]
        if prev_schema != 3:
            d["chat_origin"] = (prev_schema == 2)
            if prev_schema == 1:
                d["task_prompt_sent"] = {r: bool(d["session_prompt_sent"][r]) for r in ROLES}
                d["chat_handed_off_through"] = {r: 0 for r in ROLES}
                d.setdefault("chat_turns", [])
                d.setdefault("conversions", [])
            else:
                review_handoff = bool(d.get("review_handoff_pending"))
                d["task_prompt_sent"] = {
                    "implementer": bool(d["session_prompt_sent"]["implementer"] and not review_handoff),
                    "reviewer": bool(d["session_prompt_sent"]["reviewer"]),
                }
                conversions = d.get("conversions") or []
                conv_turns = conversions[0]["chat_turns"] if conversions else 0
                d["chat_handed_off_through"] = {
                    "implementer": conv_turns if (conversions and not review_handoff) else 0,
                    "reviewer": conv_turns if (conversions and self.review_count > 0) else 0,
                }
                for entry in d.setdefault("chat_turns", []):
                    entry.setdefault("after_turn_number", 0)
            d.setdefault("reinstate_pending", {r: [] for r in ROLES})
            d.setdefault("mode_transitions", [])
            d["schema_version"] = 3
        paused_reviewer = copy.deepcopy(d["roles"]["reviewer"])
        d["suspended_reviewer"] = paused_reviewer
        d["roles"]["reviewer"] = None
        d.setdefault("resume_error", {r: None for r in ROLES})["reviewer"] = None
        d.update(
            status="in_progress",
            completion_reason=None,
            next_role=None,
            current_role=None,
            turn_phase=None,
            assigned_log_path=None,
            attempt_id=None,
            pending_review_limit_decision=False,
            max_reviews=None,
            resume_pending=[],
            review_handoff_pending=False,
            chat_handoff_pending=True,
            chat_handoff_interrupted=interrupted,
            chat_continue_pending=bool(interrupted and prev_role == "implementer"),
        )
        d.pop("assigned_log_stamp", None)
        transition = dict(
            number=len(d["mode_transitions"]) + 1,
            kind="task_to_chat",
            time=now(),
            after_turn_number=d["turn_number"],
            after_chat_turn=len(d["chat_turns"]),
            paused_reviewer=copy.deepcopy(paused_reviewer),
            previous_status=prev_status,
            previous_completion_reason=prev_completion_reason,
            previous_turn_phase=prev_turn_phase,
            previous_role=prev_role,
            previous_max_reviews=prev_max_reviews,
        )
        d["mode_transitions"].append(transition)
        try:
            self.save()
        except BaseException:
            if not self._saved_as(d):
                self.data = before
                raise
            try:
                self._emit_mode_transition(transition)
            except OSError:
                pass
            raise
        try:
            self._emit_mode_transition(transition)
        except OSError as exc:
            self.notices.append(f"Saved the mode change, but cannot write the event log: {exc}")
        return transition

    def reinstate_review(self, choice, reviews, text=""):
        """Bring back (or add) a reviewer and resume the two-role loop. Start no turn."""
        if not self.chat:
            raise ValueError("This conversation already has a reviewer.")
        if self.chat_running:
            raise ValueError("A chat turn is active. Wait for the reply, or stop the turn.")
        if not isinstance(choice, dict) or not choice.get("provider"):
            raise ValueError("Select a reviewer provider.")
        if type(reviews) is not int or reviews <= 0:
            raise ValueError("Enter a positive integer.")
        if self.data.get("schema_version") == 2 and not self.has_task_to_chat:
            self.add_reviewer(choice, reviews, text)
            return None
        d = self.data
        transitions = d.get("mode_transitions") or []
        latest_t2c = next((t for t in reversed(transitions) if t.get("kind") == "task_to_chat"), None)
        if latest_t2c is None:
            raise ValueError("Cannot reinstate the review loop without a paused task record.")
        phase_chat_turns = len(d.get("chat_turns") or []) - latest_t2c["after_chat_turn"]
        text = (text or "").strip()
        if phase_chat_turns == 0 and latest_t2c.get("previous_status") == "completed" and not text:
            raise ValueError("Enter follow-up instructions when reinstating a completed task with no chat messages.")
        before = copy.deepcopy(d)
        reviewer = {key: choice.get(key) or None for key in ("provider", "model", "effort")}
        suspended = d.get("suspended_reviewer")
        same_reviewer = (
            suspended is not None
            and all((suspended.get(k) or None) == reviewer[k] for k in ("provider", "model", "effort"))
        )
        resume_planned = bool(same_reviewer and d["provider_sessions"].get("reviewer"))
        if not same_reviewer:
            if suspended is not None:
                d.setdefault("role_changes", []).append({
                    "time": now(),
                    "role": "reviewer",
                    "turn_number": d["turn_number"],
                    "from": copy.deepcopy(suspended),
                    "to": copy.deepcopy(reviewer),
                    "previous_session_id": d["provider_sessions"]["reviewer"],
                })
            d["provider_sessions"]["reviewer"] = None
            d["session_prompt_sent"]["reviewer"] = False
            d.setdefault("prompted_sessions", {r: None for r in ROLES})["reviewer"] = None
            d["task_prompt_sent"]["reviewer"] = False
            d.setdefault("resume_error", {r: None for r in ROLES})["reviewer"] = None
            d.setdefault("grok_permission_sessions", {}).pop("reviewer", None)
            grants = d.setdefault("grok_persistent_grants", [])
            if "reviewer" in grants:
                grants.remove("reviewer")
            pending = d.setdefault("replacement_pending", [])
            if "reviewer" not in pending:
                pending.append("reviewer")
        elif not resume_planned:
            d["provider_sessions"]["reviewer"] = None
            d["session_prompt_sent"]["reviewer"] = False
            d.setdefault("prompted_sessions", {r: None for r in ROLES})["reviewer"] = None
            d["task_prompt_sent"]["reviewer"] = False
        d["roles"]["reviewer"] = reviewer
        d["suspended_reviewer"] = None
        new_max_reviews = self.review_count + reviews
        d.update(
            max_reviews=new_max_reviews,
            status="in_progress",
            completion_reason=None,
            next_role="implementer",
            current_role=None,
            turn_phase=None,
            assigned_log_path=None,
            attempt_id=None,
            pending_review_limit_decision=False,
            chat_handoff_pending=False,
            chat_handoff_interrupted=False,
            chat_continue_pending=False,
            review_handoff_pending=True,
        )
        number = len(d["mode_transitions"]) + 1
        for role in ROLES:
            d["reinstate_pending"][role].append(number)
        if text:
            d.setdefault("user_instructions", []).append({"role": "both", "text": text})
        transition = dict(
            number=number,
            kind="chat_to_task",
            time=now(),
            after_turn_number=d["turn_number"],
            after_chat_turn=len(d["chat_turns"]),
            reviewer=copy.deepcopy(reviewer),
            resume_planned=resume_planned,
            reviews=reviews,
            max_reviews=new_max_reviews,
            text=text,
        )
        d["mode_transitions"].append(transition)
        try:
            self.save()
        except BaseException:
            if not self._saved_as(d):
                self.data = before
                raise
            try:
                self._emit_mode_transition(transition)
            except OSError:
                pass
            raise
        try:
            self._emit_mode_transition(transition)
        except OSError as exc:
            self.notices.append(f"Saved the mode change, but cannot write the event log: {exc}")
        return transition

    def reset_session(self, role):
        """Clear the saved provider session for `role` while keeping its provider, model, and effort."""
        if not self.incomplete or role not in ROLES:
            raise ValueError("Select a role in an incomplete conversation.")
        if self.chat and role != "implementer":
            raise ValueError("A chat has no reviewer.")
        if self.chat_running:
            raise ValueError("A chat turn is active. Wait for the reply, or stop the turn.")
        if self.data["turn_phase"] == "finalizing":
            raise ValueError("Finish pending log acceptance before resetting a session.")
        d = self.data
        before = copy.deepcopy(d)
        d["provider_sessions"][role] = None
        d["session_prompt_sent"][role] = False
        d.setdefault("prompted_sessions", {r: None for r in ROLES})[role] = None
        if "task_prompt_sent" in d:
            d["task_prompt_sent"][role] = False
        d.setdefault("resume_error", {r: None for r in ROLES})[role] = None
        d.setdefault("grok_permission_sessions", {}).pop(role, None)
        grants = d.setdefault("grok_persistent_grants", [])
        if role in grants:
            grants.remove(role)
        notices = d.setdefault("new_session_notice_pending", [])
        if role not in notices:
            notices.append(role)
        try:
            self.save()
        except BaseException:
            if not self._saved_as(d):
                self.data = before
                raise
            try:
                self.event("session_reset", role=role)
            except OSError:
                pass
            raise
        try:
            self.event("session_reset", role=role)
        except OSError as exc:
            self.notices.append(f"Saved the session reset, but cannot write the event log: {exc}")

    def set_review_limit(self, limit):
        if type(limit) is not int or limit <= 0:
            raise ValueError("Enter a positive integer.")
        if not self.incomplete:
            raise ValueError("This conversation has ended.")
        if self.chat:
            raise ValueError("A chat has no review limit. Add a reviewer to start reviews.")
        if limit <= self.data["max_reviews"]:
            raise ValueError(f"Enter a limit greater than {self.data['max_reviews']} for this conversation.")
        before = copy.deepcopy(self.data)
        self.data["max_reviews"] = limit
        if self.review_count < limit:
            self.data["pending_review_limit_decision"] = False
        try:
            self.save()
        except BaseException:
            if not self._saved_as(self.data):
                self.data = before
            raise

    def change_role(self, role, choice):
        if not self.incomplete or role not in ROLES:
            raise ValueError("Select a role in an incomplete conversation.")
        if self.chat and role != "implementer":
            raise ValueError("A chat has no reviewer. Add a reviewer instead.")
        if self.chat_running:
            raise ValueError("A chat turn is active. Wait for the reply, or stop the turn.")
        if not isinstance(choice, dict) or not choice.get("provider"):
            raise ValueError("Select a provider.")
        if self.data["turn_phase"] == "finalizing":
            raise ValueError("Finish pending log acceptance before changing a role. Select /implementer or /reviewer first.")
        old = self.data["roles"][role]
        if all(old.get(key) == choice.get(key) for key in ("provider", "model", "effort")):
            return False
        before = copy.deepcopy(self.data)
        self.data.setdefault("role_changes", []).append({
            "time": now(), "role": role, "turn_number": self.data["turn_number"],
            "from": copy.deepcopy(old), "to": copy.deepcopy(choice),
            "previous_session_id": self.data["provider_sessions"][role]})
        self.data["roles"][role] = copy.deepcopy(choice)
        self.data["provider_sessions"][role] = None
        self.data["session_prompt_sent"][role] = False
        self.data.setdefault("prompted_sessions", {r: None for r in ROLES})[role] = None
        if "task_prompt_sent" in self.data:
            self.data["task_prompt_sent"][role] = False
        self.data.setdefault("resume_error", {r: None for r in ROLES})[role] = None
        pending = self.data.setdefault("replacement_pending", [])
        if role not in pending:
            pending.append(role)
        try:
            self.save()
        except BaseException:
            if not self._saved_as(self.data):
                self.data = before
            raise
        return True

    def reopen(self, text, reviews):
        """Continue a completed conversation with follow-up instructions.

        The accepted logs, sessions, and review count stay. The follow-up gets
        `reviews` more accepted reviews before the review-limit decision. Both
        roles get the text once, on their next turn. No turn starts here.
        """
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Enter the follow-up instructions.")
        if type(reviews) is not int or reviews <= 0:
            raise ValueError("Enter a positive integer.")
        # Another mash process can show the same completed conversation. The
        # lock and a new read of the saved state make sure that only one
        # process continues one completed state.
        fd = os.open(self.directory / "reopen.lock", os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            self._reopen_locked(text, reviews)
        finally:
            # Closing the descriptor releases the lock.
            os.close(fd)

    def _reopen_locked(self, text, reviews):
        saved = Conversation.load(self.directory).data
        if saved["status"] == "completed":
            # The saved file is the record. Use it, also if this copy is the same.
            changed = saved["updated_at"] != self.data["updated_at"]
            self.data = saved
            if changed:
                self.notice("The conversation changed in another mash process. Mash continues from the saved state.")
        d = self.data
        if saved["status"] != "completed":
            if self.data["status"] == "completed":
                raise ValueError("Another mash process continued this conversation. "
                                 "Use /resume in this process to select it after that process stops.")
            raise ValueError("Only a completed conversation can continue. "
                             "Use /resume for an incomplete conversation. An aborted conversation cannot continue.")
        if d["turn_phase"] == "finalizing" or d["pending_review_limit_decision"]:
            raise ValueError("The saved conversation state does not permit a continuation.")
        before = copy.deepcopy(d)
        record = dict(time=now(), turn_number=d["turn_number"], completion_reason=d["completion_reason"],
                      review_count=self.review_count, max_reviews=d["max_reviews"], text=text)
        d.setdefault("reopenings", []).append(record)
        d.setdefault("user_instructions", []).append({"role": "both", "text": text})
        d.update(status="in_progress", completion_reason=None, next_role="implementer",
                 max_reviews=self.review_count + reviews, pending_review_limit_decision=False,
                 reopen_notes={r: text for r in ROLES})
        try:
            self.save()
        except BaseException:
            # A failure can occur after the file replacement, for example in
            # the directory sync. Then the continuation is saved. Keep the
            # copy in memory the same as the saved state.
            if not self._saved_as(d):
                self.data = before
                raise
            try:
                self.event("reopen", **record)
            except OSError:
                pass
            raise
        self.event("reopen", **record)

    def _saved_as(self, data):
        """Return True if conversation.json contains exactly `data`."""
        try:
            saved = json.loads((self.directory / "conversation.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        return saved == json.loads(json.dumps(data))

    def resolve_limit(self, choice, addition=None):
        if choice == "add":
            if type(addition) is not int or addition <= 0:
                raise ValueError("Enter a positive integer.")
            self.set_review_limit(self.data["max_reviews"] + addition)
            return
        elif choice == "accept":
            self.data.update(status="completed", completion_reason="user_accepted_with_blockers", next_role=None)
        elif choice == "abort":
            self.data["status"] = "aborted"
        else:
            raise ValueError("Unknown review-limit choice.")
        self.data["pending_review_limit_decision"] = False
        self.save()


def list_conversations(state_dir, workspace=None, completed=False):
    """List conversations, newest update first.

    With `workspace`, list only the conversations of that workspace: the
    incomplete ones, or the completed ones if `completed` is true.
    """
    out = []
    target_workspace = str(Path(workspace).resolve()) if workspace is not None else None
    for path in Path(state_dir).expanduser().glob("*/conversation.json"):
        try:
            if path.parent.is_symlink():
                continue
            c = Conversation.load(path.parent)
            wanted = c.data["status"] == "completed" if completed else c.incomplete
            if target_workspace is None or (wanted and c.data["workspace"] == target_workspace):
                out.append(c)
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return sorted(out, key=lambda c: c.data["updated_at"], reverse=True)

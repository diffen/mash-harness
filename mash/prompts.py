"""Render the versioned prompt templates without changing user text."""
import json
import re
from importlib.resources import files

ROOT = files("mash").joinpath("templates")
ROLE = ROOT.joinpath("prompts.txt").read_text(encoding="utf-8")
TEXT = ROOT.joinpath("turn-prompts.txt").read_text(encoding="utf-8")
CHAT_TEXT = ROOT.joinpath("chat-prompts.txt").read_text(encoding="utf-8")


def _blocks(text):
    return {m.group(1): m.group(2).split("\n---", 1)[0].strip()
            for m in re.finditer(r"^## ([\w-]+)\n(.*?)(?=^## |\Z)", text, re.M | re.S)}


BLOCKS = _blocks(TEXT)
CHAT_BLOCKS = _blocks(CHAT_TEXT)
# The largest transcript that mash puts in one prompt, in characters.
TRANSCRIPT_LIMIT = 100_000


def role_prompt(role):
    return ROLE.replace("<role>", role)


def _render(parts, values):
    template = re.sub(r"\n{3,}", "\n\n", "\n\n".join(parts))
    # One replacement pass: inserted user text is never template input.
    return re.sub(r"<([\w-]+)>", lambda m: values[m.group(1)], template)


def chat_transcript(c, upto=None, limit=TRANSCRIPT_LIMIT):
    """Return (text, omitted) for the saved chat turns before turn `upto`.

    Mash includes the most recent complete turns that fit in `limit`
    characters. `omitted` is the number of earlier turns that it left out.
    Mash does not invent text for a turn without a saved reply.
    """
    entries = []
    for record in c.chat_records():
        if upto is not None and record["number"] >= upto:
            continue
        outcome = record["outcome"] or "interrupted"
        reply = record["reply"]
        reply_text = "(No reply text is saved.)" if reply is None else reply if reply.strip() else "(The reply had no text.)"
        entries.append(f"### Chat turn {record['number']:03d} ({outcome})\n\nUser message:\n\n{record['message']}"
                       f"\n\nAgent reply:\n\n{reply_text}")
    kept, size = [], 0
    for entry in reversed(entries):
        if size + len(entry) + 2 > limit:
            break
        kept.insert(0, entry)
        size += len(entry) + 2
    return "\n\n".join(kept), len(entries) - len(kept)


def _omitted_text(omitted):
    if not omitted:
        return ""
    return f"The transcript does not include the {omitted} oldest turn{'s' if omitted != 1 else ''} because of its size limit."


def chat_prompt(c, message, *, new_session, number):
    """Return the prompt of one chat turn.

    `new_session` is true when the provider session has not received the
    `chat-role` prompt. A new session of a chat with earlier turns also gets
    the saved transcript.
    """
    d = c.data
    values = {"workspace-path": d["workspace"], "message": message,
              "ask-user-history": json.dumps(d["ask_user_history"], ensure_ascii=False, indent=2)}
    parts = []
    if new_session:
        parts.append(CHAT_BLOCKS["chat-role"])
        transcript, omitted = chat_transcript(c, upto=number)
        if transcript or omitted:
            values.update({"chat-transcript": transcript, "omitted-turns": _omitted_text(omitted)})
            parts.append(CHAT_BLOCKS["chat-new-session"])
        if "implementer" in d.get("replacement_pending", []):
            parts.append(CHAT_BLOCKS["chat-role-change"])
        if d["ask_user_history"]:
            parts.append(BLOCKS["ask-user-history"])
    if d.get("chat_continue_pending"):
        parts.append(CHAT_BLOCKS["chat-continue-after-interrupt"])
    if not parts:
        # A follow-up message in a live session is the user text alone.
        return message
    parts.append(CHAT_BLOCKS["chat-message"])
    return _render(parts, values)


def chat_task_text(c):
    """Return the `<task>` text of a conversation that started as a chat."""
    lines = ["This task started as a chat between the user and one agent. The user messages were:"]
    for record in c.chat_records():
        lines.append(f"Message {record['number']:03d}:\n\n{record['message']}")
    conversions = c.data.get("conversions") or []
    text = conversions[-1].get("text") if conversions else ""
    lines.append("Review instructions:\n\n" + (text or "Check the result of the chat."))
    return "\n\n".join(lines)


def previous_context(d):
    role, outcome = d["previous_role"], d["previous_outcome"]
    if not role:
        return "No agent turn has run yet."
    return {
        "accepted": f"The previous {role} turn was accepted.",
        "interrupted": f"The previous {role} turn was interrupted. Mash did not accept its log. The workspace may contain partial changes.",
        "failed": f"The previous {role} turn failed. Mash did not accept its log. The workspace may contain partial changes.",
        "invalid_log": f"The previous {role} attempt ended, but its log failed validation. Mash did not accept that turn.",
    }[outcome]


def reopen_context(d):
    """Fixed text for how the conversation ended before the latest reopen."""
    records = d.get("reopenings") or []
    if not records:
        return ""
    return {"reviewer_approved": "The reviewer reported no blocking issue.",
            "user_accepted_with_blockers": "The user accepted the result with blockers.",
            }.get(records[-1].get("completion_reason"), "")


def turn_prompt(c, block, *, follow_up="", continuation=False, replacement=False, validation_error="",
                new_session=False):
    d = c.data
    role = d["current_role"]
    task = chat_task_text(c) if c.chat_origin else d["task"]
    values = {"task": task, "workspace-path": d["workspace"], "role": role,
              "assigned-log-path": d["assigned_log_path"], "previous-turn-context": previous_context(d),
              "validation-error": validation_error, "user-follow-up": follow_up,
              "clarify-note": d["clarify_notes"][role] or "",
              "reopen-note": d.get("reopen_notes", {}).get(role) or "",
              "reopen-context": reopen_context(d),
              "ask-user-history": json.dumps(d["ask_user_history"], ensure_ascii=False, indent=2)}
    paths = BLOCKS["log-paths"]
    for r, name in (("implementer", "implementation"), ("reviewer", "review")):
        value = c.input_log_path(r)
        key = f"latest-{name}-log-path"
        values[key] = value or ""
        if value is None:
            required = {"reviewer": "implementer", "implementer-after-review": "reviewer"}
            if required.get(block) == r:
                raise ValueError(
                    f"Cannot start the automatic {role} turn: no accepted {name} log is available. "
                    f"Mash sent no turn prompt. Use /{r} to run that role manually, then continue.")
            paths = paths.replace(f"Latest accepted {name} log: `<{key}>`",
                                  f"Latest accepted {name} log: None yet.")
    parts = []
    if role in d.get("exchange_migration_pending", []):
        parts.append("Mash moved protocol logs to the workspace exchange and started a new provider session. Use the new paths below. Read both accepted logs when present before continuing; private session context is not available.")
    if replacement:
        parts.append(BLOCKS["new-session-preamble"])
        if role in d.get("replacement_pending", []):
            parts.append("The user changed the provider, model, or effort for this role. "
                         "The role responsibilities are unchanged. Private context from the previous session is not available.")
        instructions = [item["text"] for item in d.get("user_instructions", [])
                        if item.get("role") in (role, "both")]
        if instructions:
            values["saved-user-instructions"] = json.dumps(instructions, ensure_ascii=False, indent=2)
            parts.append("Saved user instructions, oldest first (later instructions take precedence):\n\n<saved-user-instructions>")
    if role in d["resume_pending"]:
        parts.append(BLOCKS["resume-preamble"])
    parts.append(paths)
    if continuation:
        parts.append(BLOCKS["continue-after-interrupt"])
    if role == "implementer" and d.get("review_handoff_pending"):
        # The chat session got only the chat instructions. Repeat the
        # handoff until mash accepts an implementation log.
        if new_session:
            transcript, omitted = chat_transcript(c)
            values.update({"chat-transcript": transcript, "omitted-turns": _omitted_text(omitted)})
            parts.append(BLOCKS["chat-transcript"])
        if block == "first-implementer":
            block = "chat-to-review"
        else:
            parts.append(BLOCKS["chat-to-review"])
    selected = BLOCKS[block]
    notes = []
    if values["reopen-note"]:
        notes.append(BLOCKS["reopen-note"])
    if values["clarify-note"]:
        notes.append(BLOCKS["clarify-note"])
    if follow_up:
        notes.append(BLOCKS["user-follow-up"])
    if block.startswith("manual-"):
        selected = selected.replace("Inspect the current workspace", "\n\n".join(notes) + "\n\nInspect the current workspace", 1)
    else:
        parts.extend(notes)
    parts.append(selected)
    if d["roles"][role]["provider"] == "antigravity":
        parts.append("The assigned log file already exists. To write `<assigned-log-path>` with Antigravity's `write_file` tool, set `Overwrite` to `true`.")
    if d["ask_user_history"]:
        parts.append(BLOCKS["ask-user-history"])
    return _render(parts, values)

"""Render the versioned prompt templates without changing user text."""
import json
import re
from importlib.resources import files

from .review_ids import next_finding_ids

ROOT = files("mash").joinpath("templates")
ROLE = ROOT.joinpath("prompts.txt").read_text(encoding="utf-8")
TEXT = ROOT.joinpath("turn-prompts.txt").read_text(encoding="utf-8")
CHAT_TEXT = ROOT.joinpath("chat-prompts.txt").read_text(encoding="utf-8")


def _blocks(text):
    return {m.group(1): m.group(2).split("\n---", 1)[0].strip()
            for m in re.finditer(r"^## ([\w-]+)\n(.*?)(?=^## |\Z)", text, re.M | re.S)}


BLOCKS = _blocks(TEXT)
CHAT_BLOCKS = _blocks(CHAT_TEXT)
BRAINSTORM_BLOCKS = _blocks(ROOT.joinpath("brainstorm-prompts.txt").read_text(encoding="utf-8"))
# The largest transcript that mash puts in one prompt, in characters.
TRANSCRIPT_LIMIT = 100_000


def role_prompt(role):
    return ROLE.replace("<role>", role)


def _render(parts, values):
    template = re.sub(r"\n{3,}", "\n\n", "\n\n".join(parts))
    # One replacement pass: inserted user text is never template input.
    return re.sub(r"<([\w-]+)>", lambda m: values[m.group(1)], template)


def _chat_input(record):
    parts = [record["message"]]
    for steer in record.get("steers", []):
        if steer["status"] == "applied":
            parts.append(f"Mid-turn user message {steer['index']}:\n\n{steer['text']}")
    return "\n\n".join(parts)


def _select_chat_transcript(c, *, start_number=1, upto=None, records=None, limit=TRANSCRIPT_LIMIT):
    """Return (text, omitted, kept_turn_numbers) for saved chat turns in [start_number, upto) or `records`.

    Mash includes the most recent complete turns that fit in `limit`
    characters. `omitted` is the number of earlier turns that it left out.
    Mash does not invent text for a turn without a saved reply.
    """
    entries = []
    source = c.chat_records() if records is None else records
    for record in source:
        if records is None:
            if record["number"] < start_number:
                continue
            if upto is not None and record["number"] >= upto:
                continue
        outcome = record["outcome"] or "interrupted"
        reply = record["reply"]
        reply_text = "(No reply text is saved.)" if reply is None else reply if reply.strip() else "(The reply had no text.)"
        entries.append((
            record["number"],
            f"### Chat turn {record['number']:03d} ({outcome})\n\nUser message:\n\n{_chat_input(record)}"
            f"\n\nAgent reply:\n\n{reply_text}",
        ))
    kept_entries, kept_nums, size = [], [], 0
    for num, entry in reversed(entries):
        if size + len(entry) + 2 > limit:
            break
        kept_entries.insert(0, entry)
        kept_nums.insert(0, num)
        size += len(entry) + 2
    return "\n\n".join(kept_entries), len(entries) - len(kept_entries), kept_nums


def chat_transcript(c, *, start_number=1, upto=None, records=None, limit=TRANSCRIPT_LIMIT):
    """Return (text, omitted) for the saved chat turns in [start_number, upto) or `records`."""
    text, omitted, _ = _select_chat_transcript(
        c, start_number=start_number, upto=upto, records=records, limit=limit,
    )
    return text, omitted


def _chat_turn_delivered(turn, current_session_id):
    """Return True only when `current_session_id` is known to have received `turn`."""
    if not current_session_id:
        return False
    if current_session_id in (turn.get("delivered_to_sessions") or ()):
        return True
    if "delivered_session_id" in turn:
        return turn["delivered_session_id"] == current_session_id
    return turn.get("outcome") == "replied"


def chat_user_messages(c, *, start_number=1, upto=None, limit=TRANSCRIPT_LIMIT):
    """Return (text, omitted) for user messages only in [start_number, upto).

    Agent replies are omitted so that the reviewer verifies the result independently.
    """
    entries = []
    for record in c.chat_records():
        if record["number"] < start_number:
            continue
        if upto is not None and record["number"] >= upto:
            continue
        entries.append(f"Message {record['number']:03d}:\n\n{_chat_input(record)}")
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


def _latest_task_to_chat(d):
    transitions = d.get("mode_transitions") or []
    return next((t for t in reversed(transitions) if t.get("kind") == "task_to_chat"), None)


def task_outcome_context(d):
    """Fixed text describing the task state before the latest task-to-chat switch."""
    t = _latest_task_to_chat(d)
    if not t:
        return "Before this switch, the task was paused before completion."
    status = t.get("previous_status")
    reason = t.get("previous_completion_reason")
    if status == "completed" and reason == "reviewer_approved":
        return "Before this switch, the task was complete: the reviewer reported no blocking issue."
    if status == "completed" and reason == "user_accepted_with_blockers":
        return "Before this switch, the task was complete: the user accepted the result with blockers."
    if status == "interrupted":
        return "Before this switch, the task stopped before completion."
    return "Before this switch, the task was paused in progress before completion."


def interruption_context(d):
    """Fixed text describing an interruption or turn-0 startup failure before task-to-chat."""
    t = _latest_task_to_chat(d)
    prev_role = t.get("previous_role") if t else None
    if prev_role in ("implementer", "reviewer"):
        return (f"The previous {prev_role} turn did not complete before the switch to chat mode. "
                "Mash did not accept its log. The workspace can contain partial changes or temporary "
                "validation files. Inspect the current workspace before you answer or change files.")
    return "Provider startup failed before the first task turn ran. No task turn has run yet."


def _fill_accepted_log_paths(c, template, values):
    for r, name in (("implementer", "implementation"), ("reviewer", "review")):
        value = c.input_log_path(r)
        key = f"latest-{name}-log-path"
        values[key] = value or ""
        if value is None:
            template = template.replace(f"Latest accepted {name} log: `<{key}>`",
                                        f"Latest accepted {name} log: None yet.")
    return template


def _prompt_ask_user_history(history):
    """Project ask_user_history to prompt-safe fields without GUI-only metadata."""
    cleaned = []
    for item in history or []:
        if isinstance(item, dict):
            cleaned.append({k: v for k, v in item.items() if k in {"role", "questions", "answers"}})
        else:
            cleaned.append(item)
    return json.dumps(cleaned, ensure_ascii=False, indent=2)


def _task_messages(d, parts, values):
    applied = [entry["text"] for entry in d.get("task_steers", []) if entry["status"] == "applied"]
    if applied:
        values["task-messages"] = json.dumps(applied, ensure_ascii=False, indent=2)
        parts.append("User instructions sent during task turns, oldest first. "
                     "They apply to both roles. Later instructions take precedence.\n\n<task-messages>")


def chat_prompt_details(c, message, *, new_session, number, limit=None):
    """Return (prompt, included_turn_numbers) for one chat turn.

    `new_session` is true when the provider session has not received the
    initial chat prompt. A new session of a chat with earlier turns also gets
    the saved transcript. `included_turn_numbers` lists the earlier chat turns
    included in that startup transcript (empty when `new_session` is false).
    """
    d = c.data
    values = {"workspace-path": d["workspace"], "message": message,
              "ask-user-history": _prompt_ask_user_history(d["ask_user_history"])}
    parts = []
    included_turns = []
    reopen_note = (d.get("reopen_notes") or {}).get("implementer")
    clarify_note = (d.get("clarify_notes") or {}).get("implementer")
    task_derived = c.has_task_to_chat or not c.chat_origin
    if new_session:
        parts.append(CHAT_BLOCKS["chat-role"])
        if task_derived:
            values["task"] = chat_task_text(c) if c.chat_origin else d["task"]
            values["task-outcome-context"] = task_outcome_context(d)
            parts.append(_fill_accepted_log_paths(c, CHAT_BLOCKS["chat-task-context"], values))
            instructions = [item["text"] for item in d.get("user_instructions", [])
                            if item.get("role") in ("implementer", "both")]
            if instructions:
                values["saved-user-instructions"] = json.dumps(instructions, ensure_ascii=False, indent=2)
                parts.append("Saved user instructions, oldest first (later instructions take precedence):\n\n<saved-user-instructions>")
            if d.get("chat_handoff_interrupted"):
                values["interruption-context"] = interruption_context(d)
                parts.append(CHAT_BLOCKS["task-to-chat-after-interrupt"])
        if reopen_note:
            values["reopen-note"] = reopen_note
            values["reopen-context"] = reopen_context(d)
            parts.append(BLOCKS["reopen-note"])
        if clarify_note:
            values["clarify-note"] = clarify_note
            parts.append(BLOCKS["clarify-note"])
        transcript, omitted, included_turns = _select_chat_transcript(
            c, upto=number, limit=TRANSCRIPT_LIMIT if limit is None else limit,
        )
        if transcript or omitted:
            values.update({"chat-transcript": transcript, "omitted-turns": _omitted_text(omitted)})
            parts.append(CHAT_BLOCKS["chat-new-session"])
        if d["ask_user_history"]:
            parts.append(BLOCKS["ask-user-history"])
    else:
        if d.get("chat_handoff_pending"):
            values["task-outcome-context"] = task_outcome_context(d)
            parts.append(_fill_accepted_log_paths(c, CHAT_BLOCKS["task-to-chat"], values))
            if d.get("chat_handoff_interrupted"):
                values["interruption-context"] = interruption_context(d)
                parts.append(CHAT_BLOCKS["task-to-chat-after-interrupt"])
            if d["ask_user_history"]:
                parts.append(BLOCKS["ask-user-history"])
        if reopen_note:
            values["reopen-note"] = reopen_note
            values["reopen-context"] = reopen_context(d)
            parts.append(BLOCKS["reopen-note"])
        if clarify_note:
            values["clarify-note"] = clarify_note
            parts.append(BLOCKS["clarify-note"])
    if task_derived and (new_session or d.get("chat_handoff_pending")):
        _task_messages(d, parts, values)
    if d.get("chat_continue_pending"):
        parts.append(CHAT_BLOCKS["chat-continue-after-interrupt"])
    if not parts:
        # A follow-up message in a live session is the user text alone.
        return message, included_turns
    parts.append(CHAT_BLOCKS["chat-message"])
    return _render(parts, values), included_turns


def chat_prompt(c, message, *, new_session, number):
    """Return the prompt of one chat turn."""
    prompt, _ = chat_prompt_details(c, message, new_session=new_session, number=number)
    return prompt


def chat_task_text(c):
    """Return the `<task>` text of a conversation that started as a chat."""
    lines = ["This task started as a chat between the user and one agent. The user messages were:"]
    conversions = c.data.get("conversions") or []
    limit_turns = conversions[0]["chat_turns"] if conversions else None
    for record in c.chat_records():
        if limit_turns is not None and record["number"] > limit_turns:
            break
        lines.append(f"Message {record['number']:03d}:\n\n{_chat_input(record)}")
    text = conversions[0].get("text") if conversions else ""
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
              "ask-user-history": _prompt_ask_user_history(d["ask_user_history"])}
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
    reinstate_ids = (d.get("reinstate_pending") or {}).get(role) or []
    if role in d.get("exchange_migration_pending", []):
        parts.append("Mash moved protocol logs to the workspace exchange and started a new provider session. "
                     "Private session context is not available. Use the new paths below. "
                     "For a review, first determine the expected behavior from the task and the project. "
                     "Read both accepted logs when present before continuing.")
    if new_session and (replacement or reinstate_ids):
        parts.append(BLOCKS["new-session-preamble"])
        if role in d.get("replacement_pending", []):
            parts.append("The user changed the provider, model, or effort for this role. "
                         "The role responsibilities are unchanged. Private context from the previous session is not available.")
        instructions = [item["text"] for item in d.get("user_instructions", [])
                        if item.get("role") in (role, "both")]
        if instructions and replacement:
            values["saved-user-instructions"] = json.dumps(instructions, ensure_ascii=False, indent=2)
            parts.append("Saved user instructions, oldest first (later instructions take precedence):\n\n<saved-user-instructions>")
    if role in d["resume_pending"]:
        parts.append(BLOCKS["resume-preamble"])
    parts.append(paths)
    if continuation:
        parts.append(BLOCKS["continue-after-interrupt"])
    if role == "reviewer":
        blocker, note, complete = next_finding_ids(c)
        values.update({"next-blocker": blocker, "next-note": note})
        if block in ("reviewer", "manual-reviewer"):
            values["review-actions"] = BLOCKS["review-actions"]
        parts.append(BLOCKS["finding-reviewer"])
        if not complete:
            parts.append(BLOCKS["finding-scan-warning"])
    elif any(turn["role"] == "reviewer" for turn in d["accepted_turns"]):
        parts.append(BLOCKS["finding-implementer"])
    reviewer_chat_block = False
    if reinstate_ids:
        start_chat = (d.get("chat_handed_off_through") or {}).get(role, 0) + 1
        unaccepted_chat = [t for t in c.chat_records() if t["number"] >= start_chat]
        by_num = {t["number"]: t for t in (d.get("mode_transitions") or [])}
        pending_instructions = [by_num[n]["text"] for n in reinstate_ids
                                if n in by_num and by_num[n].get("text")]
        if (role == "implementer" and c.chat_origin and d.get("conversions")
                and not any(t.get("role") == "implementer" for t in d.get("accepted_turns") or [])):
            initial_text = (d["conversions"][0].get("text") or "").strip()
            if initial_text:
                pending_instructions = [initial_text, *pending_instructions]
        if role == "implementer":
            if new_session and unaccepted_chat:
                transcript, omitted = chat_transcript(c, start_number=start_chat)
                if transcript or omitted:
                    values.update({"chat-transcript": transcript, "omitted-turns": _omitted_text(omitted)})
                    parts.append(BLOCKS["chat-transcript"])
            elif unaccepted_chat:
                cur_sid = d["provider_sessions"].get("implementer")
                undelivered = [t for t in unaccepted_chat if not _chat_turn_delivered(t, cur_sid)]
                if undelivered:
                    transcript, omitted = chat_transcript(c, records=undelivered)
                    if transcript or omitted:
                        values.update({"chat-transcript": transcript, "omitted-turns": _omitted_text(omitted)})
                        parts.append(BLOCKS["undelivered-chat-transcript"])
            if block == "first-implementer":
                if pending_instructions:
                    values["reinstate-instructions"] = "\n\n".join(pending_instructions)
                    parts.append(BLOCKS["reinstate-instructions"])
                block = "reinstate-implementer"
            else:
                parts.append(BLOCKS["reinstate-implementer-context"])
                if pending_instructions:
                    values["reinstate-instructions"] = "\n\n".join(pending_instructions)
                    parts.append(BLOCKS["reinstate-instructions"])
        elif role == "reviewer":
            if pending_instructions:
                values["reinstate-instructions"] = "\n\n".join(pending_instructions)
                parts.append(BLOCKS["reinstate-instructions"])
            if unaccepted_chat:
                user_msgs, omitted = chat_user_messages(c, start_number=start_chat)
                if user_msgs or omitted:
                    if omitted:
                        user_msgs = _omitted_text(omitted) + ("\n\n" + user_msgs if user_msgs else "")
                    values["chat-user-messages"] = user_msgs
                    reviewer_chat_block = True
    elif role == "implementer" and d.get("review_handoff_pending"):
        # The chat session got only the chat instructions. Repeat the
        # handoff until mash accepts an implementation log.
        if new_session:
            transcript, omitted = chat_transcript(c)
            values.update({"chat-transcript": transcript, "omitted-turns": _omitted_text(omitted)})
            parts.append(BLOCKS["chat-transcript"])
        else:
            cur_sid = d["provider_sessions"].get("implementer")
            undelivered = [t for t in c.chat_records() if not _chat_turn_delivered(t, cur_sid)]
            if undelivered:
                transcript, omitted = chat_transcript(c, records=undelivered)
                if transcript or omitted:
                    values.update({"chat-transcript": transcript, "omitted-turns": _omitted_text(omitted)})
                    parts.append(BLOCKS["undelivered-chat-transcript"])
        if block == "first-implementer":
            block = "chat-to-review"
        else:
            parts.append(BLOCKS["chat-to-review"])
    _task_messages(d, parts, values)
    selected = BLOCKS[block]
    notes = []
    if values["reopen-note"]:
        notes.append(BLOCKS["reopen-note"])
    if values["clarify-note"]:
        notes.append(BLOCKS["clarify-note"])
    if follow_up:
        notes.append(BLOCKS["user-follow-up"])
    if block.startswith("manual-"):
        if notes:
            selected = selected.replace("Inspect the current workspace", "\n\n".join(notes) + "\n\nInspect the current workspace", 1)
    else:
        parts.extend(notes)
    if reviewer_chat_block:
        parts.append(BLOCKS["reinstate-reviewer"])
    parts.append(selected)
    if d["roles"][role]["provider"] == "antigravity":
        parts.append("The assigned log file already exists. To write `<assigned-log-path>` with Antigravity's `write_file` tool, set `Overwrite` to `true`.")
    if d["roles"][role]["provider"] == "opencode":
        parts.append("With OpenCode, write `<assigned-log-path>` with the `write` tool, or with one `patch` that adds or updates only that file "
                     "and names it with this exact absolute path. Mash approves only these log writes automatically. "
                     "An `edit` call, a relative patch path, or another patch can wait for a user approval.")
    if d["ask_user_history"]:
        parts.append(BLOCKS["ask-user-history"])
    return _render(parts, values)

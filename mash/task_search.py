"""Search saved tasks and chats within one project workspace."""
from __future__ import annotations

import json
import math
import re
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from .gui_worker import JOURNAL
from .state import ConversationTurnNumbers, list_conversations
from .ui import safe_text

DEFAULT_SOURCES = (
    "task",
    "follow_ups",
    "agent_responses",
    "implementer_logs",
    "reviewer_logs",
    "questions_answers",
)
ALL_SOURCES = (
    "task",
    "follow_ups",
    "agent_responses",
    "implementer_logs",
    "reviewer_logs",
    "questions_answers",
    "reasoning",
)
SOURCE_ORDER = {name: index for index, name in enumerate(ALL_SOURCES)}
SOURCE_WEIGHTS = {
    "name": 12.0,  # Internal segment only. The task preference controls both.
    "task": 10.0,
    "follow_ups": 6.0,
    "questions_answers": 5.0,
    "implementer_logs": 4.5,
    "reviewer_logs": 4.5,
    "agent_responses": 3.0,
    "reasoning": 1.5,
}

DEFAULT_LIMIT = 50
MAX_LIMIT = 200
MAX_SNIPPETS = 3
SNIPPET_MAX_CHARS = 220
SNIPPET_CONTEXT = 70

_WHITESPACE_RE = re.compile(r"\s+")
_WORD_CHAR_RE = re.compile(r"\w")


@dataclass(frozen=True)
class Segment:
    source: str
    label: str
    text: str
    turn_number: int | None = None
    anchor: str | None = None
    sort_order: int = 0


def parse_query(query: str) -> list[str]:
    """Parse a search query into deduplicated case-insensitive terms.

    Whitespace separates terms. Double quotes keep an exact phrase together.
    An unclosed quote uses the remaining text as one phrase, so typing never fails.
    """
    if not isinstance(query, str):
        return []
    terms: list[str] = []
    seen: set[str] = set()
    n = len(query)
    i = 0

    def add(raw: str) -> None:
        cleaned = _WHITESPACE_RE.sub(" ", raw).strip()
        if not cleaned:
            return
        key = cleaned.casefold()
        if key not in seen:
            seen.add(key)
            terms.append(cleaned)

    while i < n:
        while i < n and query[i].isspace():
            i += 1
        if i >= n:
            break
        if query[i] == '"':
            i += 1
            buf: list[str] = []
            while i < n:
                ch = query[i]
                if ch == "\\" and i + 1 < n and query[i + 1] in ('"', "\\"):
                    buf.append(query[i + 1])
                    i += 2
                    continue
                if ch == '"':
                    i += 1
                    break
                buf.append(ch)
                i += 1
            add("".join(buf))
        else:
            start = i
            while i < n and not query[i].isspace() and query[i] != '"':
                i += 1
            add(query[start:i])
    return terms


def _compact(text: str) -> str:
    return _WHITESPACE_RE.sub(" ", safe_text(text)).strip()


def _format_answer(value) -> str:
    """Convert one recorded ask-user answer value into readable text."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        parts = [_format_answer(item) for item in value]
        return ", ".join(part for part in parts if part)
    if isinstance(value, dict):
        parts = []
        for key, item in value.items():
            formatted = _format_answer(item)
            if not formatted:
                continue
            if key in {"answers", "selected", "value", "text"}:
                parts.append(formatted)
            else:
                parts.append(f"{key}: {formatted}")
        return "; ".join(parts)
    return str(value).strip()


def _role_title(role: str | None) -> str:
    if role == "implementer":
        return "Implementer"
    if role == "reviewer":
        return "Reviewer"
    return "Agent"


def _journal_segments(conversation, numbers: ConversationTurnNumbers, want_agent: bool,
                      want_reasoning: bool) -> tuple[list[Segment], set[int]]:
    """Read Agent and Reasoning stream blocks from gui-events.ndjson.

    Skips tool activity, tool output, permission requests, and debug lines without
    decoding them as JSON.
    """
    journal = conversation.directory / JOURNAL
    if not (want_agent or want_reasoning) or not journal.exists():
        return [], set()

    segments: list[Segment] = []
    seen_chat_agent_turns: set[int] = set()
    current_turn: tuple[int | None, str | None, bool] | None = None

    try:
        with journal.open(encoding="utf-8", errors="replace") as f:
            for line in f:
                if '"stream"' not in line and '"turn"' not in line:
                    continue
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                etype = event.get("type")
                if etype == "turn":
                    num = event.get("number")
                    current_turn = (num if type(num) is int else None, event.get("role"), bool(event.get("chat")))
                    continue
                if etype != "stream":
                    continue
                kind = event.get("kind")
                if kind == "Agent":
                    if not want_agent:
                        continue
                    source = "agent_responses"
                elif kind == "Reasoning":
                    if not want_reasoning:
                        continue
                    source = "reasoning"
                else:
                    continue
                text = _compact(event.get("text") or "")
                if not text:
                    continue
                role = event.get("role")
                turn_number: int | None = None
                anchor: str | None = None
                if current_turn is not None:
                    cnum, crole, is_chat = current_turn
                    rlabel = _role_title(role if isinstance(role, str) else crole)
                    if is_chat:
                        turn_number = cnum
                        anchor = f"chat-turn-{cnum}" if cnum is not None else None
                        if cnum is not None and source == "agent_responses":
                            seen_chat_agent_turns.add(cnum)
                        base = f"Chat turn {numbers.chat.get(cnum, cnum)}" if cnum is not None else "Chat"
                        label = base if source == "agent_responses" else f"{base} · Reasoning"
                    else:
                        turn_number = cnum
                        anchor = f"turn-{cnum}" if cnum is not None else None
                        base = f"Turn {numbers.task(cnum)} · {rlabel}" if cnum is not None else rlabel
                        label = base if source == "agent_responses" else f"{base} reasoning"
                else:
                    rlabel = _role_title(role if isinstance(role, str) else None)
                    label = f"{rlabel} response" if source == "agent_responses" else f"{rlabel} reasoning"
                segments.append(Segment(source=source, label=label, text=text, turn_number=turn_number, anchor=anchor))
    except OSError:
        return [], set()

    return segments, seen_chat_agent_turns


def extract_segments(conversation, sources: set[str]) -> list[Segment]:
    """Collect normalized searchable text segments for one conversation."""
    d = conversation.data
    numbers = ConversationTurnNumbers(d)
    segments: list[Segment] = []

    task_text = _compact(d.get("task") or "")
    if "task" in sources and (name := conversation.name_fields()["name"]):
        segments.append(Segment(source="name", label="Conversation name", text=_compact(name)))
    if "task" in sources and task_text:
        label = "First chat message" if conversation.chat_origin else "Task description"
        segments.append(Segment(source="task", label=label, text=task_text))

    if d.get("brainstorm"):
        from .brainstorm import display_text
        for item in d["brainstorm"]["entries"][1:]:
            if item["kind"] in ("question", "answer"):
                source = "questions_answers"
            else:
                source = "follow_ups" if item["name"] == "User" else "agent_responses"
            if source in sources:
                segments.append(Segment(source=source, label=item["name"], text=_compact(display_text(item))))
    chat_records = None
    if ("follow_ups" in sources or "agent_responses" in sources) and d.get("chat_turns"):
        chat_records = conversation.chat_records()

    if "follow_ups" in sources:
        # Reopenings and reviewer additions also append to user_instructions;
        # track their texts so each instruction is searched once.
        consumed: Counter[str] = Counter()
        for idx, rec in enumerate(d.get("reopenings") or [], 1):
            if not isinstance(rec, dict):
                continue
            text = _compact(rec.get("text") or "")
            if not text:
                continue
            consumed[text] += 1
            tnum = rec.get("turn_number")
            segments.append(
                Segment(
                    source="follow_ups",
                    label=f"Follow-up {idx}",
                    text=text,
                    turn_number=tnum if type(tnum) is int else None,
                    anchor=f"followup-{idx}",
                )
            )
        for rec in d.get("conversions") or []:
            if not isinstance(rec, dict):
                continue
            text = _compact(rec.get("text") or "")
            if not text:
                continue
            consumed[text] += 1
            segments.append(Segment(source="follow_ups", label="Reviewer instructions", text=text))
        for rec in d.get("mode_transitions") or []:
            if not isinstance(rec, dict) or rec.get("kind") != "chat_to_task":
                continue
            text = _compact(rec.get("text") or "")
            if not text:
                continue
            consumed[text] += 1
            tnum = rec.get("after_turn_number")
            segments.append(
                Segment(
                    source="follow_ups",
                    label="Reviewer instructions",
                    text=text,
                    turn_number=tnum if type(tnum) is int else None,
                )
            )
        for entry in d.get("task_steers", []):
            if entry["status"] != "applied":
                continue
            text = _compact(entry["text"])
            if not text:
                continue
            number = entry["number"]
            segments.append(Segment(source="follow_ups", label=f"Task message to {entry['task_role']}",
                                    text=text, turn_number=number, anchor=f"turn-{number}"))
        for item in d.get("user_instructions") or []:
            if not isinstance(item, dict):
                continue
            text = _compact(item.get("text") or "")
            if not text:
                continue
            if consumed[text] > 0:
                consumed[text] -= 1
                continue
            role = item.get("role")
            if role == "both":
                label = "Clarification"
            elif role in ("implementer", "reviewer"):
                label = f"Instruction ({role})"
            else:
                label = "Follow-up instruction"
            segments.append(Segment(source="follow_ups", label=label, text=text))
        if chat_records:
            for rec in chat_records:
                num = rec.get("number")
                for steer in rec.get("steers", []):
                    if steer["status"] == "applied":
                        segments.append(Segment(source="follow_ups", label=f"Chat message {numbers.chat[num]} (mid-turn)",
                                                text=_compact(steer["text"]), turn_number=num,
                                                anchor=f"chat-turn-{num}"))
                msg = _compact(rec.get("message") or "")
                if not msg:
                    continue
                if num == 1 and msg == task_text:
                    continue
                tnum = num if type(num) is int else None
                segments.append(
                    Segment(
                        source="follow_ups",
                        label=f"Chat message {numbers.chat[num]}",
                        text=msg,
                        turn_number=tnum,
                        anchor=f"chat-turn-{tnum}" if tnum is not None else None,
                    )
                )

    if "agent_responses" in sources or "reasoning" in sources:
        journal_segs, seen_chat_agent_turns = _journal_segments(
            conversation,
            numbers,
            want_agent="agent_responses" in sources,
            want_reasoning="reasoning" in sources,
        )
        segments.extend(journal_segs)
        if "agent_responses" in sources and chat_records:
            for rec in chat_records:
                num = rec.get("number")
                if num in seen_chat_agent_turns:
                    continue
                reply = _compact(rec.get("reply") or "")
                if reply:
                    tnum = num if type(num) is int else None
                    segments.append(
                        Segment(
                            source="agent_responses",
                            label=f"Chat turn {numbers.chat[num]}",
                            text=reply,
                            turn_number=tnum,
                            anchor=f"chat-turn-{tnum}" if tnum is not None else None,
                        )
                    )

    if "implementer_logs" in sources or "reviewer_logs" in sources:
        accepted = d.get("accepted_turns") or []
        for turn in accepted:
            if not isinstance(turn, dict):
                continue
            role = turn.get("role")
            num = turn.get("turn_number")
            if type(num) is not int:
                continue
            if role == "implementer" and "implementer_logs" in sources:
                source = "implementer_logs"
                label = f"Turn {numbers.task(num)} · Implementer log"
            elif role == "reviewer" and "reviewer_logs" in sources:
                source = "reviewer_logs"
                label = f"Turn {numbers.task(num)} · Reviewer log"
            else:
                continue
            try:
                raw = conversation.log_path(num, role).read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            text = _compact(raw)
            if text:
                segments.append(
                    Segment(
                        source=source,
                        label=label,
                        text=text,
                        turn_number=num,
                        anchor=f"turn-{num}",
                        sort_order=num,
                    )
                )

    if "questions_answers" in sources:
        for rec in d.get("ask_user_history") or []:
            if not isinstance(rec, dict):
                continue
            role = rec.get("role")
            rlabel = _role_title(role if isinstance(role, str) else None)
            questions = rec.get("questions") if isinstance(rec.get("questions"), list) else []
            answers = rec.get("answers") if isinstance(rec.get("answers"), list) else []
            parts: list[str] = []
            for idx, q in enumerate(questions):
                qtext = q.get("question") if isinstance(q, dict) else str(q or "")
                qtext = _compact(str(qtext or ""))
                ans = _compact(_format_answer(answers[idx])) if idx < len(answers) else ""
                if qtext and ans:
                    parts.append(f"Q: {qtext} — A: {ans}")
                elif qtext:
                    parts.append(f"Q: {qtext}")
                elif ans:
                    parts.append(f"A: {ans}")
            for extra in answers[len(questions):]:
                ans = _compact(_format_answer(extra))
                if ans:
                    parts.append(f"A: {ans}")
            text = " · ".join(parts).strip()
            if text:
                segments.append(Segment(source="questions_answers", label=f"Questions & answers · {rlabel}", text=text))

    return segments


def _is_word_boundary(text: str, start: int, end: int) -> bool:
    before_ok = start == 0 or not _WORD_CHAR_RE.match(text[start - 1])
    after_ok = end == len(text) or not _WORD_CHAR_RE.match(text[end])
    return before_ok and after_ok


def _merge_spans(spans: list[tuple[int, int]]) -> list[list[int]]:
    if not spans:
        return []
    ordered = sorted(spans)
    merged: list[list[int]] = [[ordered[0][0], ordered[0][1]]]
    for start, end in ordered[1:]:
        if start <= merged[-1][1]:
            if end > merged[-1][1]:
                merged[-1][1] = end
        else:
            merged.append([start, end])
    return merged


def build_snippet(
    text: str,
    patterns: list[re.Pattern[str]],
    max_chars: int = SNIPPET_MAX_CHARS,
    context: int = SNIPPET_CONTEXT,
) -> tuple[str, list[list[int]]]:
    """Build a short excerpt around the best match cluster with highlight ranges."""
    hits: list[tuple[int, int, int]] = []
    for idx, pat in enumerate(patterns):
        for m in pat.finditer(text):
            if m.end() > m.start():
                hits.append((m.start(), m.end(), idx))
    hits.sort()

    if len(text) <= max_chars:
        return text, _merge_spans([(s, e) for s, e, _ in hits])

    if not hits:
        trimmed = text[: max_chars - 1].rstrip() + "…"
        return trimmed, []

    # Choose the anchor hit whose window captures the most distinct query terms.
    best_anchor = hits[0][0]
    best_distinct = -1
    best_total = -1
    for idx_h, (start, _end, _tidx) in enumerate(hits):
        win_start = max(0, start - context)
        win_end = min(len(text), win_start + max_chars)
        distinct: set[int] = set()
        total = 0
        for s, e, tidx in hits[idx_h:]:
            if s >= win_end:
                break
            if e > win_start:
                distinct.add(tidx)
                total += 1
        # Also include hits slightly before `start` that fall inside `win_start`.
        j = idx_h - 1
        while j >= 0 and hits[j][1] > win_start:
            distinct.add(hits[j][2])
            total += 1
            j -= 1
        if len(distinct) > best_distinct or (len(distinct) == best_distinct and total > best_total):
            best_distinct = len(distinct)
            best_total = total
            best_anchor = start
            if best_distinct == len(patterns):
                break

    win_start = max(0, best_anchor - context)
    win_end = min(len(text), win_start + max_chars)
    if win_end - win_start < max_chars:
        win_start = max(0, win_end - max_chars)

    # Nudge edges to spaces when close so words are not split awkwardly.
    if win_start > 0:
        space = text.find(" ", win_start, min(win_start + 16, best_anchor))
        if space != -1 and space + 1 < best_anchor:
            win_start = space + 1
    if win_end < len(text):
        space = text.rfind(" ", max(win_start + 20, win_end - 16), win_end)
        if space != -1 and space > best_anchor:
            win_end = space

    prefix = "…" if win_start > 0 else ""
    suffix = "…" if win_end < len(text) else ""
    excerpt = prefix + text[win_start:win_end].strip() + suffix

    # Compute exact highlight spans directly on the final excerpt string.
    excerpt_spans: list[tuple[int, int]] = []
    for pat in patterns:
        for m in pat.finditer(excerpt):
            if m.end() > m.start():
                excerpt_spans.append((m.start(), m.end()))
    return excerpt, _merge_spans(excerpt_spans)


def _evaluate_conversation(
    conversation,
    sources: set[str],
    patterns: list[re.Pattern[str]],
    phrase_pattern: re.Pattern[str] | None,
) -> dict | None:
    """Match and score one conversation. Return None if any term is missing."""
    segments = extract_segments(conversation, sources)
    if not segments:
        return None

    term_count = len(patterns)
    matched_terms_global: set[int] = set()
    scored_segments: list[tuple[float, Segment, int, set[int]]] = []

    for seg in segments:
        seg_terms: set[int] = set()
        seg_hits = 0
        boundary_hits = 0
        for idx, pat in enumerate(patterns):
            found = 0
            for m in pat.finditer(seg.text):
                found += 1
                if found <= 5 and _is_word_boundary(seg.text, m.start(), m.end()):
                    boundary_hits += 1
            if found:
                seg_terms.add(idx)
                seg_hits += found
        if not seg_terms:
            continue
        matched_terms_global.update(seg_terms)
        weight = SOURCE_WEIGHTS.get(seg.source, 1.0)
        coverage = len(seg_terms) / term_count
        seg_score = weight * (1.0 + coverage) + min(math.log1p(seg_hits), 2.5) * (weight * 0.2)
        if len(seg_terms) == term_count:
            seg_score += weight * 0.6
        if phrase_pattern is not None and phrase_pattern.search(seg.text):
            seg_score += weight * 0.9
        if boundary_hits:
            seg_score += min(boundary_hits, term_count) * 0.6
        scored_segments.append((seg_score, seg, seg_hits, seg_terms))

    if len(matched_terms_global) < term_count:
        return None

    # Score per source with diminishing returns so cumulative logs do not drown
    # out a direct match in the task description.
    by_source: dict[str, list[float]] = {}
    total_matches = 0
    for seg_score, seg, seg_hits, _seg_terms in scored_segments:
        by_source.setdefault(seg.source, []).append(seg_score)
        total_matches += seg_hits

    total_score = 0.0
    for source_scores in by_source.values():
        source_scores.sort(reverse=True)
        total_score += source_scores[0] + min(sum(source_scores[1:]) * 0.15, source_scores[0] * 0.5)

    # Order candidate snippets: highest score first, preferring newer turns on ties.
    scored_segments.sort(key=lambda item: (-item[0], -item[1].sort_order, SOURCE_ORDER.get(item[1].source, 99)))

    # Pick diverse, non-duplicate snippets (avoid repeating identical excerpts
    # across cumulative implementer logs).
    picked: list[dict] = []
    used_sources: set[str] = set()
    seen_impl_excerpts: set[str] = set()
    remaining: list[tuple[float, Segment, int, set[int]]] = []

    def try_add(item: tuple[float, Segment, int, set[int]]) -> bool:
        _sc, seg, seg_hits, _terms = item
        excerpt, highlights = build_snippet(seg.text, patterns)
        if seg.source == "implementer_logs":
            if excerpt in seen_impl_excerpts:
                return False
            seen_impl_excerpts.add(excerpt)
        picked.append(
            {
                "source": "task" if seg.source == "name" else seg.source,
                "label": seg.label,
                "turn_number": seg.turn_number,
                "anchor": seg.anchor,
                "text": excerpt,
                "highlights": highlights,
                "count": seg_hits,
            }
        )
        return True

    # Preserve both excerpts even when other sources also match.
    if "name" in by_source:
        scored_segments.sort(key=lambda item: item[1].source not in {"name", "task"})

    # First pass: take the top snippet from each distinct source for breadth.
    for item in scored_segments:
        if len(picked) >= MAX_SNIPPETS:
            break
        seg = item[1]
        if seg.source in used_sources:
            remaining.append(item)
            continue
        if try_add(item):
            used_sources.add(seg.source)

    # Second pass: fill remaining slots with next highest-scoring segments.
    for item in remaining:
        if len(picked) >= MAX_SNIPPETS:
            break
        try_add(item)

    public = {"task" if key == "name" else key for key in by_source}
    matched_sources = sorted(public, key=lambda name: SOURCE_ORDER.get(name, 99))
    return {
        "score": round(total_score, 4),
        "total_matches": total_matches,
        "matched_sources": matched_sources,
        "matches": picked,
    }


def search_project_tasks(
    state_dir: Path,
    workspace: str | Path,
    query: str,
    *,
    sources: list[str] | tuple[str, ...] | None = None,
    hidden_ids: set[str] | None = None,
    include_hidden: bool = True,
    limit: int = DEFAULT_LIMIT,
    describe=None,
) -> dict:
    """Search saved conversations in one workspace and return ranked matches."""
    resolved_workspace = str(Path(workspace).expanduser().resolve())
    active_sources = list(DEFAULT_SOURCES) if sources is None else list(dict.fromkeys(sources))
    source_set = set(active_sources)
    terms = parse_query(query)
    hidden_set = set(hidden_ids or ())
    # Include all saved statuses (in_progress, interrupted, completed, aborted),
    # matching conversations.list rather than the CLI /resume incomplete filter.
    conversations = [
        c for c in list_conversations(state_dir)
        if c.data.get("workspace") == resolved_workspace
    ]
    total_conversations = len(conversations)

    if not include_hidden and hidden_set:
        searchable = [c for c in conversations if c.data["id"] not in hidden_set]
        hidden_excluded = total_conversations - len(searchable)
    else:
        searchable = conversations
        hidden_excluded = 0

    if not terms or not source_set:
        return {
            "query": query,
            "terms": terms,
            "sources": active_sources,
            "include_hidden": include_hidden,
            "total_conversations": total_conversations,
            "hidden_excluded": hidden_excluded,
            "total_results": 0,
            "truncated": False,
            "results": [],
        }

    patterns = [re.compile(re.escape(term), re.IGNORECASE) for term in terms]
    raw_phrase = _WHITESPACE_RE.sub(" ", query.replace('"', " ")).strip()
    phrase_pattern = re.compile(re.escape(raw_phrase), re.IGNORECASE) if len(terms) >= 2 and raw_phrase else None

    hits: list[tuple[float, str, dict]] = []
    for conv in searchable:
        evaluated = _evaluate_conversation(conv, source_set, patterns, phrase_pattern)
        if evaluated is None:
            continue
        summary_data = describe(conv) if describe is not None else {"id": conv.data["id"], "task": conv.data["task"], **conv.name_fields()}
        entry = {
            "summary": summary_data,
            "hidden": conv.data["id"] in hidden_set,
            **evaluated,
        }
        hits.append((evaluated["score"], str(conv.data.get("updated_at") or ""), entry))

    hits.sort(key=lambda item: (item[0], item[1]), reverse=True)
    total_results = len(hits)
    effective_limit = max(1, min(limit, MAX_LIMIT))
    truncated = total_results > effective_limit
    results = [entry for _, _, entry in hits[:effective_limit]]

    return {
        "query": query,
        "terms": terms,
        "sources": active_sources,
        "include_hidden": include_hidden,
        "total_conversations": total_conversations,
        "hidden_excluded": hidden_excluded,
        "total_results": total_results,
        "truncated": truncated,
        "results": results,
    }

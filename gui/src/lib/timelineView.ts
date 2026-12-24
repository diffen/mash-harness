// View helpers for task output detail modes (Focused, Compact, Verbose)
// and Q&A history pairing and merging. No runtime DOM imports, so `npm test`
// runs all tests directly in Node.

import type { Entry, Group } from "./merge";
import type { AskUserQuestion, AskUserRecord, ChatSteer, ChatTurn, Defaults, ModeTransition, Role, Summary, TaskOutputMode } from "./types";

export const STEER_LABELS: Record<ChatSteer["status"], string> = {
  queued: "Queued",
  applied: "Delivered mid-turn",
  not_sent: "Not delivered",
  unknown: "Delivery unknown",
};

export const TASK_OUTPUT_MODES: readonly TaskOutputMode[] = ["focused", "compact", "verbose"];

export const OUTPUT_MODE_LABELS: Record<TaskOutputMode, string> = {
  focused: "Focused",
  compact: "Compact",
  verbose: "Verbose",
};

export const OUTPUT_MODE_PREFERENCE_LABELS: Record<TaskOutputMode, string> = {
  focused: "Focused — Responses, accepted logs, and Q&A (actions collapsed)",
  compact: "Compact — Also show one-line tool calls (tool outputs collapsed)",
  verbose: "Verbose — Show tool calls, saved tool output, and folded-output notices inline",
};

export interface QaPairItem {
  header?: string;
  question: string;
  answer: string | null;
}

export interface QaEntry {
  key: number;
  requestId: number;
  // All request IDs absorbed into this card (includes all passes of a provider form).
  requestIds: number[];
  // True when the paired `answered` event carried an explicit `request_id` (current GUI journal format).
  hasExplicitAnswerId?: boolean;
  kind: "questions" | "choose" | "ask";
  role: Role | null;
  provider?: string;
  form?: boolean;
  message?: string;
  items: QaPairItem[];
  questionMeta?: Array<{ options: string[]; multi: boolean }>;
  combinedAnswer: string | null;
  status: "pending" | "answered" | "cancelled" | "declined";
  statusDetail?: "waiting_answer" | "waiting_confirmation" | "stopped_answer" | "stopped_confirmation";
  turnNumber?: number | null;
  chatTurnNumber?: number | null;
  anchor?: string | null;
}

export interface PermissionEntry {
  key: number;
  requestId: number;
  role: Role;
  provider: string;
  request: Extract<Entry, { type: "request"; kind: "permission" }>;
  answeredEntry: AnsweredEntry | null;
  answer: string | null;
  cancelled: boolean;
}

export type ActivityEntry = Extract<Entry, { type: "activity" }>;
export type AnsweredEntry = Extract<Entry, { type: "answered" }>;
export type RequestTimelineEntry = Extract<Entry, { type: "request" }>;

export interface ActionPart {
  kind: "action";
  entry: ActivityEntry;
  outputs: Entry[];
  hasToolOutput: boolean;
}

export type DetailItem =
  | { kind: "entry"; entry: Entry }
  | ActionPart
  | { kind: "permission"; permission: PermissionEntry }
  | { kind: "details"; entries: DetailItem[] };

export type SectionPart =
  | { kind: "entry"; entry: Entry }
  | ActionPart
  | { kind: "qa"; qa: QaEntry }
  | { kind: "details"; entries: DetailItem[] };

export interface ReferenceQaItem {
  id: string;
  role: Role | null;
  kind: "questions" | "choose" | "ask";
  // "journal": linked to a GUI timeline event; "terminal": confirmed terminal-only record;
  // "saved": legacy record whose GUI vs terminal origin is ambiguous (no guessed source label).
  source: "journal" | "terminal" | "saved";
  turnNumber: number | null;
  chatTurnNumber: number | null;
  anchor: string | null;
  message?: string;
  items: QaPairItem[];
  combinedAnswer: string | null;
  status: QaEntry["status"];
  statusDetail?: QaEntry["statusDetail"];
}

export interface ReferenceQaHistory {
  ordered: ReferenceQaItem[];
  decisionsSeparate: ReferenceQaItem[];
  restoredOnly: ReferenceQaItem[];
  // Use the actual card keys for navigation. Ambiguous legacy answers in
  // the reference dialog can have a different ID from their inline card.
  inlineAnswers: Map<number, QaEntry>;
  // Canonical overrides for inline timeline QaCards (e.g., incomplete journal request whose
  // confirmed answer exists in ask_user_history, or legacy option-text normalization).
  canonicalByQaKey: Map<number, QaEntry>;
  totalCount: number;
}

export interface SectionContext {
  turnNumber?: number | null;
  chatTurnNumber?: number | null;
  anchor?: string | null;
  // Set of canonical ask_user_history `request_id` values so confirmed requests with missing
  // journal `answered` events are never collapsed into a following question as validation retries.
  canonicalRequestIds?: ReadonlySet<number>;
  // True when a later turn/section follows or the turn already has an accepted log.
  sectionEnded?: boolean;
  // Live worker pending request ID (`null` when worker is idle/stopped; `undefined` when omitted).
  activeRequestId?: number | null;
  // True while this section's turn is currently running in a live worker.
  running?: boolean;
  // Optional instrumentation counter for verifying O(N) pairing work in tests.
  stats?: { entriesExamined: number };
}

type PairedItem =
  | { kind: "entry"; entry: Entry }
  | { kind: "qa"; qa: QaEntry }
  | { kind: "permission"; permission: PermissionEntry };

const SETUP_NOTE_PREFIXES = [
  "Workspace:",
  "implementer:",
  "reviewer:",
  "Review limit:",
  "Accepted reviews:",
  "Saved conversation:",
  "Saved chat:",
  "Warning: YOLO",
  "Warning: Yolo", // Earlier saved timelines.
  "Permission prompts:",
  "Role settings",
];

const PLUMBING_NOTE_PREFIXES = [
  "Warning: YOLO approves",
  "Warning: Yolo approves",
  "Permission prompts: on",
];

export function isSetupNote(text: string): boolean {
  const trimmed = text.trimStart();
  return SETUP_NOTE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function isPlumbingNote(text: string): boolean {
  const trimmed = text.trimStart();
  if (PLUMBING_NOTE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return true;
  if (/^Cancel the (?:implementer|reviewer) turn\./.test(trimmed)) return true;
  if (/^The next (?:implementer|reviewer) turn will use a new Grok session to clear saved approvals\./.test(trimmed)) return true;
  return false;
}

export function isFoldedOutputNotice(text: string): boolean {
  return text.startsWith("Output folded.");
}

export function resolveOutputMode(
  defaults: Pick<Defaults, "task_output_mode"> | null | undefined,
  overrides: Record<string, TaskOutputMode>,
  conversationId: string,
): TaskOutputMode {
  const override = overrides[conversationId];
  if (override && TASK_OUTPUT_MODES.includes(override)) return override;
  const saved = defaults?.task_output_mode;
  if (saved && TASK_OUTPUT_MODES.includes(saved)) return saved;
  return "focused";
}

export function patchOutputModeOverride(
  overrides: Record<string, TaskOutputMode>,
  conversationId: string,
  next: TaskOutputMode,
  defaults: Pick<Defaults, "task_output_mode"> | null | undefined,
): Record<string, TaskOutputMode> {
  const fallback = defaults?.task_output_mode && TASK_OUTPUT_MODES.includes(defaults.task_output_mode) ? defaults.task_output_mode : "focused";
  if (next === fallback) {
    if (!(conversationId in overrides)) return overrides;
    const { [conversationId]: _removed, ...rest } = overrides;
    return rest;
  }
  if (overrides[conversationId] === next) return overrides;
  return { ...overrides, [conversationId]: next };
}

export function supportsOutputViewToggle(summary: Pick<Summary, "chat" | "has_task_to_chat" | "accepted_turns">): boolean {
  return !summary.chat || !!summary.has_task_to_chat || summary.accepted_turns.length > 0;
}

// Collapse multi-line or long tool commands to a single-line preview for Compact view.
export function formatCompactActionLine(text: string): { preview: string; expandable: boolean } {
  const hasNewline = text.includes("\n") || text.includes("\r");
  const preview = text.replace(/\s+/g, " ").trim();
  return { preview, expandable: hasNewline || preview.length > 100 };
}

// Preserve a leaf disclosure's open state when a Focused group later wraps it into a nested disclosure
// (e.g., an opened `[Permission, Note]` or standalone `[Tool output]` followed by a new action).
export function nextOpenedLeafDetailKey(
  entries: DetailItem[],
  nextOpen: boolean,
): number | null {
  if (!nextOpen || entries.length === 0) return null;
  if (entries.some((item) => item.kind === "details")) return null;
  const first = entries[0];
  if (first.kind === "action") return first.entry.key;
  if (first.kind === "permission") return first.permission.key;
  if (first.kind === "details") return null;
  return first.entry.key;
}

// Preserve a standalone Tool output's open state if a Focused detail group grows from 1 item to 2+.
export function nextSingleToolOutputOpenKey(
  entries: DetailItem[],
  nextOpen: boolean,
): number | null {
  if (!nextOpen || entries.length !== 1) return null;
  const only = entries[0];
  if (only.kind === "entry" && only.entry.type === "stream" && only.entry.kind === "Tool output") {
    return only.entry.key;
  }
  return null;
}

export interface HistoryPosition {
  pinned: boolean;
  top?: number;
  height?: number;
}

export function followHistory(pane: HTMLElement, position: HistoryPosition) {
  if (!position.pinned) return;
  pane.scrollTop = pane.scrollHeight;
  // Record the actual position now. The scroll event can arrive after
  // the question form changes the height and before the resize callback.
  position.top = pane.scrollTop;
  position.height = pane.clientHeight;
}

export function trackHistoryScroll(pane: HTMLElement, position: HistoryPosition) {
  const { scrollTop, clientHeight, scrollHeight } = pane;
  const movedUp = clientHeight === position.height && scrollTop < (position.top ?? 0);
  if (!position.pinned || movedUp) {
    position.pinned = scrollHeight - scrollTop - clientHeight < 80;
  }
  position.top = scrollTop;
  position.height = clientHeight;
}

// Opening a question resizes the pane. Formatting a reply can resize its content.
export function observePinnedHistory(pane: HTMLElement, position: HistoryPosition, content?: HTMLElement | null) {
  const observer = new ResizeObserver(() => followHistory(pane, position));
  observer.observe(pane);
  if (content) observer.observe(content);
  return () => observer.disconnect();
}

// Clamp the restored scrollTop when switching output modes so collapsing a tall section
// never scrolls past that section into the next turn.
export function clampRestoredScrollTop(
  scrollTop: number,
  currentTopOffset: number,
  savedTopOffset: number,
  groupHeight: number,
): number {
  const desiredTopOffset = savedTopOffset < 0 && -savedTopOffset >= groupHeight ? 0 : savedTopOffset;
  return Math.max(0, scrollTop + (currentTopOffset - desiredTopOffset));
}

// Return a lightweight fingerprint of timeline entries that can affect Q&A history.
// Pure stream, activity, and debug updates leave this fingerprint unchanged.
export function qaRelevantEntriesKey(entries: Entry[]): string {
  const parts: string[] = [];
  for (const e of entries) {
    if (
      e.type === "turn" ||
      e.type === "reopen" ||
      e.type === "mode_change" ||
      e.type === "log" ||
      e.type === "request" ||
      e.type === "request_closed" ||
      e.type === "answered" ||
      e.type === "note"
    ) {
      parts.push(`${e.key}:${e.type}`);
    }
  }
  return parts.join(",");
}

function stripFormIntroPrefix(message: string | undefined, form: boolean, provider?: string, role?: Role): string | undefined {
  if (!message) return undefined;
  const trimmed = message.trim();
  if (!trimmed) return undefined;
  if (form && provider && role) {
    const prefix = `${provider} / ${role}\n`;
    if (trimmed.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length).trim();
      return rest || undefined;
    }
  }
  return trimmed;
}

function mapQuestionAnswers(
  items: Extract<RequestTimelineEntry, { kind: "questions" }>["items"],
  answered: AnsweredEntry | null,
): { pairs: QaPairItem[]; combinedAnswer: string | null } {
  if (!answered) {
    return {
      pairs: items.map((item) => ({ header: item.header || undefined, question: item.text, answer: null })),
      combinedAnswer: null,
    };
  }
  if (Array.isArray(answered.answers) && answered.answers.length === items.length) {
    return {
      pairs: items.map((item, idx) => ({
        header: item.header || undefined,
        question: item.text,
        answer: answered.answers![idx] ?? "",
      })),
      combinedAnswer: null,
    };
  }
  if (items.length === 1) {
    return {
      pairs: [{ header: items[0].header || undefined, question: items[0].text, answer: answered.text }],
      combinedAnswer: null,
    };
  }
  const lines = answered.text.split("\n");
  if (lines.length === items.length) {
    return {
      pairs: items.map((item, idx) => ({
        header: item.header || undefined,
        question: item.text,
        answer: lines[idx],
      })),
      combinedAnswer: null,
    };
  }
  return {
    pairs: items.map((item) => ({ header: item.header || undefined, question: item.text, answer: null })),
    combinedAnswer: answered.text,
  };
}

interface RequestMatch {
  closed: Extract<Entry, { type: "request_closed" }> | null;
  answered: AnsweredEntry | null;
  consumed: Set<number>;
}

interface RequestIndex {
  closedById: Map<number, number[]>;
  answeredById: Map<number, number[]>;
  formReviewByFormId: Map<number, number[]>;
  formEchoByFormId: Map<number, number[]>;
  formNextByFormId: Map<number, number[]>;
  questionRetryById: Map<number, number[]>;
  lastLogIndex: number;
}

function buildRequestIndex(entries: Entry[], stats?: { entriesExamined: number }): RequestIndex {
  const closedById = new Map<number, number[]>();
  const answeredById = new Map<number, number[]>();
  const formReviewByFormId = new Map<number, number[]>();
  const formEchoByFormId = new Map<number, number[]>();
  const formNextByFormId = new Map<number, number[]>();
  const questionRetryById = new Map<number, number[]>();
  let lastLogIndex = -1;

  const push = (map: Map<number, number[]>, id: number, idx: number) => {
    const list = map.get(id);
    if (list) list.push(idx);
    else map.set(id, [idx]);
  };

  for (let i = 0; i < entries.length; i++) {
    if (stats) stats.entriesExamined++;
    const e = entries[i];
    if (e.type === "log") {
      lastLogIndex = i;
    } else if (e.type === "request_closed") {
      push(closedById, e.id, i);
    } else if (e.type === "answered" && typeof e.request_id === "number") {
      push(answeredById, e.request_id, i);
    } else if (e.type === "request" && e.kind === "choose" && typeof e.form_request_id === "number") {
      push(formReviewByFormId, e.form_request_id, i);
    } else if (e.type === "request" && e.kind === "questions" && e.form && typeof e.form_request_id === "number") {
      push(formNextByFormId, e.form_request_id, i);
    } else if (e.type === "request" && e.kind === "questions" && !e.form) {
      const prevId =
        typeof e.retry_of === "number"
          ? e.retry_of
          : typeof e.form_request_id === "number"
            ? e.form_request_id
            : null;
      if (prevId !== null) push(questionRetryById, prevId, i);
    } else if (e.type === "note" && typeof e.form_request_id === "number") {
      push(formEchoByFormId, e.form_request_id, i);
    }
  }

  return { closedById, answeredById, formReviewByFormId, formEchoByFormId, formNextByFormId, questionRetryById, lastLogIndex };
}

function firstIndexAfter(
  list: number[] | undefined,
  after: number,
  alreadyConsumed: Set<number>,
  stats?: { entriesExamined: number },
): number {
  if (!list) return -1;
  for (const idx of list) {
    if (stats) stats.entriesExamined++;
    if (idx > after && !alreadyConsumed.has(idx)) return idx;
  }
  return -1;
}

// Match a request at `index` with its `request_closed` (by id) and its `answered`
// (by request_id via O(1) index lookup, or the adjacent legacy `answered` before the next request).
function matchRequestLifecycle(
  entries: Entry[],
  index: number,
  alreadyConsumed: Set<number>,
  reqIndex: RequestIndex,
  stats?: { entriesExamined: number },
): RequestMatch {
  const req = entries[index] as RequestTimelineEntry;
  const consumed = new Set<number>([index]);
  let closed: Extract<Entry, { type: "request_closed" }> | null = null;
  let answered: AnsweredEntry | null = null;

  const closedIdx = firstIndexAfter(reqIndex.closedById.get(req.id), index, alreadyConsumed, stats);
  if (closedIdx >= 0) {
    closed = entries[closedIdx] as Extract<Entry, { type: "request_closed" }>;
    consumed.add(closedIdx);
  }

  const answeredIdx = firstIndexAfter(reqIndex.answeredById.get(req.id), index, alreadyConsumed, stats);
  if (answeredIdx >= 0) {
    answered = entries[answeredIdx] as AnsweredEntry;
    consumed.add(answeredIdx);
  }

  // Legacy fallback: pair the next sequential `answered` (without a conflicting request_id)
  // before the next `request` event.
  if (!answered && !(closed?.cancelled)) {
    for (let j = index + 1; j < entries.length; j++) {
      if (stats) stats.entriesExamined++;
      if (alreadyConsumed.has(j) || consumed.has(j)) continue;
      const e = entries[j];
      if (e.type === "request") break;
      if (e.type === "answered" && e.request_id == null) {
        answered = e;
        consumed.add(j);
        break;
      }
    }
  }

  return { closed, answered, consumed };
}

// Mirror mash/gui_worker.py:gui_text() so older saved form echo notes that converted
// terminal commands (e.g., `/reviewer` -> `Run reviewer`) still match their form questions.
const LEGACY_GUI_TERMINAL_ONLY = [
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
];

function guiTextForLegacyEcho(text: string): string {
  let out = text;
  for (const phrase of LEGACY_GUI_TERMINAL_ONLY) {
    out = out.split(phrase).join("");
  }
  out = out.replace(/(?<![\w/])\/reset-session(?:\s+(?:implementer|reviewer))?\b/g, "Start fresh session");
  out = out.replace(/(?<![\w/])\/(implementer|reviewer)\b/g, (_, role: string) => `Run ${role}`);
  return out.trim();
}

function isFormReviewChoose(entry: Entry | undefined, formRequestId: number): entry is Extract<RequestTimelineEntry, { kind: "choose" }> {
  if (!entry || entry.type !== "request" || entry.kind !== "choose") return false;
  if (entry.form_request_id != null) {
    return entry.form_request_id === formRequestId;
  }
  return entry.prompt === "Review your answers." && entry.choices.includes("Send answers");
}

function isFormEchoNote(
  entry: Entry,
  items: Extract<RequestTimelineEntry, { kind: "questions" }>["items"],
  formRequestId: number,
  knownPairs?: QaPairItem[],
): boolean {
  if (entry.type !== "note") return false;
  if (entry.form_request_id != null) {
    return entry.form_request_id === formRequestId;
  }
  return items.some((item, idx) => {
    const raw = item.text;
    if (entry.text === raw || entry.text.startsWith(`${raw}\n`)) return true;
    const converted = guiTextForLegacyEcho(raw);
    if (converted && (entry.text === converted || entry.text.startsWith(`${converted}\n`))) return true;
    const knownAnswer = knownPairs?.[idx]?.answer;
    if (knownAnswer !== null && knownAnswer !== undefined) {
      const fullConverted = guiTextForLegacyEcho(`${raw}\n${knownAnswer}`);
      if (fullConverted && entry.text === fullConverted) return true;
    }
    return false;
  });
}

function findTaggedFormEchoes(
  from: number,
  consumed: Set<number>,
  formRequestId: number,
  reqIndex: RequestIndex,
  stats?: { entriesExamined: number },
  beforeIndex?: number,
): number[] {
  const echoIndices: number[] = [];
  for (const idx of reqIndex.formEchoByFormId.get(formRequestId) ?? []) {
    if (stats) stats.entriesExamined++;
    if (idx >= from && (beforeIndex === undefined || idx < beforeIndex) && !consumed.has(idx)) {
      echoIndices.push(idx);
    }
  }
  return echoIndices;
}

function findLeadingLegacyFormEchoes(
  entries: Entry[],
  from: number,
  consumed: Set<number>,
  items: Extract<RequestTimelineEntry, { kind: "questions" }>["items"],
  formRequestId: number,
  knownPairs?: QaPairItem[],
  stats?: { entriesExamined: number },
): number[] {
  const echoIndices: number[] = [];
  for (let i = from; i < entries.length; i++) {
    if (stats) stats.entriesExamined++;
    if (consumed.has(i)) continue;
    const e = entries[i];
    if (e.type === "request_closed" || e.type === "debug") continue;
    if (isFormEchoNote(e, items, formRequestId, knownPairs)) {
      echoIndices.push(i);
      continue;
    }
    break;
  }
  return echoIndices;
}

// Exact `form_request_id` lookup using the one-pass RequestIndex.
function findFollowingFormReviewById(
  from: number,
  consumed: Set<number>,
  formRequestId: number,
  reqIndex: RequestIndex,
  stats?: { entriesExamined: number },
): { reviewIndex: number; echoIndices: number[] } | null {
  const reviewIndex = firstIndexAfter(reqIndex.formReviewByFormId.get(formRequestId), from - 1, consumed, stats);
  if (reviewIndex < 0) return null;
  const echoIndices = findTaggedFormEchoes(from, consumed, formRequestId, reqIndex, stats, reviewIndex);
  return { reviewIndex, echoIndices };
}

// Look ahead from `from` past matching form echo notes (and request_closed) to see
// if a `"Review your answers."` choose request follows.
function findFollowingFormReview(
  entries: Entry[],
  from: number,
  consumed: Set<number>,
  items: Extract<RequestTimelineEntry, { kind: "questions" }>["items"],
  formRequestId: number,
  reqIndex: RequestIndex,
  knownPairs?: QaPairItem[],
  stats?: { entriesExamined: number },
): { reviewIndex: number; echoIndices: number[] } | null {
  // Pass 1: Exact `form_request_id` lookup across any unrelated intervening notes/events.
  const exact = findFollowingFormReviewById(from, consumed, formRequestId, reqIndex, stats);
  if (exact) return exact;

  // Pass 2: Legacy journal lookup (no `form_request_id`). Skip intervening debug
  // events (leaving them visible in their original position) and stop at any
  // unrelated request or non-echo entry.
  const echoIndices: number[] = [];
  for (let i = from; i < entries.length; i++) {
    if (stats) stats.entriesExamined++;
    if (consumed.has(i)) continue;
    const e = entries[i];
    if (e.type === "request_closed" || e.type === "debug") continue;
    if (isFormEchoNote(e, items, formRequestId, knownPairs)) {
      echoIndices.push(i);
      continue;
    }
    if (isFormReviewChoose(e, formRequestId)) {
      return { reviewIndex: i, echoIndices };
    }
    return null;
  }
  return null;
}

function sameFormQuestions(
  prevReq: Extract<RequestTimelineEntry, { kind: "questions" }>,
  nextReq: Extract<RequestTimelineEntry, { kind: "questions" }>,
): boolean {
  if (prevReq.role !== nextReq.role) return false;
  if (prevReq.items.length !== nextReq.items.length) return false;
  return prevReq.items.every((item, idx) => item.text === nextReq.items[idx].text);
}

function isValidationRetry(
  prevReq: Extract<RequestTimelineEntry, { kind: "questions" }>,
  nextReq: Entry | undefined,
  canonicalRequestIds?: ReadonlySet<number>,
): nextReq is Extract<RequestTimelineEntry, { kind: "questions" }> {
  if (!nextReq || nextReq.type !== "request" || nextReq.kind !== "questions") return false;
  if (Boolean(prevReq.form) !== Boolean(nextReq.form)) return false;
  if (canonicalRequestIds?.has(prevReq.id)) return false;
  return sameFormQuestions(prevReq, nextReq);
}

function findNextNativeRetry(
  entries: Entry[],
  from: number,
  consumed: Set<number>,
  prevReq: Extract<RequestTimelineEntry, { kind: "questions" }>,
  canonicalRequestIds: ReadonlySet<number> | undefined,
  reqIndex: RequestIndex,
  stats?: { entriesExamined: number },
): number {
  if (canonicalRequestIds?.has(prevReq.id)) return -1;

  // Pass 1: Explicit `retry_of` link across any intervening debug/note events.
  const linkedIdx = firstIndexAfter(reqIndex.questionRetryById.get(prevReq.id), from - 1, consumed, stats);
  if (linkedIdx >= 0 && isValidationRetry(prevReq, entries[linkedIdx], canonicalRequestIds)) {
    return linkedIdx;
  }

  // Pass 2: Legacy journal fallback without `retry_of` — allow skipping intervening
  // debug events (keeping them in the timeline) when the repeated request carries a
  // field validation error and matches role and question texts.
  let crossedDebug = false;
  for (let i = from; i < entries.length; i++) {
    if (stats) stats.entriesExamined++;
    if (consumed.has(i)) continue;
    const e = entries[i];
    if (e.type === "request_closed") continue;
    if (e.type === "debug") {
      crossedDebug = true;
      continue;
    }
    if (e.type === "request" && e.kind === "questions" && !e.form) {
      if (typeof e.retry_of === "number") return -1;
      if (!isValidationRetry(prevReq, e, canonicalRequestIds)) return -1;
      if (crossedDebug && !e.items.some((item) => Boolean(item.error))) return -1;
      return i;
    }
    return -1;
  }
  return -1;
}

function findNextFormPass(
  entries: Entry[],
  from: number,
  consumed: Set<number>,
  currentReq: Extract<RequestTimelineEntry, { kind: "questions" }>,
  reqIndex: RequestIndex,
  stats?: { entriesExamined: number },
): number {
  // Pass 1: Exact `form_request_id` link across any intervening debug/note events.
  const linkedIdx = firstIndexAfter(reqIndex.formNextByFormId.get(currentReq.id), from - 1, consumed, stats);
  if (linkedIdx >= 0) return linkedIdx;

  // Pass 2: Legacy journal fallback without `form_request_id` — skip intervening
  // notes and debug events (keeping them unconsumed in the timeline) while matching
  // the same role and question texts.
  for (let i = from; i < entries.length; i++) {
    if (stats) stats.entriesExamined++;
    if (consumed.has(i)) continue;
    const e = entries[i];
    if (e.type === "request_closed" || e.type === "note" || e.type === "debug") continue;
    if (e.type === "request" && e.kind === "questions" && e.form) {
      if (typeof e.form_request_id === "number") return -1;
      return sameFormQuestions(currentReq, e) ? i : -1;
    }
    return -1;
  }
  return -1;
}

function clearAnswers(items: QaPairItem[]): QaPairItem[] {
  return items.map((item) => ({ ...item, answer: null }));
}

export function pairSectionEntries(entries: Entry[], context: SectionContext = {}): PairedItem[] {
  const result: PairedItem[] = [];
  const consumed = new Set<number>();
  const stats = context.stats;
  const reqIndex = buildRequestIndex(entries, stats);
  const canonicalRequestIds = context.canonicalRequestIds;
  const lastLogIndex = reqIndex.lastLogIndex;
  const endedAfter = (idx: number): boolean => Boolean(context.sectionEnded) || lastLogIndex > idx;

  // Give the live worker's active request ID precedence over section-level heuristics
  // (e.g., review-limit decisions emitted after an accepted log in the same section).
  // When worker state is unavailable, a request is ended if a later section exists or
  // an accepted log occurred after that request.
  const isStillPending = (reqId: number, reqIdx: number): boolean => {
    if (context.activeRequestId !== undefined) return context.activeRequestId === reqId;
    return !endedAfter(reqIdx);
  };

  for (let i = 0; i < entries.length; i++) {
    if (stats) stats.entriesExamined++;
    if (consumed.has(i)) continue;
    const entry = entries[i];
    if (entry.type === "request_closed") continue;
    if (entry.type === "note" && entry.text.startsWith("[mash -> ")) continue;

    if (entry.type !== "request") {
      result.push({ kind: "entry", entry });
      continue;
    }

    if (entry.kind === "permission") {
      const match = matchRequestLifecycle(entries, i, consumed, reqIndex, stats);
      for (const idx of match.consumed) consumed.add(idx);
      result.push({
        kind: "permission",
        permission: {
          key: entry.key,
          requestId: entry.id,
          role: entry.role,
          provider: entry.provider,
          request: entry,
          answeredEntry: match.answered,
          answer: match.answered ? match.answered.text : null,
          cancelled: Boolean((match.closed?.cancelled || !isStillPending(entry.id, i)) && !match.answered),
        },
      });
      continue;
    }

    if (entry.kind === "choose" || entry.kind === "ask") {
      const match = matchRequestLifecycle(entries, i, consumed, reqIndex, stats);
      for (const idx of match.consumed) consumed.add(idx);
      const status: QaEntry["status"] = match.answered
        ? "answered"
        : match.closed?.cancelled || !isStillPending(entry.id, i)
          ? "cancelled"
          : "pending";
      result.push({
        kind: "qa",
        qa: {
          key: entry.key,
          requestId: entry.id,
          requestIds: [entry.id],
          kind: entry.kind,
          role: null,
          items: [{ question: entry.prompt, answer: match.answered ? match.answered.text : null }],
          combinedAnswer: null,
          status,
          statusDetail: status === "pending" ? "waiting_answer" : status === "cancelled" ? "stopped_answer" : undefined,
          turnNumber: context.turnNumber ?? null,
          chatTurnNumber: context.chatTurnNumber ?? null,
          anchor: context.anchor ?? null,
        },
      });
      continue;
    }

    // `entry.kind === "questions"` (regular native question or composite provider form).
    if (!entry.form) {
      let currentIdx = i;
      const requestIds: number[] = [];
      let finalReq = entry;
      let finalMatch = matchRequestLifecycle(entries, currentIdx, consumed, reqIndex, stats);
      for (const idx of finalMatch.consumed) consumed.add(idx);
      requestIds.push(finalReq.id);

      // Collapse superseded validation retries via explicit `retry_of` links or
      // legacy fallback (requiring a field validation error across debug events),
      // while never collapsing confirmed canonical requests or independent questions.
      while (finalMatch.closed && !finalMatch.closed.cancelled && !finalMatch.answered) {
        const nextIdx = findNextNativeRetry(entries, currentIdx + 1, consumed, finalReq, canonicalRequestIds, reqIndex, stats);
        if (nextIdx >= 0) {
          currentIdx = nextIdx;
          finalReq = entries[nextIdx] as Extract<RequestTimelineEntry, { kind: "questions" }>;
          finalMatch = matchRequestLifecycle(entries, currentIdx, consumed, reqIndex, stats);
          for (const idx of finalMatch.consumed) consumed.add(idx);
          requestIds.push(finalReq.id);
        } else {
          break;
        }
      }

      const mapped = mapQuestionAnswers(finalReq.items, finalMatch.answered);
      const status: QaEntry["status"] = finalMatch.answered
        ? "answered"
        : finalMatch.closed?.cancelled || !isStillPending(finalReq.id, currentIdx)
          ? "cancelled"
          : "pending";
      result.push({
        kind: "qa",
        qa: {
          key: entry.key,
          requestId: finalReq.id,
          requestIds,
          hasExplicitAnswerId: typeof finalMatch.answered?.request_id === "number",
          kind: "questions",
          role: finalReq.role,
          provider: finalReq.provider,
          form: false,
          message: stripFormIntroPrefix(finalReq.message, false, finalReq.provider, finalReq.role),
          items: mapped.pairs,
          questionMeta: finalReq.items.map((item) => ({ options: item.options, multi: item.multi })),
          combinedAnswer: mapped.combinedAnswer,
          status,
          statusDetail: status === "pending" ? "waiting_answer" : status === "cancelled" ? "stopped_answer" : undefined,
          turnNumber: context.turnNumber ?? null,
          chatTurnNumber: context.chatTurnNumber ?? null,
          anchor: context.anchor ?? null,
        },
      });
      continue;
    }

    // Composite provider form (`form: true`):
    // Preserve Pass 1's introduction across validation retries and "Change answers" passes,
    // absorb echo notes and `"Review your answers."` choose steps, and derive final status
    // and answers from the final step.
    const firstIntro = stripFormIntroPrefix(entry.message, true, entry.provider, entry.role);
    const requestIds: number[] = [];
    let currentIdx = i;
    let currentReq = entry;
    let qaItems: QaPairItem[] = entry.items.map((item) => ({ header: item.header || undefined, question: item.text, answer: null }));
    let combinedAnswer: string | null = null;
    let hasExplicitAnswerId = false;
    let status: QaEntry["status"] = "pending";
    let statusDetail: QaEntry["statusDetail"] = "waiting_answer";

    while (true) {
      const passMatch = matchRequestLifecycle(entries, currentIdx, consumed, reqIndex, stats);
      for (const idx of passMatch.consumed) consumed.add(idx);
      requestIds.push(currentReq.id);

      // Validation retry on a form pass.
      if (passMatch.closed && !passMatch.closed.cancelled && !passMatch.answered) {
        const retryIdx = findNextFormPass(entries, currentIdx + 1, consumed, currentReq, reqIndex, stats);
        if (retryIdx >= 0 && isValidationRetry(currentReq, entries[retryIdx], canonicalRequestIds)) {
          currentIdx = retryIdx;
          currentReq = entries[retryIdx] as Extract<RequestTimelineEntry, { kind: "questions" }>;
          continue;
        }
      }

      const ans = passMatch.answered;
      let review: { reviewIndex: number; echoIndices: number[] } | null = null;

      if (!ans) {
        // Even if the draft `answered` event is missing from an incomplete journal, still
        // consume tagged echoes and review prompts with matching `form_request_id`.
        const reviewById = findFollowingFormReviewById(currentIdx + 1, consumed, currentReq.id, reqIndex, stats);
        if (!reviewById) {
          const orphanEchoes = findTaggedFormEchoes(currentIdx + 1, consumed, currentReq.id, reqIndex, stats);
          if (orphanEchoes.length > 0) {
            for (const echoIdx of orphanEchoes) consumed.add(echoIdx);
            qaItems = currentReq.items.map((item) => ({ header: item.header || undefined, question: item.text, answer: null }));
            combinedAnswer = null;
          } else {
            if (passMatch.closed?.cancelled || !isStillPending(currentReq.id, currentIdx)) {
              status = "cancelled";
              statusDetail = "stopped_answer";
              qaItems = clearAnswers(qaItems);
              combinedAnswer = null;
            } else {
              status = "pending";
              statusDetail = "waiting_answer";
            }
            break;
          }
        } else {
          review = reviewById;
          qaItems = currentReq.items.map((item) => ({ header: item.header || undefined, question: item.text, answer: null }));
          combinedAnswer = null;
        }
      } else {
        // Distinguish explicit form action (`Decline` / `Cancel form`) from a submitted free-text
        // answer that happens to be `"Declined"` or `"Cancelled"`.
        const mapped = mapQuestionAnswers(currentReq.items, ans);
        let directAction: "decline" | "cancel" | null = null;
        if (ans.action === "decline" || ans.action === "cancel") {
          directAction = ans.action;
        } else if (!Array.isArray(ans.answers)) {
          // Legacy event without `action` or `answers`: if a `"Review your answers."` step follows,
          // this pass was a submitted draft, NOT a direct form action.
          const reviewAhead = findFollowingFormReview(entries, currentIdx + 1, consumed, currentReq.items, currentReq.id, reqIndex, mapped.pairs, stats);
          if (!reviewAhead && (ans.text === "Declined" || ans.text === "Cancelled")) {
            directAction = ans.text === "Declined" ? "decline" : "cancel";
          }
        }

        if (directAction) {
          status = directAction === "decline" ? "declined" : "cancelled";
          statusDetail = undefined;
          qaItems = clearAnswers(
            currentReq.items.map((item) => ({ header: item.header || undefined, question: item.text, answer: null })),
          );
          combinedAnswer = null;
          break;
        }

        // Valid draft submitted for this pass.
        qaItems = mapped.pairs;
        combinedAnswer = mapped.combinedAnswer;
        review = findFollowingFormReview(entries, currentIdx + 1, consumed, currentReq.items, currentReq.id, reqIndex, mapped.pairs, stats);
      }

      if (!review) {
        // Group any draft echo notes for this form pass even when the confirmation prompt is missing,
        // so neither a live pre-confirmation view nor a stopped form leaks draft echoes into the timeline.
        for (const echoIdx of findTaggedFormEchoes(currentIdx + 1, consumed, currentReq.id, reqIndex, stats)) {
          consumed.add(echoIdx);
        }
        for (const echoIdx of findLeadingLegacyFormEchoes(entries, currentIdx + 1, consumed, currentReq.items, currentReq.id, qaItems, stats)) {
          consumed.add(echoIdx);
        }
        // No review step recorded yet (e.g., mid-transition, worker exit, or older/partial journal).
        const waitingBetweenSteps =
          !endedAfter(currentIdx) && (context.activeRequestId === undefined || Boolean(context.running));
        if (!waitingBetweenSteps) {
          status = "cancelled";
          statusDetail = "stopped_confirmation";
          qaItems = clearAnswers(qaItems);
          combinedAnswer = null;
        } else {
          status = "pending";
          statusDetail = "waiting_confirmation";
        }
        break;
      }

      for (const echoIdx of review.echoIndices) consumed.add(echoIdx);
      const reviewReq = entries[review.reviewIndex] as Extract<RequestTimelineEntry, { kind: "choose" }>;
      const reviewMatch = matchRequestLifecycle(entries, review.reviewIndex, consumed, reqIndex, stats);
      for (const idx of reviewMatch.consumed) consumed.add(idx);
      requestIds.push(reviewReq.id);

      if (!reviewMatch.answered) {
        if (reviewMatch.closed?.cancelled || !isStillPending(reviewReq.id, review.reviewIndex)) {
          status = "cancelled";
          statusDetail = "stopped_confirmation";
          qaItems = clearAnswers(qaItems);
          combinedAnswer = null;
        } else {
          status = "pending";
          statusDetail = "waiting_confirmation";
        }
        break;
      }

      const decision = reviewMatch.answered.text;
      if (decision === "Send answers") {
        status = "answered";
        statusDetail = undefined;
        hasExplicitAnswerId = typeof ans?.request_id === "number" || typeof reviewMatch.answered.request_id === "number";
        break;
      }
      if (decision === "Decline") {
        status = "declined";
        statusDetail = undefined;
        qaItems = clearAnswers(qaItems);
        combinedAnswer = null;
        break;
      }
      if (decision === "Cancel") {
        status = "cancelled";
        statusDetail = undefined;
        qaItems = clearAnswers(qaItems);
        combinedAnswer = null;
        break;
      }
      if (decision === "Change answers") {
        // Clear Pass N draft answers so Pass N+1 never displays the prior draft as the current answer.
        qaItems = clearAnswers(
          currentReq.items.map((item) => ({ header: item.header || undefined, question: item.text, answer: null })),
        );
        combinedAnswer = null;
        const nextPassIdx = findNextFormPass(entries, review.reviewIndex + 1, consumed, currentReq, reqIndex, stats);
        if (nextPassIdx >= 0) {
          currentIdx = nextPassIdx;
          currentReq = entries[nextPassIdx] as Extract<RequestTimelineEntry, { kind: "questions" }>;
          continue;
        }
        // Waiting for next pass or interrupted right after selecting Change answers.
        const waitingNextPass =
          !endedAfter(review.reviewIndex) && (context.activeRequestId === undefined || Boolean(context.running));
        status = waitingNextPass ? "pending" : "cancelled";
        statusDetail = waitingNextPass ? "waiting_answer" : "stopped_answer";
        break;
      }

      // Unrecognized review choice: keep latest mapped answers as answered.
      status = "answered";
      statusDetail = undefined;
      hasExplicitAnswerId = typeof ans?.request_id === "number" || typeof reviewMatch.answered.request_id === "number";
      break;
    }

    result.push({
      kind: "qa",
      qa: {
        key: entry.key,
        requestId: currentReq.id,
        requestIds,
        hasExplicitAnswerId,
        kind: "questions",
        role: currentReq.role,
        provider: currentReq.provider,
        form: true,
        message: firstIntro,
        items: qaItems,
        questionMeta: currentReq.items.map((item) => ({ options: item.options, multi: item.multi })),
        combinedAnswer,
        status,
        statusDetail,
        turnNumber: context.turnNumber ?? null,
        chatTurnNumber: context.chatTurnNumber ?? null,
        anchor: context.anchor ?? null,
      },
    });
  }

  return result;
}

// Build exact tool_id associations across a section's paired items.
// Each primary tool-call `activity` entry with a `tool_id` gets an ActionPart;
// any `Tool output` stream or `"Output folded."` notice with the exact matching
// `tool_id` attaches ONLY to that ActionPart. Unidentified or unmatched outputs
// stay in place and never guess a parent tool call.
export function buildCompactTree(paired: PairedItem[]): {
  nodes: Map<number, ActionPart>;
  attached: Set<number>;
} {
  const byToolId = new Map<string, ActionPart>();
  const nodes = new Map<number, ActionPart>();
  const attached = new Set<number>();

  for (let i = 0; i < paired.length; i++) {
    const item = paired[i];
    if (item.kind !== "entry") continue;
    const e = item.entry;
    if (e.type === "activity" && !isFoldedOutputNotice(e.text)) {
      const action: ActionPart = { kind: "action", entry: e, outputs: [], hasToolOutput: false };
      nodes.set(i, action);
      if (e.tool_id && !byToolId.has(e.tool_id)) {
        byToolId.set(e.tool_id, action);
      }
    }
  }

  for (let i = 0; i < paired.length; i++) {
    const item = paired[i];
    if (item.kind !== "entry") continue;
    const e = item.entry;
    const isToolOutput = e.type === "stream" && e.kind === "Tool output";
    const isFolded = e.type === "activity" && isFoldedOutputNotice(e.text);
    if (!isToolOutput && !isFolded) continue;
    const tid = e.tool_id;
    if (!tid) continue;
    const target = byToolId.get(tid);
    if (!target) continue;
    target.outputs.push(e);
    if (isToolOutput) target.hasToolOutput = true;
    attached.add(i);
  }

  return { nodes, attached };
}

export function sectionParts(
  entries: Entry[],
  options: {
    mode: TaskOutputMode;
    isSetupSection?: boolean;
    turnNumber?: number | null;
    chatTurnNumber?: number | null;
    anchor?: string | null;
    canonicalRequestIds?: ReadonlySet<number>;
    sectionEnded?: boolean;
    activeRequestId?: number | null;
    running?: boolean;
    stats?: { entriesExamined: number };
  },
): SectionPart[] {
  const { mode, isSetupSection = false } = options;
  const paired = pairSectionEntries(entries, options);

  if (mode === "verbose") {
    const parts: SectionPart[] = [];
    const setupBuffer: DetailItem[] = [];
    const flushSetup = () => {
      if (setupBuffer.length > 0) {
        parts.push({ kind: "details", entries: [...setupBuffer] });
        setupBuffer.length = 0;
      }
    };
    for (const item of paired) {
      if (item.kind === "qa") {
        flushSetup();
        parts.push(item);
        continue;
      }
      if (item.kind === "permission") {
        flushSetup();
        parts.push({ kind: "entry", entry: item.permission.request });
        if (item.permission.answeredEntry) {
          parts.push({ kind: "entry", entry: item.permission.answeredEntry });
        }
        continue;
      }
      const e = item.entry;
      if (isSetupSection && e.type === "note" && (isSetupNote(e.text) || isPlumbingNote(e.text))) {
        setupBuffer.push({ kind: "entry", entry: e });
        continue;
      }
      flushSetup();
      parts.push({ kind: "entry", entry: e });
    }
    flushSetup();
    return parts;
  }

  // Build the shared Compact-view rows once; Compact renders them directly and Focused folds
  // consecutive non-prominent Compact rows inside one outer disclosure so expanding Focused
  // matches Compact view identically (Section 2.1).
  const { nodes, attached } = buildCompactTree(paired);
  const compactParts: SectionPart[] = [];
  const isStandaloneToolOutputPart = (part: SectionPart | undefined) =>
    part?.kind === "details" &&
    part.entries.length === 1 &&
    part.entries[0].kind === "entry" &&
    part.entries[0].entry.type === "stream" &&
    part.entries[0].entry.kind === "Tool output";

  const pushCompactDetail = (detail: DetailItem) => {
    const last = compactParts[compactParts.length - 1];
    if (last?.kind === "details" && !isStandaloneToolOutputPart(last)) last.entries.push(detail);
    else compactParts.push({ kind: "details", entries: [detail] });
  };

  for (let i = 0; i < paired.length; i++) {
    if (attached.has(i)) continue;
    const item = paired[i];
    if (item.kind === "qa") {
      compactParts.push(item);
      continue;
    }
    if (item.kind === "permission") {
      pushCompactDetail(item);
      continue;
    }

    const action = nodes.get(i);
    if (action) {
      compactParts.push(action);
      continue;
    }

    const e = item.entry;
    if (e.type === "stream") {
      if (e.kind === "Agent" || e.kind === "Reasoning") {
        compactParts.push({ kind: "entry", entry: e });
      } else if (e.kind === "Tool output") {
        // Standalone unidentified Tool output stays its own disclosure so later detail entries
        // never absorb an open Tool output into a mixed group.
        compactParts.push({ kind: "details", entries: [{ kind: "entry", entry: e }] });
      } else {
        pushCompactDetail({ kind: "entry", entry: e });
      }
      continue;
    }

    if (e.type === "log" || e.type === "error" || e.type === "message" || e.type === "steer" || e.type === "instructions") {
      compactParts.push({ kind: "entry", entry: e });
      continue;
    }

    if (e.type === "note") {
      const hiddenNote = isPlumbingNote(e.text) || (isSetupSection && isSetupNote(e.text));
      if (hiddenNote) pushCompactDetail({ kind: "entry", entry: e });
      else compactParts.push({ kind: "entry", entry: e });
      continue;
    }

    // `debug`, unmatched `"Output folded."`, etc.
    pushCompactDetail({ kind: "entry", entry: e });
  }

  if (mode === "compact") {
    return compactParts;
  }

  // Focused view: keep prominent rows (`Agent`, `log`, `error`, `message`, non-hidden `note`, `qa`)
  // visible and wrap consecutive non-prominent Compact rows into one outer `details` disclosure.
  const isProminent = (part: SectionPart): boolean => {
    if (part.kind === "qa") return true;
    if (part.kind === "entry") {
      const e = part.entry;
      return !(e.type === "stream" && e.kind === "Reasoning");
    }
    return false;
  };

  const focusedParts: SectionPart[] = [];
  let pendingGroup: DetailItem[] = [];
  const flushFocusedGroup = () => {
    if (pendingGroup.length === 0) return;
    if (pendingGroup.length === 1 && pendingGroup[0].kind === "details") {
      // Avoid double-wrapping a single nested disclosure (e.g. only `Details` or only `Tool output`).
      focusedParts.push(pendingGroup[0]);
    } else {
      focusedParts.push({ kind: "details", entries: pendingGroup });
    }
    pendingGroup = [];
  };

  for (const part of compactParts) {
    if (isProminent(part)) {
      flushFocusedGroup();
      focusedParts.push(part);
    } else if (part.kind === "action" || part.kind === "entry" || part.kind === "details") {
      pendingGroup.push(part);
    }
  }
  flushFocusedGroup();
  return focusedParts;
}

export function detailsSummaryLabel(entries: DetailItem[], running: boolean): { label: string; livePreview: string | null } {
  let actionCount = 0;
  let lastActionText: string | null = null;
  let allReasoning = entries.length > 0;
  let anyOpenReasoning = false;
  let allToolOutput = entries.length > 0;
  let allDebug = entries.length > 0;
  let lastIsOpenReasoning = false;

  const visit = (list: DetailItem[]) => {
    for (const item of list) {
      if (item.kind === "details") {
        visit(item.entries);
        continue;
      }
      if (item.kind === "action") {
        actionCount++;
        lastActionText = item.entry.text;
        allReasoning = false;
        allToolOutput = false;
        allDebug = false;
        lastIsOpenReasoning = false;
        continue;
      }
      if (item.kind === "permission") {
        allReasoning = false;
        allToolOutput = false;
        allDebug = false;
        lastIsOpenReasoning = false;
        continue;
      }
      const e = item.entry;
      if (e.type === "activity" && !isFoldedOutputNotice(e.text)) {
        actionCount++;
        lastActionText = e.text;
        allReasoning = false;
        allToolOutput = false;
        allDebug = false;
        lastIsOpenReasoning = false;
        continue;
      }
      const isReasoning = e.type === "stream" && e.kind === "Reasoning";
      const isToolOut = (e.type === "stream" && e.kind === "Tool output") || (e.type === "activity" && isFoldedOutputNotice(e.text));
      const isDebug = e.type === "debug";
      if (!isReasoning) allReasoning = false;
      if (isReasoning && e.open) anyOpenReasoning = true;
      if (!isToolOut) allToolOutput = false;
      if (!isDebug) allDebug = false;
      lastIsOpenReasoning = isReasoning && Boolean(e.open);
    }
  };
  visit(entries);

  let label: string;
  if (actionCount === 1) label = "1 action";
  else if (actionCount > 1) label = `${actionCount} actions`;
  else if (allReasoning) label = anyOpenReasoning ? "Thinking..." : "Reasoning";
  else if (allToolOutput) label = "Tool output";
  else if (allDebug) label = "Debug";
  else label = "Details";

  let livePreview: string | null = null;
  if (running) {
    if (lastIsOpenReasoning) livePreview = "Thinking...";
    else if (lastActionText) livePreview = lastActionText;
  }
  if (livePreview === label) {
    livePreview = null;
  }
  return { label, livePreview };
}

// Convert one recorded ask-user answer value into readable text (mirrors mash/task_search.py:_format_answer).
export function formatAskUserAnswer(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => formatAskUserAnswer(item))
      .filter(Boolean)
      .join(", ");
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const formatted = formatAskUserAnswer(item);
      if (!formatted) continue;
      if (key === "answers" || key === "selected" || key === "value" || key === "text") {
        parts.push(formatted);
      } else {
        parts.push(`${key}: ${formatted}`);
      }
    }
    return parts.join("; ");
  }
  return String(value).trim();
}

function normalizeQaText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function qaSignature(role: Role | null, items: QaPairItem[], combinedAnswer: string | null): string {
  const qs = items.map((i) => normalizeQaText(i.question)).join("\u001f");
  const ans =
    combinedAnswer !== null
      ? normalizeQaText(combinedAnswer)
      : items.map((i) => normalizeQaText(i.answer ?? "")).join("\u001f");
  return `${role ?? ""}\u001e${qs}\u001e${ans}`;
}

function qaCombinedSignature(role: Role | null, items: QaPairItem[], combinedAnswer: string | null): string {
  const qs = items.map((i) => normalizeQaText(i.question)).join("\u001f");
  const ans =
    combinedAnswer !== null
      ? normalizeQaText(combinedAnswer)
      : normalizeQaText(items.map((i) => i.answer ?? "").join("\n"));
  return `${role ?? ""}\u001e${qs}\u001e${ans}`;
}

function legacyDescribedAnswer(question: AskUserQuestion | string | undefined, answer: unknown): string {
  const formatted = formatAskUserAnswer(answer);
  if (!formatted) return formatted;
  const options = question && typeof question !== "string" && Array.isArray(question.options) ? question.options : [];
  if (options.length > 0 && !options.includes(formatted)) {
    const parts = formatted.split(",").map((part) => part.trim());
    if (parts.length > 0 && parts.every((part) => /^\d+$/.test(part) && Number(part) >= 1 && Number(part) <= options.length)) {
      return parts.map((part) => options[Number(part) - 1]).join(", ");
    }
  }
  return formatted.replace(/^\/other /, "").trim();
}

// Check whether `raw` can be formed by joining one or more complete option labels
// from `options` with `", "` (exact output format of old RemoteUI._describe()).
function canMatchJoinedOptions(raw: string, options: string[]): boolean {
  const nonEmpty = options.filter((opt) => opt.length > 0);
  if (nonEmpty.length === 0) return false;
  const memo = new Map<number, boolean>();
  const dp = (pos: number): boolean => {
    if (pos === raw.length) return true;
    const cached = memo.get(pos);
    if (cached !== undefined) return cached;
    for (const opt of nonEmpty) {
      if (!raw.startsWith(opt, pos)) continue;
      const next = pos + opt.length;
      if (next === raw.length || (raw.startsWith(", ", next) && dp(next + 2))) {
        memo.set(pos, true);
        return true;
      }
    }
    memo.set(pos, false);
    return false;
  };
  return dp(0);
}

function qaQuestionKey(role: Role | null, items: QaPairItem[]): string {
  const qs = items.map((i) => normalizeQaText(i.question)).join("\u001f");
  return `${role ?? ""}\u001e${qs}`;
}

// Compute per-field sets of possible normalized canonical answers for a legacy journal QaEntry.
//
// - For Muse (`qa.provider === "muse"`), `muse_host.question_answer()` preserves free text
//   and complete option labels verbatim without splitting on commas; however, old
//   `RemoteUI._describe()` could still display a complete numeric/comma-numeric option label
//   (such as `"1,2"` or `"1"`) as the joined option names (e.g. `"Alpha, Beta"`). Include any
//   complete option label whose old worker display equals the journal text as a candidate.
// - For other native multi-select questions containing commas:
//   - If `raw` cannot be formed by `", "`-joining complete option labels from `meta.options`
//     (e.g. `1,Beta`, `Alpha,Beta`, or `1,custom`), it is provably raw typed input, so only
//     `mash/engine.py:408-411`'s parsed result is possible.
//   - Otherwise (e.g. `1, Beta` on `["Alpha", "1", "Beta"]`, or `1,Beta, Gamma` on
//     `["Alpha", "1,Beta", "Gamma"]`), both the displayed complete labels and the raw-input
//     parser result are included as choices for that field (no Cartesian combination cap).
function legacyJournalFieldChoices(qa: QaEntry): Set<string>[] {
  if (!qa.questionMeta || qa.questionMeta.length !== qa.items.length || qa.form) {
    return qa.items.map((pair) => new Set([normalizeQaText(pair.answer ?? "")]));
  }

  const resolveToken = (token: string, options: string[]): string => {
    const trimmed = token.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (n >= 1 && n <= options.length) return options[n - 1];
    }
    return trimmed;
  };

  if (qa.provider === "muse") {
    return qa.items.map((pair, idx) => {
      const rawNorm = normalizeQaText(pair.answer ?? "");
      const choices = new Set([rawNorm]);
      const meta = qa.questionMeta![idx];
      if (!meta || meta.options.length === 0 || pair.answer === null) return choices;
      for (const opt of meta.options) {
        const parts = opt.split(",").map((part) => part.trim());
        if (
          parts.length > 0 &&
          parts.every((part) => /^\d+$/.test(part) && Number(part) >= 1 && Number(part) <= meta.options.length)
        ) {
          const described = parts.map((part) => meta.options[Number(part) - 1]).join(", ");
          if (normalizeQaText(described) === rawNorm) {
            choices.add(normalizeQaText(opt));
          }
        }
      }
      return choices;
    });
  }

  return qa.items.map((pair, idx) => {
    const meta = qa.questionMeta![idx];
    if (!meta || !meta.multi || pair.answer === null || !pair.answer.includes(",")) {
      return new Set([normalizeQaText(pair.answer ?? "")]);
    }
    const raw = pair.answer;
    const parts = raw.split(",").map((part) => part.trim());
    const parsed = parts.map((part) => resolveToken(part, meta.options)).join(", ");
    const couldBeDescribedLabels = canMatchJoinedOptions(raw, meta.options);

    if (!couldBeDescribedLabels) {
      return new Set([normalizeQaText(parsed)]);
    }
    return new Set([normalizeQaText(raw), normalizeQaText(parsed)]);
  });
}

function recordToItems(record: AskUserRecord): QaPairItem[] {
  const qs = Array.isArray(record.questions) ? record.questions : [];
  const ans = Array.isArray(record.answers) ? record.answers : [];
  return qs.map((q, idx) => ({
    header: typeof q === "string" ? undefined : q?.header || undefined,
    question: typeof q === "string" ? q : q?.question ?? (q as { text?: string })?.text ?? "",
    answer: idx < ans.length ? formatAskUserAnswer(ans[idx]) : "",
  }));
}

function recordToLegacyDescribedItems(record: AskUserRecord): QaPairItem[] {
  const qs = Array.isArray(record.questions) ? record.questions : [];
  const ans = Array.isArray(record.answers) ? record.answers : [];
  return qs.map((q, idx) => ({
    header: typeof q === "string" ? undefined : q?.header || undefined,
    question: typeof q === "string" ? q : q?.question ?? (q as { text?: string })?.text ?? "",
    answer: idx < ans.length ? legacyDescribedAnswer(q, ans[idx]) : "",
  }));
}

function applyCanonicalRecord(qa: QaEntry, rec: AskUserRecord): QaEntry {
  const recItems = recordToItems(rec);
  const items =
    recItems.length === qa.items.length
      ? recItems.map((pair, idx) => ({
          header: qa.items[idx]?.header ?? pair.header,
          question: pair.question || qa.items[idx]?.question || "",
          answer: pair.answer,
        }))
      : recItems.length > 0
        ? recItems
        : qa.items;
  return {
    ...qa,
    items,
    combinedAnswer: null,
    status: "answered",
    statusDetail: undefined,
  };
}

interface JournalQaInfo {
  qa: QaEntry;
  order: number;
  phaseTurn: number;
  chatTurn: number;
  afterSection: number;
  unturned: boolean;
}

function resolveChatAfterTurn(
  chatNum: number,
  groupChatAfter: number | undefined,
  chatByNumber: Map<number, ChatTurn>,
  modeTransitions: ModeTransition[],
  fallbackAfter: number,
): number {
  if (groupChatAfter != null) return groupChatAfter;
  const saved = chatByNumber.get(chatNum);
  if (saved?.after_turn_number != null) return saved.after_turn_number;
  const prior = [...modeTransitions]
    .filter((mt) => mt.kind === "task_to_chat" && mt.after_chat_turn < chatNum)
    .sort((a, b) => b.number - a.number)[0];
  if (prior) return prior.after_turn_number;
  return fallbackAfter;
}

function groupContext(
  group: Group,
  chatByNumber: Map<number, ChatTurn>,
  modeTransitions: ModeTransition[],
  fallbackAfterTurn: number,
): {
  turnNumber: number | null;
  chatTurnNumber: number | null;
  anchor: string | null;
  phaseTurn: number;
  chatTurn: number;
  afterSection: number;
} {
  if (group.turn?.chat) {
    const num = group.turn.number;
    const after = resolveChatAfterTurn(num, group.chat?.after_turn_number, chatByNumber, modeTransitions, fallbackAfterTurn);
    return {
      turnNumber: null,
      chatTurnNumber: num,
      anchor: group.chatAnchor ? `chat-turn-${num}` : null,
      phaseTurn: after,
      chatTurn: num,
      afterSection: 0,
    };
  }
  if (group.turn) {
    const num = group.turn.number;
    return {
      turnNumber: num,
      chatTurnNumber: null,
      anchor: group.anchor ? `turn-${num}` : null,
      phaseTurn: num,
      chatTurn: 0,
      afterSection: 0,
    };
  }
  if (group.reopen) {
    return {
      turnNumber: group.reopen.turn_number,
      chatTurnNumber: null,
      anchor: `followup-${group.reopen.number}`,
      phaseTurn: group.reopen.turn_number,
      chatTurn: 0,
      afterSection: 1,
    };
  }
  if (group.modeChange) {
    return {
      turnNumber: group.modeChange.after_turn_number,
      chatTurnNumber: group.modeChange.after_chat_turn || null,
      anchor: null,
      phaseTurn: group.modeChange.after_turn_number,
      chatTurn: group.modeChange.after_chat_turn,
      afterSection: 1,
    };
  }
  return { turnNumber: null, chatTurnNumber: null, anchor: null, phaseTurn: 0, chatTurn: 0, afterSection: 0 };
}

export function buildReferenceQaHistory(
  groups: Group[],
  askUserHistory: AskUserRecord[] = [],
  chatTurns: ChatTurn[] = [],
  modeTransitions: ModeTransition[] = [],
  options: { activeRequestId?: number | null; running?: boolean } = {},
): ReferenceQaHistory {
  const chatByNumber = new Map(chatTurns.map((t) => [t.number, t]));
  const verifiedAnchors = new Set<string>();
  const journalQas: JournalQaInfo[] = [];
  const canonicalRequestIds = new Set<number>();
  for (const rec of askUserHistory) {
    if (typeof rec.request_id === "number") canonicalRequestIds.add(rec.request_id);
  }

  let orderSeq = 0;
  let seenTaskTurn = 0;
  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx];
    const isLastGroup = gIdx === groups.length - 1;
    if (group.turn && !group.turn.chat) {
      seenTaskTurn = Math.max(seenTaskTurn, group.turn.number);
    } else if (group.modeChange) {
      seenTaskTurn = Math.max(seenTaskTurn, group.modeChange.after_turn_number);
    } else if (group.reopen) {
      seenTaskTurn = Math.max(seenTaskTurn, group.reopen.turn_number);
    }
    const ctx = groupContext(group, chatByNumber, modeTransitions, seenTaskTurn);
    if (ctx.anchor) verifiedAnchors.add(ctx.anchor);
    const entries = group.turn?.chat ? group.entries.filter((e) => e.type !== "message") : group.entries;
    const paired = pairSectionEntries(entries, {
      turnNumber: ctx.turnNumber,
      chatTurnNumber: ctx.chatTurnNumber,
      anchor: ctx.anchor,
      canonicalRequestIds,
      sectionEnded: !isLastGroup,
      activeRequestId: options.activeRequestId,
      running: isLastGroup ? options.running : false,
    });
    for (const item of paired) {
      if (item.kind === "qa") {
        journalQas.push({
          qa: item.qa,
          order: orderSeq++,
          phaseTurn: ctx.phaseTurn,
          chatTurn: ctx.chatTurn,
          afterSection: ctx.afterSection,
          unturned: !group.turn && !group.reopen && !group.modeChange,
        });
      }
    }
  }

  // Index ALL journal questions (both confirmed and incomplete/pending) by requestId for O(1) Step 1 lookup.
  const journalQuestions = journalQas.filter((j) => j.qa.kind === "questions");
  const mashDecisions = journalQas.filter((j) => j.qa.kind === "choose" || j.qa.kind === "ask");
  const journalIdxByRequestId = new Map<number, number>();
  journalQuestions.forEach((j, idx) => {
    for (const rid of j.qa.requestIds) {
      if (!journalIdxByRequestId.has(rid)) {
        journalIdxByRequestId.set(rid, idx);
      }
    }
  });

  // Map ask_user_history index -> linked JournalQaInfo, source classification, and represented journal entries.
  const linkedByHistory = new Map<number, JournalQaInfo>();
  const linkedJournalIndices = new Set<number>();
  const representedJournalIndices = new Set<number>();
  const historySource = new Map<number, "journal" | "terminal" | "saved">();
  const canonicalByQaKey = new Map<number, QaEntry>();

  const hasNewMetadata = (rec: AskUserRecord) =>
    rec.request_id !== undefined || rec.turn_number !== undefined || rec.chat_turn_number !== undefined || rec.time !== undefined;

  // Step 1: Exact request_id linking against ALL journal questions (including incomplete/pending passes).
  askUserHistory.forEach((rec, hIdx) => {
    if (typeof rec.request_id !== "number") return;
    const jIdx = journalIdxByRequestId.get(rec.request_id);
    if (jIdx !== undefined && !linkedJournalIndices.has(jIdx)) {
      const info = journalQuestions[jIdx];
      linkedByHistory.set(hIdx, info);
      linkedJournalIndices.add(jIdx);
      representedJournalIndices.add(jIdx);
      historySource.set(hIdx, "journal");
      const canonicalQa = applyCanonicalRecord(info.qa, rec);
      const hasMissingAnswers = info.qa.items.some((item) => item.answer === null);
      if (info.qa.status !== "answered" || info.qa.combinedAnswer !== null || hasMissingAnswers) {
        canonicalByQaKey.set(info.qa.key, canonicalQa);
      }
    } else {
      // Saved GUI record whose journal request is absent: retain its saved answers with a neutral label.
      historySource.set(hIdx, "saved");
    }
  });

  // Records with new metadata and no request_id are confirmed terminal-only.
  askUserHistory.forEach((rec, hIdx) => {
    if (historySource.has(hIdx)) return;
    if (hasNewMetadata(rec) && rec.request_id === undefined) {
      historySource.set(hIdx, "terminal");
    }
  });

  // Step 2: Unambiguous linking for legacy records (no request_id and no new metadata)
  // using linear signature-bucket traversal. Keep new journal answers with explicit `request_id`
  // out of legacy text matching so live answers in an open view never swallow an older identical terminal exchange.
  const remainingHistoryIndices = askUserHistory
    .map((_, idx) => idx)
    .filter((idx) => !historySource.has(idx));
  const remainingJournalIndices = journalQuestions
    .map((_, idx) => idx)
    .filter(
      (idx) =>
        !linkedJournalIndices.has(idx) &&
        journalQuestions[idx].qa.status === "answered" &&
        !journalQuestions[idx].qa.hasExplicitAnswerId,
    );

  const addIndex = (map: Map<string, number[]>, key: string, idx: number) => {
    const list = map.get(key);
    if (list) list.push(idx);
    else map.set(key, [idx]);
  };

  const linkLegacyPair = (hIdx: number, jIdx: number) => {
    const info = journalQuestions[jIdx];
    const rec = askUserHistory[hIdx];
    linkedByHistory.set(hIdx, info);
    linkedJournalIndices.add(jIdx);
    representedJournalIndices.add(jIdx);
    historySource.set(hIdx, "journal");
    const canonicalQa = applyCanonicalRecord(info.qa, rec);
    if (
      info.qa.combinedAnswer !== null ||
      qaSignature(info.qa.role, info.qa.items, null) !== qaSignature(canonicalQa.role, canonicalQa.items, null)
    ) {
      canonicalByQaKey.set(info.qa.key, canonicalQa);
    }
  };

  // Track excess legacy records per matched component for Step 4 (`restoredOnly`).
  const legacyFallbackItems: Array<{ hIdx: number; source: "terminal" | "saved" }> = [];

  // Run one linear signature-bucket matching pass on the given remaining history and journal indices.
  // For multi-interpretation legacy journal entries (fields with >1 possible value), match
  // field-by-field against distinct saved answer vectors grouped by `(role, questionTexts)` so
  // arbitrarily long questionnaires never require generating Cartesian combinations.
  const runLegacyMatchPass = (
    histIndices: number[],
    jIndices: number[],
    finalizeUnmatched: boolean,
  ) => {
    if (histIndices.length === 0) return;

    const hExactSigs = new Map<number, string[]>();
    const hCombinedSigs = new Map<number, string[]>();
    const hByExactSig = new Map<string, number[]>();
    const hByCombinedSig = new Map<string, number[]>();
    // Map `questionKey -> Map<exactSig, normalizedFieldAnswers[]>` for field-by-field lookup.
    const distinctHByQuestionKey = new Map<string, Map<string, string[]>>();

    const addDistinctH = (qKey: string, sig: string, items: QaPairItem[]) => {
      let bucket = distinctHByQuestionKey.get(qKey);
      if (!bucket) {
        bucket = new Map<string, string[]>();
        distinctHByQuestionKey.set(qKey, bucket);
      }
      if (!bucket.has(sig)) {
        bucket.set(
          sig,
          items.map((item) => normalizeQaText(item.answer ?? "")),
        );
      }
    };

    for (const hIdx of histIndices) {
      const rec = askUserHistory[hIdx];
      const canonItems = recordToItems(rec);
      const descItems = recordToLegacyDescribedItems(rec);
      const qKey = qaQuestionKey(rec.role, canonItems);

      const exact1 = qaSignature(rec.role, canonItems, null);
      const exact2 = qaSignature(rec.role, descItems, null);
      const exactList = exact2 !== exact1 ? [exact1, exact2] : [exact1];
      hExactSigs.set(hIdx, exactList);
      for (const sig of exactList) addIndex(hByExactSig, sig, hIdx);
      addDistinctH(qKey, exact1, canonItems);
      if (exact2 !== exact1) addDistinctH(qKey, exact2, descItems);

      const comb1 = qaCombinedSignature(rec.role, canonItems, null);
      const comb2 = qaCombinedSignature(rec.role, descItems, null);
      const combList = comb2 !== comb1 ? [comb1, comb2] : [comb1];
      hCombinedSigs.set(hIdx, combList);
      for (const sig of combList) addIndex(hByCombinedSig, sig, hIdx);
    }

    const jSigs = new Map<number, { combined: boolean; sigs: string[] }>();
    const jByExactSig = new Map<string, number[]>();
    const jByCombinedSig = new Map<string, number[]>();
    const fieldMatchCache = new Map<string, string[]>();

    for (const jIdx of jIndices) {
      const qa = journalQuestions[jIdx].qa;
      let entry: { combined: boolean; sigs: string[] };
      if (qa.combinedAnswer !== null) {
        entry = { combined: true, sigs: [qaCombinedSignature(qa.role, qa.items, qa.combinedAnswer)] };
      } else {
        const fieldChoices = legacyJournalFieldChoices(qa);
        if (fieldChoices.every((set) => set.size === 1)) {
          const singleItems = qa.items.map((pair, idx) => ({
            ...pair,
            answer: [...fieldChoices[idx]][0],
          }));
          entry = { combined: false, sigs: [qaSignature(qa.role, singleItems, null)] };
        } else {
          const qKey = qaQuestionKey(qa.role, qa.items);
          const cacheKey = `${qKey}\u001d${fieldChoices.map((set) => [...set].sort().join("\u001c")).join("\u001f")}`;
          let matched = fieldMatchCache.get(cacheKey);
          if (!matched) {
            matched = [];
            const candidates = distinctHByQuestionKey.get(qKey);
            if (candidates) {
              for (const [sig, fieldAnswers] of candidates) {
                if (
                  fieldAnswers.length === fieldChoices.length &&
                  fieldAnswers.every((ans, idx) => fieldChoices[idx].has(ans))
                ) {
                  matched.push(sig);
                }
              }
            }
            fieldMatchCache.set(cacheKey, matched);
          }
          entry = { combined: false, sigs: matched };
        }
      }
      jSigs.set(jIdx, entry);
      const targetMap = entry.combined ? jByCombinedSig : jByExactSig;
      for (const sig of entry.sigs) addIndex(targetMap, sig, jIdx);
    }

    const legacyPairMatches = (hIdx: number, jIdx: number): boolean => {
      const entry = jSigs.get(jIdx);
      if (!entry) return false;
      const list = entry.combined ? hCombinedSigs.get(hIdx) : hExactSigs.get(hIdx);
      return !!list && entry.sigs.some((sig) => list.includes(sig));
    };

    if (
      histIndices.length === jIndices.length &&
      histIndices.every((hIdx, pos) => legacyPairMatches(hIdx, jIndices[pos]))
    ) {
      histIndices.forEach((hIdx, pos) => {
        linkLegacyPair(hIdx, jIndices[pos]);
      });
      return;
    }

    // Bipartite connected components with linear signature-bucket traversal:
    // each shared signature bucket is expanded at most once.
    const visitedH = new Set<number>();
    const visitedJ = new Set<number>();
    const visitedExactSig = new Set<string>();
    const visitedCombinedSig = new Set<string>();

    for (const startH of histIndices) {
      if (visitedH.has(startH)) continue;
      const hComp: number[] = [];
      const jComp: number[] = [];
      const queueH: number[] = [startH];
      const queueJ: number[] = [];
      visitedH.add(startH);

      const expandSig = (
        sig: string,
        visitedSig: Set<string>,
        jMap: Map<string, number[]>,
        hMap: Map<string, number[]>,
      ) => {
        if (visitedSig.has(sig)) return;
        visitedSig.add(sig);
        const js = jMap.get(sig);
        if (!js || js.length === 0) return;
        for (const jIdx of js) {
          if (!visitedJ.has(jIdx)) {
            visitedJ.add(jIdx);
            jComp.push(jIdx);
            queueJ.push(jIdx);
          }
        }
        const hs = hMap.get(sig);
        if (hs) {
          for (const otherH of hs) {
            if (!visitedH.has(otherH)) {
              visitedH.add(otherH);
              queueH.push(otherH);
            }
          }
        }
      };

      let headH = 0;
      let headJ = 0;
      while (headH < queueH.length || headJ < queueJ.length) {
        while (headH < queueH.length) {
          const hIdx = queueH[headH++];
          hComp.push(hIdx);
          for (const sig of hExactSigs.get(hIdx) ?? []) {
            expandSig(sig, visitedExactSig, jByExactSig, hByExactSig);
          }
          for (const sig of hCombinedSigs.get(hIdx) ?? []) {
            expandSig(sig, visitedCombinedSig, jByCombinedSig, hByCombinedSig);
          }
        }
        while (headJ < queueJ.length) {
          const jIdx = queueJ[headJ++];
          const entry = jSigs.get(jIdx);
          if (!entry) continue;
          for (const sig of entry.sigs) {
            if (entry.combined) {
              expandSig(sig, visitedCombinedSig, jByCombinedSig, hByCombinedSig);
            } else {
              expandSig(sig, visitedExactSig, jByExactSig, hByExactSig);
            }
          }
        }
      }

      hComp.sort((a, b) => a - b);
      if (hComp.length === 1 && jComp.length === 1) {
        linkLegacyPair(hComp[0], jComp[0]);
      } else if (jComp.length === 0) {
        if (finalizeUnmatched) {
          for (const hIdx of hComp) {
            historySource.set(hIdx, "terminal");
            legacyFallbackItems.push({ hIdx, source: "terminal" });
          }
        }
      } else {
        // Ambiguous group (e.g., H=2, J=1 repeated identical Q&A or two equally possible
        // legacy multi-select interpretations): no guessed turn link, no guessed
        // "Recorded in terminal" label, and excess-only fallback. Prefer saved records
        // whose text is not already shown verbatim inline so the timeline keeps all answers.
        for (const hIdx of hComp) historySource.set(hIdx, "saved");
        const inlineRawSigs = new Set<string>();
        for (const jIdx of jComp) {
          representedJournalIndices.add(jIdx);
          const jqa = journalQuestions[jIdx].qa;
          inlineRawSigs.add(qaSignature(jqa.role, jqa.items, jqa.combinedAnswer));
        }
        const excess = Math.max(0, hComp.length - jComp.length);
        const notShownInline = hComp.filter((hIdx) => {
          const rec = askUserHistory[hIdx];
          return !inlineRawSigs.has(qaSignature(rec.role, recordToItems(rec), null));
        });
        const shownInline = hComp.filter((hIdx) => {
          const rec = askUserHistory[hIdx];
          return inlineRawSigs.has(qaSignature(rec.role, recordToItems(rec), null));
        });
        const fallbackOrder = [...notShownInline, ...shownInline];
        for (let k = 0; k < excess; k++) {
          legacyFallbackItems.push({ hIdx: fallbackOrder[k], source: "saved" });
        }
      }
    }
  };

  // Single signature-bucket pass with field-by-field checking for multi-interpretation entries.
  runLegacyMatchPass(remainingHistoryIndices, remainingJournalIndices, true);

  const toRefFromJournal = (info: JournalQaInfo, id: string, linkedRecord?: AskUserRecord): ReferenceQaItem => {
    const qa = linkedRecord ? applyCanonicalRecord(info.qa, linkedRecord) : info.qa;
    return {
      id,
      role: qa.role,
      kind: qa.kind,
      source: "journal",
      turnNumber: qa.turnNumber ?? null,
      chatTurnNumber: qa.chatTurnNumber ?? null,
      anchor: qa.anchor ?? null,
      message: qa.message,
      items: qa.items,
      combinedAnswer: qa.combinedAnswer,
      status: qa.status,
      statusDetail: qa.statusDetail,
    };
  };

  const toRefFromHistory = (rec: AskUserRecord, hIdx: number, source: "terminal" | "saved"): ReferenceQaItem => {
    const turnNumber = typeof rec.turn_number === "number" ? rec.turn_number : null;
    const chatTurnNumber = typeof rec.chat_turn_number === "number" ? rec.chat_turn_number : null;
    let anchor: string | null = null;
    const hasVerifiedTurnMetadata = source === "terminal" || typeof rec.request_id === "number";
    if (hasVerifiedTurnMetadata) {
      if (chatTurnNumber !== null && verifiedAnchors.has(`chat-turn-${chatTurnNumber}`)) {
        anchor = `chat-turn-${chatTurnNumber}`;
      } else if (turnNumber !== null && verifiedAnchors.has(`turn-${turnNumber}`)) {
        anchor = `turn-${turnNumber}`;
      }
    }
    return {
      id: `history-${hIdx}`,
      role: rec.role,
      kind: "questions",
      source,
      turnNumber: hasVerifiedTurnMetadata ? turnNumber : null,
      chatTurnNumber: hasVerifiedTurnMetadata ? chatTurnNumber : null,
      anchor,
      items: recordToItems(rec),
      combinedAnswer: null,
      status: "answered",
    };
  };

  // All journal questions not already represented by ask_user_history (live confirmed + unconfirmed),
  // preserved together in their exact journal event order.
  const unrepresentedJournalQuestions = journalQuestions.filter((_, idx) => !representedJournalIndices.has(idx));

  // Step 3: Ordering and dialog lists.
  const hasLegacyUnlinked = askUserHistory.some((rec, hIdx) => !linkedByHistory.has(hIdx) && !hasNewMetadata(rec));

  let ordered: ReferenceQaItem[];
  let decisionsSeparate: ReferenceQaItem[] = [];

  if (!hasLegacyUnlinked) {
    // Case A: All ask_user_history entries are either linked or carry phase/time metadata.
    // Preserve canonical saved ask_user_history order for agent Q&As and interleave
    // journal items by (phaseTurn, chatTurn, afterSection) and journal event order.
    interface SortableRef {
      item: ReferenceQaItem;
      phaseTurn: number;
      chatTurn: number;
      afterSection: number;
      historyIdx: number | null;
      journalOrder: number | null;
      time: string | null;
    }

    const terminalPhaseKeys = new Set<string>();
    const sortable: SortableRef[] = [];
    askUserHistory.forEach((rec, hIdx) => {
      const linked = linkedByHistory.get(hIdx);
      if (linked) {
        sortable.push({
          item: toRefFromJournal(linked, `journal-${linked.qa.key}`, rec),
          phaseTurn: linked.phaseTurn,
          chatTurn: linked.chatTurn,
          afterSection: linked.afterSection,
          historyIdx: hIdx,
          journalOrder: linked.order,
          time: rec.time ?? null,
        });
      } else {
        const src = historySource.get(hIdx) ?? "terminal";
        const ref = toRefFromHistory(rec, hIdx, src === "saved" ? "saved" : "terminal");
        const chatNum = typeof rec.chat_turn_number === "number" ? rec.chat_turn_number : 0;
        const phaseTurn =
          chatNum > 0
            ? resolveChatAfterTurn(chatNum, undefined, chatByNumber, modeTransitions, seenTaskTurn)
            : typeof rec.turn_number === "number"
              ? rec.turn_number
              : 0;
        terminalPhaseKeys.add(`${phaseTurn}:${chatNum}:0`);
        sortable.push({
          item: ref,
          phaseTurn,
          chatTurn: chatNum,
          afterSection: 0,
          historyIdx: hIdx,
          journalOrder: null,
          time: rec.time ?? null,
        });
      }
    });

    // Separate mash decisions when:
    // 1. A decision shares its exact (phaseTurn, chatTurn, afterSection) with an unlinked terminal exchange, OR
    // 2. A decision occurred outside any turn (e.g. pre-0 review-limit prompt on GUI resume) alongside
    //    unlinked saved Q&A history, so its chronological position relative to earlier turns cannot be verified.
    const hasUnlinkedHistory = askUserHistory.some((_, hIdx) => !linkedByHistory.has(hIdx));
    const hasUnverifiableDecisionOrder = mashDecisions.some(
      (d) =>
        terminalPhaseKeys.has(`${d.phaseTurn}:${d.chatTurn}:${d.afterSection}`) ||
        (d.unturned && hasUnlinkedHistory),
    );

    const inlineJournalExtras = hasUnverifiableDecisionOrder
      ? unrepresentedJournalQuestions
      : [...unrepresentedJournalQuestions, ...mashDecisions];

    if (hasUnverifiableDecisionOrder) {
      decisionsSeparate = mashDecisions.map((j) => toRefFromJournal(j, `journal-${j.qa.key}`));
    }

    for (const j of inlineJournalExtras) {
      sortable.push({
        item: toRefFromJournal(j, `journal-${j.qa.key}`),
        phaseTurn: j.phaseTurn,
        chatTurn: j.chatTurn,
        afterSection: j.afterSection,
        historyIdx: null,
        journalOrder: j.order,
        time: null,
      });
    }

    sortable.sort((a, b) => {
      if (a.phaseTurn !== b.phaseTurn) return a.phaseTurn - b.phaseTurn;
      if (a.chatTurn !== b.chatTurn) return a.chatTurn - b.chatTurn;
      if (a.afterSection !== b.afterSection) return a.afterSection - b.afterSection;
      if (a.journalOrder !== null && b.journalOrder !== null) return a.journalOrder - b.journalOrder;
      if (a.historyIdx !== null && b.historyIdx !== null) return a.historyIdx - b.historyIdx;
      if (a.time && b.time && a.time !== b.time) return a.time < b.time ? -1 : 1;
      if (a.historyIdx !== null && b.historyIdx === null) return -1;
      if (a.historyIdx === null && b.historyIdx !== null) return 1;
      return 0;
    });

    ordered = sortable.map((s) => s.item);
  } else {
    // Case B: One or more legacy unlinked records exist (with or without mash decisions).
    // Preserve canonical saved ask_user_history order, use linked questions as anchors when
    // inserting unrepresented journal-only questions so before/after reload order matches,
    // and put mash decisions in `decisionsSeparate`.
    ordered = [];
    let u = 0;
    askUserHistory.forEach((rec, hIdx) => {
      const linked = linkedByHistory.get(hIdx);
      if (linked) {
        while (u < unrepresentedJournalQuestions.length && unrepresentedJournalQuestions[u].order < linked.order) {
          const j = unrepresentedJournalQuestions[u++];
          ordered.push(toRefFromJournal(j, `journal-${j.qa.key}`));
        }
        ordered.push(toRefFromJournal(linked, `journal-${linked.qa.key}`, rec));
      } else {
        const src = historySource.get(hIdx) ?? "saved";
        ordered.push(toRefFromHistory(rec, hIdx, src === "terminal" ? "terminal" : "saved"));
      }
    });
    while (u < unrepresentedJournalQuestions.length) {
      const j = unrepresentedJournalQuestions[u++];
      ordered.push(toRefFromJournal(j, `journal-${j.qa.key}`));
    }
    decisionsSeparate = mashDecisions.map((j) => toRefFromJournal(j, `journal-${j.qa.key}`));
  }

  // Step 4: Timeline fallback list `restoredOnly` (zero duplication).
  const restoredOnly: ReferenceQaItem[] = [];
  const legacyFallbackByIdx = new Map(legacyFallbackItems.map((item) => [item.hIdx, item.source]));

  askUserHistory.forEach((rec, hIdx) => {
    if (linkedByHistory.has(hIdx)) return;
    if (typeof rec.request_id === "number") {
      // Saved GUI record whose journal request is absent: retain its answers with a neutral label.
      restoredOnly.push(toRefFromHistory(rec, hIdx, "saved"));
      return;
    }
    if (hasNewMetadata(rec) && rec.request_id === undefined) {
      restoredOnly.push(toRefFromHistory(rec, hIdx, "terminal"));
      return;
    }
    const legacySrc = legacyFallbackByIdx.get(hIdx);
    if (legacySrc) {
      restoredOnly.push(toRefFromHistory(rec, hIdx, legacySrc));
    }
  });

  const inlineAnswers = new Map<number, QaEntry>();
  for (const { qa } of journalQas) {
    const card = canonicalByQaKey.get(qa.key) ?? qa;
    if (card.status === "answered") inlineAnswers.set(card.key, card);
  }
  return {
    ordered,
    decisionsSeparate,
    restoredOnly,
    inlineAnswers,
    canonicalByQaKey,
    totalCount: ordered.length + decisionsSeparate.length,
  };
}

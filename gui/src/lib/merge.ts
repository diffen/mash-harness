// Pure functions that merge backend data into the view state.
// This module has no runtime imports, so `npm test` can run it in Node.

import type { AcceptedLog, ChatOutcome, ChatTurn, Conversion, MashEvent, ModeTransition, Reopening, Role, Summary, TaskSteer, WorkerStatus } from "./types";
import type { ReferenceQaHistory, ReferenceQaItem } from "./timelineView";

// One timeline entry. A stream entry stays open while text chunks arrive.
export type Entry = MashEvent & { key: number; open?: boolean };
export type TurnEntry = Extract<Entry, { type: "turn" }>;
export type LogEntry = Extract<Entry, { type: "log" }> & { acceptedTurn?: number };
export type MessageEntry = Extract<Entry, { type: "message" }>;
export type ReopenEntry = Extract<Entry, { type: "reopen" }>;
export type ModeChangeEntry = Extract<Entry, { type: "mode_change" }>;

export interface Group {
  turn: TurnEntry | null;
  // Set for a follow-up section that continued a completed conversation.
  reopen?: ReopenEntry | null;
  // Set for a mode transition divider (`task_to_chat` or `chat_to_task`).
  modeChange?: ModeChangeEntry | null;
  entries: Entry[];
  // True for the last section of each turn number: the accepted or active
  // attempt. Only this section gets the `turn-N` ledger target. Chat turns
  // have their own numbers and never get the target.
  anchor?: boolean;
  // True for the last section of each chat turn number, for `chat-turn-N` scroll targets.
  chatAnchor?: boolean;
  // For a chat turn: the saved record, or null when mash has not saved it yet.
  chat?: ChatTurn | null;
}

// Negative keys for entries that the GUI makes. They do not conflict with the
// keys of live and saved events, or with the keys of restored logs.
const CHAT_KEY_BASE = -1_000_000;
const REOPEN_KEY_BASE = -2_000_000;
const MODE_CHANGE_KEY_BASE = -3_000_000;

function isChatGroup(group: Group): boolean {
  return !!group.turn?.chat;
}

// Add the saved chat turns. The canonical `chat` files are the record of a
// chat: the GUI journal is missing for a chat that the terminal ran, and can
// miss the end of a turn when a worker stopped suddenly.
function addChatTurns(groups: Group[], chat: ChatTurn[], chatAfterTurn: (group: Group) => number) {
  const records = new Map(chat.map((t) => [t.number, t]));
  const seen = new Set<number>();
  for (const group of groups) {
    if (!group.turn?.chat) continue;
    const number = group.turn.number;
    seen.add(number);
    const record = records.get(number) ?? null;
    group.chat = record;
    if (!record) continue;
    const base = CHAT_KEY_BASE - number * 4;
    if (!group.entries.some((e) => e.type === "message")) {
      group.entries.unshift({ type: "message", number, text: record.message, key: base - 1 });
    }
    // A worker that stopped during the turn has no saved final block. Show the saved reply.
    const replied = group.entries.some((e) => e.type === "stream" && e.kind === "Agent");
    if (!replied && record.outcome !== null && record.reply) {
      group.entries.push({ type: "stream", role: "implementer", kind: "Agent", text: record.reply, final: true, key: base - 2 });
    }
  }
  for (const record of [...chat].sort((a, b) => a.number - b.number)) {
    if (seen.has(record.number)) continue;
    const base = CHAT_KEY_BASE - record.number * 4;
    const after = record.after_turn_number ?? 0;
    const turn: TurnEntry = { type: "turn", role: "implementer", provider: "", model: null, number: record.number, record: "", restored: true, chat: true, key: base - 3 };
    const entries: Entry[] = [{ type: "message", number: record.number, text: record.message, key: base - 1 }];
    if (record.reply) entries.push({ type: "stream", role: "implementer", kind: "Agent", text: record.reply, final: true, key: base - 2 });
    // Position restored chat turns chronologically by (after_turn_number, number),
    // using chatAfterTurn() so live journal chat turns without a saved record yet keep their phase coordinate.
    let at = groups.findIndex(
      (g, i) =>
        i > 0 &&
        ((g.turn !== null && !g.turn.chat && g.turn.number > after) ||
          (g.turn !== null &&
            g.turn.chat &&
            (chatAfterTurn(g) > after || (chatAfterTurn(g) === after && g.turn.number > record.number))) ||
          (g.reopen != null && (after === 0 || g.reopen.turn_number > after)) ||
          (g.modeChange != null &&
            (g.modeChange.after_turn_number > after || (g.modeChange.after_turn_number === after && g.modeChange.after_chat_turn >= record.number)))),
    );
    if (at < 0) at = groups.length;
    groups.splice(at, 0, { turn, entries, chat: record });
  }
}

// Keep the event's position. Only synthesize positions missing from the journal.
// A promotion or a later placement supersedes the old copy even when the
// history response still describes a queued message in the earlier turn.
function reconcileSteers(groups: Group[], entries: Entry[], chat: ChatTurn[], task: TaskSteer[]) {
  const latest = new Map<string, number>();
  const statuses = new Map<string, Extract<Entry, { type: "steer_status" }>>();
  function place(id: string, number: number) {
    latest.set(id, Math.max(latest.get(id) ?? 0, number));
  }
  for (const t of chat) {
    if (t.steer_id) place(t.steer_id, t.number);
    for (const e of t.steers ?? []) place(e.steer_id, t.number);
  }
  for (const e of entries) {
    if (e.type === "steer" || e.type === "message" && e.steer_id) place(e.steer_id!, e.number);
    if (e.type === "steer_status") {
      if (e.status === "promoted") place(e.steer_id, e.destination ?? e.number + 1);
      else statuses.set(e.steer_id, e);
    }
  }
  // A task can have several attempts with the same turn number. Keep the
  // event in its attempt. Use the last matching turn for missing events.
  const taskRecords = new Map(task.map((e) => [e.steer_id, e]));
  const located = new Set<string>();
  for (const e of entries) if (e.type === "steer" && e.task_role) located.add(e.steer_id);
  for (const e of task) {
    if (located.has(e.steer_id)) continue;
    let group = [...groups].reverse().find((g) => g.turn && !g.turn.chat && g.turn.number === e.number);
    if (!group) {
      group = { turn: { type: "turn", number: e.number, role: e.task_role, provider: "", model: null,
        record: "", restored: true, key: -5_000_000 - e.number }, entries: [] };
      const at = groups.findIndex((g) => g.turn && !g.turn.chat && g.turn.number > e.number);
      groups.splice(at < 0 ? groups.length : at, 0, group);
    }
    const log = group.entries.findIndex((item) => item.type === "log");
    group.entries.splice(log < 0 ? group.entries.length : log, 0, { ...e, type: "steer", key: -6_000_000 - e.index });
  }
  if (!latest.size && !task.length) return;
  let restoredKey = -4_000_000;
  const seen = new Set<string>();
  for (const group of groups) {
    const number = group.turn?.number;
    const saved = group.chat?.steers ?? [];
    const byId = new Map(saved.map((e) => [e.steer_id, e]));
    group.entries = group.entries.filter((e) => {
      if (e.type !== "steer") return true;
      if (e.task_role) return true;
      if (e.number !== number || !group.turn?.chat || latest.get(e.steer_id) !== number || seen.has(e.steer_id)) return false;
      seen.add(e.steer_id);
      return true;
    });
    if (!number) continue;
    let after = group.entries.findIndex((e) => e.type === "message") + 1;
    for (const e of saved) {
      if (latest.get(e.steer_id) !== number) continue;
      if (seen.has(e.steer_id)) {
        after = group.entries.findIndex((item) => item.type === "steer" && item.steer_id === e.steer_id) + 1;
      } else {
        group.entries.splice(after++, 0, { ...e, type: "steer", number, key: restoredKey-- });
        seen.add(e.steer_id);
      }
    }
    group.entries = group.entries.map((e) => {
      if (e.type !== "steer") return e;
      const saved = e.task_role ? taskRecords.get(e.steer_id) : byId.get(e.steer_id);
      const update = statuses.get(e.steer_id);
      const state = update?.number === number ? update : saved;
      if (!state || state.status === "queued" || state.status === "promoted" || e.status !== "queued") return e;
      return { ...e, status: state.status, reason: state.reason };
    });
  }
}

// Add saved mode transitions (`task_to_chat` / `chat_to_task`) when the GUI
// journal does not contain them, for example for terminal-run conversations.
function addModeTransitions(groups: Group[], modeTransitions: ModeTransition[]) {
  const shown = new Map<number, Group>();
  for (const group of groups) {
    if (group.modeChange) shown.set(group.modeChange.number, group);
  }
  for (const mt of [...modeTransitions].sort((a, b) => a.number - b.number)) {
    const existing = shown.get(mt.number);
    if (existing?.modeChange) {
      if (mt.text !== undefined && existing.modeChange.text !== mt.text) {
        existing.modeChange = { ...existing.modeChange, text: mt.text };
      }
      continue;
    }
    const modeChange: ModeChangeEntry = {
      type: "mode_change",
      number: mt.number,
      kind: mt.kind,
      after_turn_number: mt.after_turn_number,
      after_chat_turn: mt.after_chat_turn,
      previous_status: mt.previous_status,
      reviews: mt.reviews,
      max_reviews: mt.max_reviews,
      resume_planned: mt.resume_planned,
      text: mt.text,
      restored: true,
      key: MODE_CHANGE_KEY_BASE - mt.number,
    };
    let at = groups.findIndex(
      (g, i) =>
        i > 0 &&
        ((g.turn !== null && !g.turn.chat && g.turn.number > mt.after_turn_number) ||
          (g.turn !== null && g.turn.chat && g.turn.number > mt.after_chat_turn) ||
          (g.reopen != null && g.reopen.turn_number > mt.after_turn_number) ||
          (g.modeChange != null && g.modeChange.number > mt.number)),
    );
    if (at < 0) at = groups.length;
    groups.splice(at, 0, { turn: null, modeChange, entries: [] });
  }
}

// Remove the two legacy `note` entries that earlier mash versions wrote when
// continuing a completed conversation, so that restored follow-ups are not
// shown twice or bundled into the previous turn.
function stripLegacyReopenNotes(group: Group | undefined, text: string) {
  if (!group) return;
  for (let i = 0; i < group.entries.length - 1; i++) {
    const first = group.entries[i];
    const second = group.entries[i + 1];
    if (
      first.type === "note" &&
      first.text.startsWith("Continued conversation ") &&
      first.text.endsWith("Follow-up instructions for both roles:") &&
      second.type === "note" &&
      second.text === text
    ) {
      group.entries.splice(i, 2);
      return;
    }
  }
}

// Add saved follow-ups that the GUI journal does not have: a conversation
// continued from the terminal, or a journal from an earlier mash version.
function addReopenings(groups: Group[], reopenings: Reopening[], chatAfterTurn: (group: Group) => number) {
  const shown = new Map<number, Group>();
  for (const group of groups) {
    if (group.reopen) shown.set(group.reopen.number, group);
  }
  reopenings.forEach((record, idx) => {
    const number = idx + 1;
    const existing = shown.get(number);
    if (existing?.reopen) {
      if (existing.reopen.text !== record.text) {
        existing.reopen = { ...existing.reopen, text: record.text };
      }
      return;
    }
    const reopen: ReopenEntry = {
      type: "reopen",
      number,
      turn_number: record.turn_number,
      text: record.text,
      restored: true,
      key: REOPEN_KEY_BASE - number,
    };
    let at = groups.findIndex(
      (g, i) =>
        i > 0 &&
        ((g.turn !== null && !g.turn.chat && g.turn.number > record.turn_number) ||
          (g.turn !== null && g.turn.chat && chatAfterTurn(g) >= record.turn_number) ||
          (g.reopen != null &&
            (g.reopen.turn_number > record.turn_number || (g.reopen.turn_number === record.turn_number && g.reopen.number > number))) ||
          (g.modeChange != null && g.modeChange.after_turn_number >= record.turn_number)),
    );
    if (at < 0) at = groups.length;
    if (at > 0) stripLegacyReopenNotes(groups[at - 1], record.text);
    groups.splice(at, 0, { turn: null, reopen, entries: [] });
  });
}

let keySeq = 1;

export function applyEvent(entries: Entry[], event: MashEvent): Entry[] {
  const last = entries[entries.length - 1];
  const closeLast = () => (last?.open ? [...entries.slice(0, -1), { ...last, open: false }] : entries);
  if (event.type === "steer_status") {
    const at = entries.findIndex((e) => e.type === "steer" && e.number === event.number && e.steer_id === event.steer_id);
    const e = entries[at];
    if (e?.type === "steer") {
      const next = entries.slice();
      next[at] = event.status === "promoted" ? { ...event, key: e.key }
        : { ...e, status: event.status, reason: event.reason };
      return next;
    }
    // A partial journal can contain only the status. Keep it for history
    // reconciliation without separating a stream from its final block.
    const next = entries.slice();
    next.splice(entries.length - (last?.open ? 1 : 0), 0, { ...event, key: keySeq++ });
    return next;
  }
  if (event.type === "steer" && entries.some((e) =>
      e.type === "steer" && e.number === event.number && e.steer_id === event.steer_id)) return entries;
  if (event.type === "stream") {
    const same =
      last &&
      last.type === "stream" &&
      last.open &&
      last.role === event.role &&
      last.kind === event.kind &&
      (last.tool_id ?? null) === (event.tool_id ?? null);
    if (event.final) {
      // The complete block replaces the live chunks of the same block.
      if (same) return [...entries.slice(0, -1), { ...last, text: event.text, open: false }];
      return [...closeLast(), { ...event, key: keySeq++, open: false }];
    }
    if (same) return [...entries.slice(0, -1), { ...last, text: last.text + event.text }];
    return [...closeLast(), { ...event, key: keySeq++, open: true }];
  }
  if (event.type === "stream_end") return closeLast();
  return [...closeLast(), { ...event, key: keySeq++ }];
}

// Return the turn number in an exchange log path, for example turn-003-review-log.md.
export function turnOfPath(path: string): number | null {
  const match = /turn-(\d+)-(?:implementation|review)-log\.md$/.exec(path);
  return match ? Number(match[1]) : null;
}

/**
 * Group the timeline entries by turn. Add each accepted log that the saved
 * timeline does not show.
 *
 * The canonical accepted logs are the record. The GUI journal can be missing
 * (a conversation that the terminal ran) or incomplete (a worker that stopped
 * before it saved the `log` event). A log card always shows the canonical text.
 */
export function timelineGroups(
  entries: Entry[],
  logs: AcceptedLog[],
  chat: ChatTurn[] = [],
  reopenings: Reopening[] = [],
  modeTransitions: ModeTransition[] = [],
  taskSteers: TaskSteer[] = [],
  acceptedTurns: Summary["accepted_turns"] = [],
): Group[] {
  const canonical = new Map(logs.map((log) => [`${log.turn_number}:${log.role}`, log]));
  const chatByNumber = new Map(chat.map((t) => [t.number, t]));
  const chatAfterTurn = (group: Group): number => {
    if (group.chat?.after_turn_number != null) return group.chat.after_turn_number;
    if (group.turn?.chat) {
      const saved = chatByNumber.get(group.turn.number);
      if (saved?.after_turn_number != null) return saved.after_turn_number;
      const prior = [...modeTransitions]
        .filter((mt) => mt.kind === "task_to_chat" && mt.after_chat_turn < group.turn!.number)
        .sort((a, b) => b.number - a.number)[0];
      if (prior) return prior.after_turn_number;
    }
    return 0;
  };
  const groups: Group[] = [{ turn: null, entries: [] }];
  for (const entry of entries) {
    if (entry.type === "steer_status") continue;
    if (entry.type === "turn") groups.push({ turn: entry, entries: [] });
    else if (entry.type === "reopen") groups.push({ turn: null, reopen: entry, entries: [] });
    else if (entry.type === "mode_change") groups.push({ turn: null, modeChange: entry, entries: [] });
    else groups[groups.length - 1].entries.push(entry);
  }
  const shown = new Set<string>();
  for (const group of groups) {
    if (isChatGroup(group)) continue;
    group.entries = group.entries.flatMap((entry): Entry[] => {
      if (entry.type !== "log") return [entry];
      const number = turnOfPath(entry.path) ?? group.turn?.number;
      if (number == null) return [entry];
      const key = `${number}:${entry.role}`;
      if (shown.has(key)) return [];
      shown.add(key);
      const log = canonical.get(key);
      if (turnOfPath(entry.path) != null && (!log || log.text === entry.text)) return [entry];
      const accepted: LogEntry = { ...entry, acceptedTurn: number, text: log?.text ?? entry.text };
      return [accepted];
    });
  }
  // Keep a position for an accepted turn even if its log is unavailable.
  const savedTurns = new Map(acceptedTurns.map((turn) => [turn.turn_number, turn]));
  for (const log of logs) savedTurns.set(log.turn_number, log);
  // A switch to Chat can be the only record of a stopped terminal turn.
  for (const change of modeTransitions) {
    const number = change.after_turn_number;
    if (change.kind === "task_to_chat" && change.previous_turn_phase === "running" &&
        change.previous_role && number > 0 && !savedTurns.has(number)) {
      savedTurns.set(number, { turn_number: number, role: change.previous_role });
    }
  }
  for (const { turn_number: number, role } of [...savedTurns.values()].sort((a, b) => a.turn_number - b.turn_number)) {
    const key = `${number}:${role}`;
    if (shown.has(key)) continue;
    const log = canonical.get(key);
    // Negative keys do not conflict with the keys of live and saved events.
    const base = -(number * 4 + (role === "reviewer" ? 2 : 0));
    const entry: LogEntry | null = log ? { type: "log", role, path: log.path, text: log.text, key: base - 1, acceptedTurn: number } : null;
    let index = -1;
    for (let i = groups.length - 1; i > 0; i--) {
      if (groups[i].turn?.number === number && !isChatGroup(groups[i])) {
        index = i;
        break;
      }
    }
    if (index > 0) {
      if (entry) groups[index].entries.push(entry);
      continue;
    }
    const turn: TurnEntry = { type: "turn", role, provider: "", model: null, number, record: "", restored: true, key: base - 2 };
    let at = groups.findIndex(
      (g, i) =>
        i > 0 &&
        ((g.turn !== null && !g.turn.chat && g.turn.number > number) ||
          (g.turn !== null && g.turn.chat && chatAfterTurn(g) >= number) ||
          (g.reopen != null && g.reopen.turn_number >= number) ||
          (g.modeChange != null && g.modeChange.after_turn_number >= number)),
    );
    if (at < 0) at = groups.length;
    groups.splice(at, 0, { turn, entries: entry ? [entry] : [] });
  }
  addReopenings(groups, reopenings, chatAfterTurn);
  addModeTransitions(groups, modeTransitions);
  addChatTurns(groups, chat, chatAfterTurn);
  reconcileSteers(groups, entries, chat, taskSteers);
  const result = groups.filter((g) => g.turn || g.reopen || g.modeChange || g.entries.length);
  const anchored = new Set<number>();
  const chatAnchored = new Set<number>();
  for (let i = result.length - 1; i >= 0; i--) {
    const number = result[i].turn?.number;
    if (number == null) continue;
    if (isChatGroup(result[i])) {
      if (chatAnchored.has(number)) continue;
      chatAnchored.add(number);
      result[i].chatAnchor = true;
      continue;
    }
    if (anchored.has(number)) continue;
    anchored.add(number);
    result[i].anchor = true;
  }
  return result;
}

function sameOptionalEntry<T extends Entry>(
  a: T | null | undefined,
  b: T | null | undefined,
  sameSynthesized: (x: T, y: T) => boolean,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.key < 0 && b.key < 0 && a.key === b.key && sameSynthesized(a, b);
}

function sameGroupEntry(a: Entry, b: Entry): boolean {
  if (a === b) return true;
  if (a.type === "log" && b.type === "log" && a.key === b.key) {
    return a.role === b.role && a.path === b.path && a.text === b.text
      && (a as LogEntry).acceptedTurn === (b as LogEntry).acceptedTurn;
  }
  if (a.key >= 0 || b.key >= 0 || a.key !== b.key || a.type !== b.type) return false;
  if (a.type === "steer" && b.type === "steer") {
    return a.number === b.number && a.steer_id === b.steer_id && a.text === b.text
      && a.status === b.status && a.reason === b.reason;
  }
  if (a.type === "message" && b.type === "message") {
    return a.number === b.number && a.text === b.text;
  }
  if (a.type === "stream" && b.type === "stream") {
    return a.role === b.role && a.kind === b.kind && a.text === b.text && a.final === b.final;
  }
  return false;
}

function sameGroup(a: Group, b: Group): boolean {
  if (a === b) return true;
  if (a.anchor !== b.anchor || a.chatAnchor !== b.chatAnchor || a.chat !== b.chat) return false;
  if (
    !sameOptionalEntry(
      a.turn,
      b.turn,
      (x, y) => x.role === y.role && x.number === y.number && x.restored === y.restored && x.chat === y.chat,
    )
  ) {
    return false;
  }
  if (
    !sameOptionalEntry(
      a.reopen,
      b.reopen,
      (x, y) => x.number === y.number && x.turn_number === y.turn_number && x.text === y.text,
    )
  ) {
    return false;
  }
  if (
    !sameOptionalEntry(
      a.modeChange,
      b.modeChange,
      (x, y) => x.number === y.number && x.kind === y.kind && x.text === y.text,
    )
  ) {
    return false;
  }
  if (a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i++) {
    if (!sameGroupEntry(a.entries[i], b.entries[i])) return false;
  }
  return true;
}

// Reuse unchanged Group objects (and their entries arrays) from the previous
// render so memoized completed sections do not recompute during live streaming.
export function stabilizeGroups(prev: Group[], next: Group[]): Group[] {
  if (prev.length === 0) return next;
  let allSame = prev.length === next.length;
  const stabilized = next.map((group, idx) => {
    const old = prev[idx];
    if (old && sameGroup(old, group)) return old;
    allSame = false;
    return group;
  });
  return allSame ? prev : stabilized;
}

export interface FollowUpItem {
  number: number;
  turn_number: number;
  text: string;
}

// Merge saved reopenings with live `reopen` events, in follow-up order.
export function followUps(entries: Entry[], reopenings: Reopening[] = []): FollowUpItem[] {
  const merged = new Map<number, FollowUpItem>();
  reopenings.forEach((record, idx) => {
    merged.set(idx + 1, { number: idx + 1, turn_number: record.turn_number, text: record.text });
  });
  for (const entry of entries) {
    if (entry.type !== "reopen") continue;
    if (!merged.has(entry.number)) {
      merged.set(entry.number, { number: entry.number, turn_number: entry.turn_number, text: entry.text });
    }
  }
  return [...merged.values()].sort((a, b) => a.number - b.number);
}

// Only the last attempt has a navigation target. Count it once, including
// when Task and Chat have the same local turn number. Keep IDs unchanged.
export function conversationTurnNumbers(groups: Group[]) {
  const task = new Map<number, number>();
  const chatAfterTask = new Map<number, number>();
  // A stopped turn may have no journal entry or log. Its ID still counts.
  let lastTask = 0;
  let lastChat = 0;
  for (const { turn, anchor, chatAnchor, chat: record } of groups) {
    if (turn && anchor) {
      lastTask = turn.number;
      task.set(lastTask, lastTask + lastChat);
    } else if (turn && chatAnchor) {
      lastChat = turn.number;
      lastTask = record?.after_turn_number ?? lastTask;
      chatAfterTask.set(lastChat, lastTask);
    }
  }
  return {
    task(number: number) {
      const known = task.get(number);
      if (known != null) return known;
      // Saved Q&A can refer to a stopped turn missing from the timeline.
      for (const [chat, after] of chatAfterTask) {
        if (after >= number) return number + chat - 1;
      }
      return number + lastChat;
    },
    chat: (number: number) => number + (chatAfterTask.get(number) ?? lastTask),
  };
}

export type LedgerItem =
  | { kind: "accepted"; turn_number: number; role: Role }
  | { kind: "live" | "stopped"; turn_number: number; role: Role }
  | { kind: "next"; role: Role }
  | { kind: "user"; target: string; text: string; followUp?: number }
  | { kind: "chat"; number: number; target: string; record?: ChatTurn | null; provider: string; model: string | null };

type LedgerSummary = Pick<Summary, "accepted_turns" | "turn_number" | "turn_phase" | "current_role" | "next_role" | "incomplete" | "task" | "chat_origin">;

// Use the same reconciled sections as Timeline. Task and Chat have separate
// number sequences, so sorting their turns together would change the order.
export function ledgerItems(
  summary: LedgerSummary,
  groups: Group[],
  conversion?: Conversion,
  history?: Pick<ReferenceQaHistory, "inlineAnswers" | "restoredOnly">,
): LedgerItem[] {
  const items: LedgerItem[] = [];
  const user = (target: string, text: string) => items.push({ kind: "user", target, text });
  if (summary.task && !summary.chat_origin) user("task-request", summary.task);

  // A confirmed form can include multiple questions, edits and a confirmation.
  // Give its single answer card one pill. Permissions are separate controls.
  const restored = new Map<string, ReferenceQaItem[]>();
  const answerText = (qa: Pick<ReferenceQaItem, "combinedAnswer" | "items">) =>
    qa.combinedAnswer ?? qa.items.map((pair) => pair.answer).join(" ");
  const answer = (qa: ReferenceQaItem) => user(`qa-${qa.id}`, answerText(qa));
  for (const qa of history?.restoredOnly ?? []) {
    const key = qa.anchor ?? "";
    const list = restored.get(key) ?? [];
    list.push(qa);
    restored.set(key, list);
  }
  // Records without a known turn appear with the saved Q&A section at the top.
  restored.get("")?.forEach(answer);

  const accepted = new Set(summary.accepted_turns.map((t) => t.turn_number));
  let live = false;
  for (const group of groups) {
    const { turn, reopen, modeChange, entries } = group;
    if (reopen) items.push({ kind: "user", target: `followup-${reopen.number}`, text: reopen.text, followUp: reopen.number });
    if (modeChange?.kind === "chat_to_task" && modeChange.text) {
      user(`mode-instructions-${modeChange.number}`, modeChange.text);
    }

    let anchor: string | undefined;
    if (turn && group.anchor) {
      anchor = `turn-${turn.number}`;
      if (accepted.has(turn.number) || entries.some((e) => e.type === "log")) {
        accepted.add(turn.number);
        items.push({ kind: "accepted", turn_number: turn.number, role: turn.role });
      } else if (summary.turn_phase === "running" && summary.turn_number === turn.number) {
        items.push({ kind: "live", turn_number: turn.number, role: turn.role });
        live = true;
      } else {
        items.push({ kind: "stopped", turn_number: turn.number, role: turn.role });
      }
    } else if (turn && group.chatAnchor) {
      anchor = `chat-turn-${turn.number}`;
      const message = entries.find((e) => e.type === "message");
      if (message?.text) user(anchor, message.text);
    }

    let reply: Entry | undefined;
    for (const entry of entries) {
      if (entry.type === "instructions" || entry.type === "steer") user(`user-${entry.key}`, entry.text);
      if (entry.type === "request") {
        const qa = history?.inlineAnswers.get(entry.key);
        if (qa) user(`qa-journal-${qa.key}`, answerText(qa));
      }
      if (entry.type === "stream" && entry.kind === "Agent") reply = entry;
    }
    if (anchor) restored.get(anchor)?.forEach(answer);
    if (turn && group.chatAnchor) {
      items.push({
        kind: "chat", number: turn.number, record: group.chat,
        provider: turn.provider || group.chat?.provider || "",
        model: turn.model || group.chat?.model || null,
        target: reply ? `agent-${reply.key}` : `chat-response-${turn.number}`,
      });
      if (conversion?.text && conversion.chat_turns === turn.number) user("review-instructions", conversion.text);
    }
  }
  // The summary can arrive before the live turn event.
  if (!live && summary.turn_phase === "running" && summary.current_role && !accepted.has(summary.turn_number)) {
    items.push({ kind: "live", turn_number: summary.turn_number, role: summary.current_role });
  } else if (!live && summary.incomplete && summary.next_role) {
    items.push({ kind: "next", role: summary.next_role });
  }
  return items;
}

/**
 * Keep the newer worker status. Each status from `mash serve` has a version.
 * A `conversation.get` response can arrive after a newer `worker` notification.
 */
export function newerWorker(current: WorkerStatus | undefined, incoming: WorkerStatus): WorkerStatus {
  if (current && current.version != null && incoming.version != null && incoming.version < current.version) return current;
  return incoming;
}

/**
 * Merge two lists of accepted logs by turn and role. A `conversation.get`
 * response can be older than a live `log` event, so keep the logs of both
 * lists. When both lists have a log, use the text of `incoming` (the
 * canonical text from the response).
 */
export function mergeLogs(current: AcceptedLog[], incoming: AcceptedLog[]): AcceptedLog[] {
  const merged = new Map<string, AcceptedLog>();
  for (const log of current) merged.set(`${log.turn_number}:${log.role}`, log);
  for (const log of incoming) merged.set(`${log.turn_number}:${log.role}`, log);
  return [...merged.values()].sort((a, b) => a.turn_number - b.turn_number || (a.role === b.role ? 0 : a.role === "implementer" ? -1 : 1));
}

// Return the accepted logs in a list of `log` events. Mash sends a `log`
// event only after it accepts the log, with the canonical text.
export function logsFromEvents(events: MashEvent[]): AcceptedLog[] {
  const logs: AcceptedLog[] = [];
  for (const event of events) {
    if (event.type !== "log") continue;
    const number = turnOfPath(event.path);
    if (number != null) logs.push({ turn_number: number, role: event.role, path: event.path, text: event.text });
  }
  return logs;
}

/**
 * The accepted logs after a `conversation.get` response.
 *
 * The response reads the conversation state before the journal. A log can be
 * accepted between the two reads, so the saved `events` can have a log that
 * `logs` does not have. A live event can also be newer than the response.
 * Thus merge all four sources by turn and role. The response `logs` text wins.
 */
export function loadedLogs(open: AcceptedLog[], saved: MashEvent[], live: MashEvent[], response: AcceptedLog[]): AcceptedLog[] {
  return mergeLogs(mergeLogs(open, logsFromEvents([...saved, ...live])), response);
}

// Keep the newer saved conversation state. `updated_at` is an ISO time in UTC.
export function newerSummary<T extends { updated_at: string }>(current: T | undefined, incoming: T): T {
  return current && current.updated_at > incoming.updated_at ? current : incoming;
}

// One part of a chat turn view: an entry that stays visible, or a group of
// consecutive entries that the view collapses (tool calls, tool output,
// reasoning, and mash notes).
export type ChatPart = { kind: "actions"; entries: Entry[] } | { kind: "entry"; entry: Entry };

// Split the entries of a chat turn. `message` is the user message. `reply` is
// the canonical saved reply when available, or the Agent text assembled from
// the entries with one empty line between two blocks.
export function chatParts(entries: Entry[], record?: ChatTurn | null): { message: string | null; parts: ChatPart[]; reply: string } {
  let message: string | null = null;
  const parts: ChatPart[] = [];
  const replies: string[] = [];
  for (const entry of entries) {
    if (entry.type === "message") {
      message ??= entry.text;
      continue;
    }
    const agent = entry.type === "stream" && entry.kind === "Agent";
    if (agent) replies.push(entry.text.replace(/^\n+|\n+$/g, ""));
    if (agent || entry.type === "steer" || entry.type === "error" || entry.type === "request" || entry.type === "answered" || entry.type === "log") {
      parts.push({ kind: "entry", entry });
      continue;
    }
    const last = parts[parts.length - 1];
    if (last?.kind === "actions") last.entries.push(entry);
    else parts.push({ kind: "actions", entries: [entry] });
  }
  const assembled = replies.filter((r) => r.trim()).join("\n\n");
  return { message, parts, reply: record?.reply || assembled };
}

// The outcomes of chat turns that ended while a view was open, by chat turn
// number. The saved records of the view are older than these turns.
export type ChatOutcomes = Record<number, ChatOutcome>;

type ChatSummary = Pick<Summary, "chat" | "chat_turn_count" | "last_chat_outcome">;

// Promotion saves two turns in one operation. The summary already refers
// to the next turn when the old reply is saved.
export function recordPromotion(outcomes: ChatOutcomes, event: MashEvent): ChatOutcomes {
  if (event.type !== "steer_status" || event.status !== "promoted" || outcomes[event.number] === "replied") return outcomes;
  return { ...outcomes, [event.number]: "replied" };
}

// A provider can report its default only after dispatch. Keep the model with
// that Chat event when the user changes providers or starts another turn.
export function recordChatModel(entries: Entry[], run: Summary["last_chat_run"]): Entry[] {
  if (!run?.model) return entries;
  const index = entries.findLastIndex((e) => e.type === "turn" && e.chat && e.number === run.number);
  const turn = entries[index];
  if (turn?.type !== "turn" || turn.model || turn.provider !== run.provider) return entries;
  const next = entries.slice();
  next[index] = { ...turn, model: run.model };
  return next;
}

// Record the outcome of the latest chat turn from a new conversation summary.
// Return the same object when nothing changes.
export function recordChatOutcome(outcomes: ChatOutcomes, summary: ChatSummary): ChatOutcomes {
  const number = summary.chat_turn_count;
  const outcome = summary.last_chat_outcome;
  if (!number || !outcome || outcomes[number] === outcome) return outcomes;
  return { ...outcomes, [number]: outcome };
}

// The state of one chat turn in the view. `unknown`: the turn has no outcome
// and does not run, so its process stopped (recovery marks it interrupted).
export function chatTurnState(
  number: number,
  record: ChatTurn | null | undefined,
  outcomes: ChatOutcomes,
  summary: ChatSummary | undefined,
  busy: boolean,
): { running: boolean; outcome: ChatOutcome | "unknown" | null } {
  const latest = !!summary && number === summary.chat_turn_count;
  const running = latest && busy && !!summary?.chat;
  // The summary is the newest source, then the outcomes seen live, then the saved record.
  const outcome = (latest ? summary?.last_chat_outcome : null) ?? outcomes[number] ?? record?.outcome ?? null;
  return { running, outcome: outcome ?? (running ? null : "unknown") };
}

// The summary shown in the sidebar, with the live worker state.
export function conversationState(
  summary: Pick<Summary, "status" | "blockers" | "chat">,
  worker: WorkerStatus | undefined,
): "waiting" | "running" | "blocked" | "done" | "stopped" | "aborted" | "ready" {
  if (worker?.pending_request) return "waiting";
  if (worker?.busy) return "running";
  if (summary.status === "completed") return "done";
  if (summary.status === "aborted") return "aborted";
  if (summary.status === "interrupted") return "stopped";
  if (!summary.chat && summary.blockers) return "blocked";
  return "ready";
}

// Whether the header Add/Bring back reviewer button is enabled in chat mode (TC-30).
export function canReinstateOrAddReviewer(summary: Pick<Summary, "has_task_to_chat" | "chat_turn_count">, editable: boolean): boolean {
  return editable && (!!summary.has_task_to_chat || summary.chat_turn_count > 0);
}

// Whether follow-up instructions are required when reinstating the reviewer (TC-22, TC-32).
export function reinstateInstructionsRequired(
  summary: Pick<Summary, "has_task_to_chat" | "chat_turn_count">,
  modeTransitions: ModeTransition[],
): boolean {
  if (!summary.has_task_to_chat) return false;
  const latest = [...modeTransitions].reverse().find((t) => t.kind === "task_to_chat");
  if (!latest) return false;
  return latest.previous_status === "completed" && summary.chat_turn_count - latest.after_chat_turn === 0;
}

// Roles with an active saved-session resume failure eligible for `reset_session` (TC-20, TC-31).
export function resumeRecoveryRoles(
  summary: Pick<Summary, "chat" | "has_saved_session" | "resume_error">,
): Role[] {
  const roles: Role[] = summary.chat ? ["implementer"] : ["implementer", "reviewer"];
  return roles.filter((role) => Boolean(summary.resume_error?.[role] && summary.has_saved_session?.[role]));
}

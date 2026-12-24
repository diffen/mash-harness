// New conversation drafts. A project can have many drafts. Drafts are only a GUI
// setting. The CLI does not use them. No runtime imports except other lib
// files, so `npm test` can run it in Node.

import { attachmentsLabel, readAttachments } from "./attachments.ts";
import type { ConversationMode, Defaults, Role, RoleChoice, Roles } from "./types";

const ROLE_NAMES: readonly Role[] = ["implementer", "reviewer"];
export const DRAFTS_KEY = "mash.drafts";
const VERSION = 2;

// A draft keeps its mode and the values that the user changed.
// The other values follow the saved defaults.
export interface Draft {
  project: string; // The project path.
  task?: string; // Absent when empty.
  attachments?: string[]; // Absolute paths of the attached files. Absent when empty.
  mode?: ConversationMode;
  brainstorm?: Defaults["brainstorm"];
  brainstorm_yolo?: boolean;
  chat_agent?: RoleChoice;
  chat_yolo?: boolean;
  roles?: Partial<Roles>; // Task choices. Older drafts used reviewer: null for chat.
  max_reviews?: number;
  yolo?: boolean;
  debug?: boolean;
  created_at: string; // ISO time. The sidebar shows the newest draft first.
  updated_at: string; // ISO time. Used for diagnostics.
}

export type Drafts = Record<string, Draft>; // by draft ID

export type DraftPatch = Partial<Omit<Draft, "project" | "created_at" | "updated_at">>;

// The fields that are not form values.
const META_KEYS = new Set(["project", "created_at", "updated_at"]);

// A new draft ID. The draft exists only after the first change in its form.
export function newDraftId(now: () => number = Date.now, random: () => number = Math.random): string {
  return `d${now().toString(36)}${random().toString(36).slice(2, 10)}`;
}

// The open view. With `conversation: null` and `view: "search"`, the search
// screen is open for `project`. Otherwise, with `conversation: null`, the new
// conversation form is open for the draft `draft`. The draft exists only after the
// first change in the form.
export type Selection =
  | { project: string; conversation: string; draft?: undefined; view?: undefined }
  | { project: string; conversation: null; draft?: string; view?: undefined }
  | { project: string; conversation: null; view: "search"; draft?: undefined }
  | null;

// A blank new conversation form in a project.
export function newTaskSelection(project: string, id: string = newDraftId()): Selection {
  return { project, conversation: null, draft: id };
}

// The Search conversations screen in a project.
export function searchTasksSelection(project: string): Selection {
  return { project, conversation: null, view: "search" };
}

// A form needs a draft ID. Give a new one to a form selection without it.
export function withDraftId(selection: Selection, id: () => string = newDraftId): Selection {
  if (!selection || selection.conversation || selection.draft || selection.view === "search") return selection;
  return newTaskSelection(selection.project, id());
}

// Read the saved selection (localStorage "mash.selection"). A form selection
// from version 1 has no draft ID. It opens the draft that version 1 kept for
// the project (see parseDrafts).
export function parseSelection(text: string | null | undefined, id: () => string = newDraftId): Selection {
  let value: unknown;
  try {
    value = JSON.parse(text || "null");
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.project !== "string" || !v.project) return null;
  const conversation = typeof v.conversation === "string" && v.conversation ? v.conversation : null;
  if (conversation) return { project: v.project, conversation };
  if (v.view === "search") return searchTasksSelection(v.project);
  const draft = typeof v.draft === "string" && v.draft ? v.draft : `v1:${v.project}`;
  return withDraftId({ project: v.project, conversation: null, draft }, id);
}

export interface FormValues {
  brainstorm?: Defaults["brainstorm"];
  task: string;
  attachments: string[];
  roles: Roles;
  max_reviews: number;
  yolo: boolean;
  debug: boolean;
}

const EMPTY_ROLE: RoleChoice = { provider: null, model: null, effort: null };

// Before mode tabs, a draft used the reviewer to select the mode. Move the
// old single-agent choices to Chat before a mode switch can hide them.
function draftWithMode(defaults: Defaults | null | undefined, draft: Draft): Draft {
  if (draft.mode) return draft;
  const reviewer = draft.roles?.reviewer === undefined ? defaults?.roles.reviewer : draft.roles.reviewer;
  const mode = reviewer === null ? "chat" : "task";
  if (mode === "task") return { ...draft, mode };
  const { roles, yolo, ...rest } = draft;
  return {
    ...rest, mode,
    ...(roles?.implementer && { chat_agent: roles.implementer }),
    ...(yolo !== undefined && { chat_yolo: yolo }),
  };
}

// Only the active mode supplies settings to conversation.start.
export function formValues(defaults: Defaults | null | undefined, saved: Draft | undefined): FormValues {
  const draft = saved && draftWithMode(defaults, saved);
  const mode = draft?.mode ?? defaults?.default_mode;
  const chat = mode === "chat";
  const panel = mode === "brainstorm";
  const roles: Roles = chat
    ? { implementer: draft?.chat_agent ?? defaults?.chat_agent ?? EMPTY_ROLE, reviewer: null }
    : {
        implementer: draft?.roles?.implementer ?? defaults?.roles.implementer ?? EMPTY_ROLE,
        reviewer: draft?.roles?.reviewer ?? defaults?.roles.reviewer ?? EMPTY_ROLE,
      };
  return {
    ...(panel && { brainstorm: draft?.brainstorm ?? defaults?.brainstorm ?? emptyPanel() }),
    task: draft?.task ?? "",
    attachments: draft?.attachments ?? [],
    roles,
    max_reviews: draft?.max_reviews ?? defaults?.max_reviews ?? 7,
    yolo: panel
      ? draft?.brainstorm_yolo ?? defaults?.brainstorm_yolo ?? false
      : chat
        ? draft?.chat_yolo ?? defaults?.chat_yolo ?? false
        : draft?.yolo ?? defaults?.yolo ?? false,
    debug: draft?.debug ?? false,
  };
}

// A review limit that a draft can keep: a whole number, 0 or more. The form
// shows 0 when the user clears the field. Only a limit of 1 or more can start.
export function isReviewLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// The review limit from the text of the number field. A fraction becomes the
// whole number below it, and text that is not a number becomes 0.
export function reviewLimitFromInput(text: string): number {
  const value = Math.trunc(Number(text));
  return isReviewLimit(value) ? value : 0;
}

// True when the form starts a chat: a conversation without a reviewer.
export function isChat(values: Pick<FormValues, "roles">): boolean {
  return values.roles.reviewer === null;
}

export function emptyPanel() {
  return { members: [{ ...EMPTY_ROLE }, { ...EMPTY_ROLE }], rounds: 1, length: "normal", independent: true };
}

// An attachment can start a conversation without text.
export function canStart(values: FormValues): boolean {
  if (!values.task.trim() && !values.attachments.length) return false;
  if (values.brainstorm) {
    const { members, rounds, limit = 10 } = values.brainstorm;
    return members.length >= 2 && members.every((m) => !!m.provider)
      && isReviewLimit(rounds) && rounds <= 10000
      && isReviewLimit(limit) && limit >= 1 && limit <= 10000;
  }
  const reviewer = values.roles.reviewer;
  return !!values.roles.implementer.provider
    && (reviewer === null || (!!reviewer.provider && isReviewLimit(values.max_reviews) && values.max_reviews > 0));
}

// Apply a change. A new draft gets `project` and `now` as its creation time.
// Remove the empty fields and an invalid review limit. Return undefined when no
// form value stays.
export function editDraft(saved: Draft | undefined, patch: DraftPatch, now: string, project: string, defaults: Defaults | null): Draft | undefined {
  const draft = saved && draftWithMode(defaults, saved);
  const defaultMode = defaults?.default_mode ?? "task";
  const next: Draft = {
    ...draft,
    mode: patch.mode ?? draft?.mode ?? defaultMode,
    project: draft?.project ?? project,
    created_at: draft?.created_at ?? now,
    updated_at: now,
  };
  if (patch.brainstorm) next.brainstorm = patch.brainstorm;
  if ("brainstorm_yolo" in patch) next.brainstorm_yolo = patch.brainstorm_yolo;
  if (patch.chat_agent) next.chat_agent = patch.chat_agent;
  if ("chat_yolo" in patch) next.chat_yolo = patch.chat_yolo;
  if ("task" in patch) next.task = patch.task;
  if ("attachments" in patch) next.attachments = patch.attachments;
  if (patch.roles) next.roles = { ...draft?.roles, ...patch.roles };
  if ("max_reviews" in patch) next.max_reviews = patch.max_reviews;
  if ("yolo" in patch) next.yolo = patch.yolo;
  if ("debug" in patch) next.debug = patch.debug;
  if (!next.task) delete next.task;
  if (!next.attachments?.length) delete next.attachments;
  if (next.roles) {
    for (const role of ROLE_NAMES) if (next.roles[role] === undefined) delete next.roles[role];
    if (!Object.keys(next.roles).length) delete next.roles;
  }
  // The same rule as parseDrafts, so that a reload shows the same value.
  if (!isReviewLimit(next.max_reviews)) delete next.max_reviews;
  for (const key of ["yolo", "chat_yolo", "debug"] as const) if (next[key] === undefined) delete next[key];
  return isBlank(next, defaultMode) ? undefined : next;
}

// True when the draft has text other than spaces.
export function hasTaskText(draft: Draft | undefined): boolean {
  return !!draft?.task?.trim();
}

// On edit, the default mode alone is not a change. On reload, keep saved
// mode choices even if the user has since changed the default.
export function isBlank(draft: Draft | undefined, defaultMode?: ConversationMode): boolean {
  if (!draft) return true;
  return Object.keys(draft).every((key) => META_KEYS.has(key) || (key === "mode" && draft.mode === defaultMode));
}

// The drafts of a project that the sidebar shows, newest first. Each draft
// shows, also a draft with only changed settings, so that the user can open it
// again. (A stored draft always has a form value: see editDraft and readDraft.)
export function projectDrafts(drafts: Drafts, project: string): [string, Draft][] {
  return Object.entries(drafts)
    .filter(([, d]) => d.project === project && !isBlank(d))
    .sort(([a, x], [b, y]) => (x.created_at < y.created_at ? 1 : x.created_at > y.created_at ? -1 : a < b ? -1 : 1));
}

// The name of a draft in the sidebar and in messages.
export function draftLabel(draft: Draft | undefined): string {
  const empty = draft?.mode === "brainstorm" ? "Brainstorm" : draft?.mode === "chat" ? "Chat" : draft?.mode === "task" ? "Task" : "No text";
  return draftTitle(draft?.task) || attachmentsLabel(draft?.attachments) || empty;
}

function choiceText(choice: RoleChoice): string {
  return [choice.provider ?? "no provider", choice.model ?? "default model", choice.effort ? `${choice.effort} effort` : null].filter(Boolean).join(" ");
}

// The settings that the draft changed, for the tooltip of its row.
export function draftSettings(draft: Draft | undefined): string[] {
  const out: string[] = [];
  if (draft?.mode) out.push(draft.mode === "brainstorm" ? "Brainstorm" : draft.mode === "chat" ? "Chat" : "Task");
  if (draft?.brainstorm) out.push(`Brainstorm · ${draft.brainstorm.members.length} agents`);
  if (draft?.brainstorm_yolo !== undefined) out.push(`Brainstorm YOLO: ${draft.brainstorm_yolo ? "on" : "off"}`);
  if (draft?.chat_agent) out.push(`Chat agent: ${choiceText(draft.chat_agent)}`);
  if (draft?.chat_yolo !== undefined) out.push(`Chat YOLO: ${draft.chat_yolo ? "on" : "off"}`);
  for (const role of ROLE_NAMES) {
    const choice = draft?.roles?.[role];
    if (choice) out.push(`${role === "implementer" ? "Implementer" : "Reviewer"}: ${choiceText(choice)}`);
    else if (choice === null) out.push("No reviewer (chat)");
  }
  if (draft?.max_reviews !== undefined) out.push(`Review limit: ${draft.max_reviews}`);
  if (draft?.yolo !== undefined) out.push(`${draft.mode ? "Task YOLO" : "YOLO"}: ${draft.yolo ? "on" : "off"}`);
  if (draft?.debug !== undefined) out.push(`Debug display: ${draft.debug ? "on" : "off"}`);
  return out;
}

// The first non-empty line, with spaces collapsed.
export function draftTitle(task: string | undefined): string {
  for (const line of (task ?? "").split(/\r?\n/)) {
    const text = line.replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  return "";
}

// Cut a text to `max` characters, with an ellipsis.
export function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, Math.max(0, max - 1)).trimEnd() + "…" : text;
}

function isRoleChoice(value: unknown): value is RoleChoice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (["provider", "model", "effort"] as const).every((k) => v[k] === null || typeof v[k] === "string");
}

function readDraft(value: unknown, project: unknown): Draft | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (typeof project !== "string" || !project) return undefined;
  const v = value as Record<string, unknown>;
  const updated = typeof v.updated_at === "string" ? v.updated_at : "";
  const draft: Draft = { project, created_at: typeof v.created_at === "string" ? v.created_at : updated, updated_at: updated };
  if (v.mode === "chat" || v.mode === "task" || v.mode === "brainstorm") draft.mode = v.mode;
  if (typeof v.brainstorm_yolo === "boolean") draft.brainstorm_yolo = v.brainstorm_yolo;
  const panel = v.brainstorm as Defaults["brainstorm"];
  if (
    panel &&
    Array.isArray(panel.members) &&
    panel.members.length >= 2 &&
    panel.members.every(isRoleChoice) &&
    isReviewLimit(panel.rounds) &&
    typeof panel.independent === "boolean" &&
    ["brief", "normal", "detailed"].includes(panel.length)
  )
    draft.brainstorm = { ...panel, members: panel.members.map(({ provider, model, effort }) => ({ provider, model, effort })) };
  if (isRoleChoice(v.chat_agent)) draft.chat_agent = v.chat_agent;
  if (typeof v.chat_yolo === "boolean") draft.chat_yolo = v.chat_yolo;
  if (typeof v.task === "string" && v.task) draft.task = v.task;
  const attachments = readAttachments(v.attachments);
  if (attachments.length) draft.attachments = attachments;
  if (v.roles && typeof v.roles === "object" && !Array.isArray(v.roles)) {
    const roles: Partial<Roles> = {};
    for (const role of ROLE_NAMES) {
      const choice = (v.roles as Record<string, unknown>)[role];
      if (isRoleChoice(choice)) roles[role] = { provider: choice.provider, model: choice.model, effort: choice.effort };
      else if (role === "reviewer" && choice === null) roles.reviewer = null;
    }
    if (Object.keys(roles).length) draft.roles = roles;
  }
  if (isReviewLimit(v.max_reviews)) draft.max_reviews = v.max_reviews;
  if (typeof v.yolo === "boolean") draft.yolo = v.yolo;
  if (typeof v.debug === "boolean") draft.debug = v.debug;
  return isBlank(draft) ? undefined : draft;
}

// Read the stored JSON. Drop the invalid drafts and fields. Return {} for bad
// JSON or an unknown version. Version 1 had one draft for each project, by
// project path. Each such draft gets the ID "v1:<project path>".
export function parseDrafts(text: string | null | undefined): Drafts {
  if (!text) return {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const { version, drafts } = data as { version?: unknown; drafts?: unknown };
  if ((version !== 1 && version !== VERSION) || !drafts || typeof drafts !== "object" || Array.isArray(drafts)) return {};
  const out: Drafts = {};
  for (const [key, value] of Object.entries(drafts)) {
    if (!key) continue;
    const draft = version === 1 ? readDraft(value, key) : readDraft(value, (value as { project?: unknown } | null)?.project);
    if (draft) out[version === 1 ? `v1:${key}` : key] = draft;
  }
  return out;
}

export function serializeDrafts(drafts: Drafts): string {
  return JSON.stringify({ version: VERSION, drafts });
}

export interface StorageLike {
  setItem(key: string, value: string): void;
}

export type SaveResult = { ok: true } | { ok: false; error: string };

// Write all drafts. Never throw.
export function saveDrafts(storage: StorageLike, drafts: Drafts): SaveResult {
  try {
    storage.setItem(DRAFTS_KEY, serializeDrafts(drafts));
    return { ok: true };
  } catch (e) {
    const error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    return { ok: false, error };
  }
}

export type Unsaved = Record<string, string>; // project path, by draft ID

export interface DraftChange {
  id: string;
  project: string;
}

// The drafts with changes that are not saved, after one write. A failed write
// adds `change` (null: a retry with no new change). A discarded draft stays in
// the record with its project, so that the project can show "Discard not
// saved". A successful write saves all drafts, so the result is empty.
// `started` and `ended` tell when the failure condition starts and ends, for
// the app log.
export function nextUnsaved(unsaved: Unsaved, change: DraftChange | null, result: SaveResult): { unsaved: Unsaved; started: boolean; ended: boolean } {
  const before = Object.keys(unsaved).length > 0;
  if (result.ok) return { unsaved: {}, started: false, ended: before };
  const next = change === null || unsaved[change.id] ? unsaved : { ...unsaved, [change.id]: change.project };
  const after = Object.keys(next).length > 0;
  return { unsaved: next, started: !before && after, ended: false };
}

export interface UndoTarget {
  id: string;
}

// True when Undo can put back the discarded draft: no draft has its ID now. A
// new draft in the same form (the same ID) must not be replaced.
export function canRestore(drafts: Drafts, undo: UndoTarget | null | undefined): boolean {
  return !!undo && !drafts[undo.id];
}

// ISO times from Python can have microseconds. Use milliseconds.
export function timeOf(iso: string): number {
  return Date.parse(iso.replace(/(\.\d{3})\d+/, "$1"));
}

export interface StartCandidate {
  id: string;
  workspace: string;
  task: string;
  created_at: string;
}

// After an unknown start result: the conversations in that project with the same
// trimmed request, created at or after the start request, newest first. A
// match is only a help to find the conversation. It does not prove that the draft
// started, so no caller removes a draft because of a match.
export function findPossibleStarts<T extends StartCandidate>(conversations: readonly T[], project: string, task: string, requestedAt: string): T[] {
  const text = task.trim();
  const since = timeOf(requestedAt);
  return conversations
    .filter((c) => c.workspace === project && c.task.trim() === text && timeOf(c.created_at) >= since)
    .sort((a, b) => timeOf(b.created_at) - timeOf(a.created_at));
}

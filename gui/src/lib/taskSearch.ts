// Pure helpers for the Search conversations screen. No runtime DOM imports, so
// `npm test` can run it in Node.

import type { SearchSource } from "./types";

export interface SearchSourceMeta {
  id: SearchSource;
  label: string;
  description: string;
  defaultChecked: boolean;
}

export const SEARCH_SOURCES: readonly SearchSourceMeta[] = [
  {
    id: "task",
    label: "Name and task description",
    description: "Conversation name, initial task text or first chat message.",
    defaultChecked: true,
  },
  {
    id: "follow_ups",
    label: "Follow-up instructions",
    description: "Reopen follow-ups, clarify notes, manual instructions, reviewer instructions, and later chat messages.",
    defaultChecked: true,
  },
  {
    id: "agent_responses",
    label: "Agent responses",
    description: "Text replies from providers and saved chat replies. Excludes tool calls, tool output, and debug logs.",
    defaultChecked: true,
  },
  {
    id: "implementer_logs",
    label: "Implementer logs",
    description: "Accepted implementation log files.",
    defaultChecked: true,
  },
  {
    id: "reviewer_logs",
    label: "Reviewer logs",
    description: "Accepted review log files.",
    defaultChecked: true,
  },
  {
    id: "questions_answers",
    label: "Questions and answers",
    description: "Questions from agents and your answers.",
    defaultChecked: true,
  },
  {
    id: "reasoning",
    label: "Agent reasoning",
    description: "Collapsed provider reasoning blocks.",
    defaultChecked: false,
  },
];

export const DEFAULT_SEARCH_SOURCES: readonly SearchSource[] = SEARCH_SOURCES.filter((s) => s.defaultChecked).map((s) => s.id);
export const ALL_SEARCH_SOURCES: readonly SearchSource[] = SEARCH_SOURCES.map((s) => s.id);

const SOURCE_LABELS = new Map<SearchSource, string>(SEARCH_SOURCES.map((s) => [s.id, s.label]));

export function sourceLabel(source: SearchSource): string {
  return SOURCE_LABELS.get(source) ?? source;
}

export interface ProjectSearchPrefs {
  query: string;
  sources: SearchSource[];
  includeHidden: boolean;
}

export interface SearchDefaults {
  search_sources: readonly SearchSource[];
  search_include_hidden: boolean;
}

export interface ProjectSearchState {
  query: string;
  // Explicit checkbox overrides for one project's Search conversations screen.
  // Absent fields follow the saved Search preferences.
  sources?: SearchSource[];
  includeHidden?: boolean;
}

export function normalizeSearchSources(sources: readonly SearchSource[]): SearchSource[] {
  const chosen = new Set(sources);
  return ALL_SEARCH_SOURCES.filter((id) => chosen.has(id));
}

export function defaultSearchSources(defaults?: Pick<SearchDefaults, "search_sources"> | null): SearchSource[] {
  const normalized = defaults?.search_sources ? normalizeSearchSources(defaults.search_sources) : [];
  return normalized.length > 0 ? normalized : [...DEFAULT_SEARCH_SOURCES];
}

export function defaultSearchIncludeHidden(defaults?: Pick<SearchDefaults, "search_include_hidden"> | null): boolean {
  return typeof defaults?.search_include_hidden === "boolean" ? defaults.search_include_hidden : true;
}

export function defaultSearchPrefs(defaults?: SearchDefaults | null): ProjectSearchPrefs {
  return {
    query: "",
    sources: defaultSearchSources(defaults),
    includeHidden: defaultSearchIncludeHidden(defaults),
  };
}

export function resolveSearchPrefs(
  defaults: SearchDefaults | null | undefined,
  state: ProjectSearchState | undefined,
): ProjectSearchPrefs {
  const base = defaultSearchPrefs(defaults);
  return {
    query: state?.query ?? base.query,
    sources: state?.sources ? normalizeSearchSources(state.sources) : base.sources,
    includeHidden: state?.includeHidden ?? base.includeHidden,
  };
}

// Merge a partial update into one project's search state. Values that match
// the saved Search preferences clear their override so future default changes
// apply cleanly.
export function patchSearchState(
  prev: ProjectSearchState | undefined,
  patch: Partial<ProjectSearchState>,
  defaults: SearchDefaults | null | undefined,
): ProjectSearchState {
  const next: ProjectSearchState = { query: "", ...prev, ...patch };
  if (next.sources === undefined || sameSources(next.sources, defaultSearchSources(defaults))) {
    delete next.sources;
  } else {
    next.sources = normalizeSearchSources(next.sources);
  }
  if (next.includeHidden === undefined || next.includeHidden === defaultSearchIncludeHidden(defaults)) {
    delete next.includeHidden;
  }
  return next;
}

export function toggleSearchSource(current: readonly SearchSource[], source: SearchSource, checked: boolean): SearchSource[] {
  const next = new Set(current);
  if (checked) next.add(source);
  else next.delete(source);
  return ALL_SEARCH_SOURCES.filter((id) => next.has(id));
}

export function sameSources(a: readonly SearchSource[], b: readonly SearchSource[]): boolean {
  const na = normalizeSearchSources(a);
  const nb = normalizeSearchSources(b);
  return na.length === nb.length && na.every((item, idx) => item === nb[idx]);
}

export interface TextPart {
  text: string;
  match: boolean;
}

// Split `text` into plain and matched pieces using half-open [start, end]
// highlight ranges. Clamps and skips malformed or overlapping ranges.
export function snippetSegments(text: string, highlights: readonly (readonly [number, number])[]): TextPart[] {
  if (!text) return [];
  if (!highlights.length) return [{ text, match: false }];

  // Python reports code points. A UTF-16 index can split an emoji.
  const points = Array.from(text);
  const valid = highlights
    .map(([s, e]) => [Math.max(0, Math.min(points.length, Math.trunc(s))), Math.max(0, Math.min(points.length, Math.trunc(e)))] as const)
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  if (!valid.length) return [{ text, match: false }];

  const merged: [number, number][] = [];
  for (const [s, e] of valid) {
    const prev = merged[merged.length - 1];
    if (prev && s <= prev[1]) {
      if (e > prev[1]) prev[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  const out: TextPart[] = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) out.push({ text: points.slice(cursor, s).join(""), match: false });
    out.push({ text: points.slice(s, e).join(""), match: true });
    cursor = e;
  }
  if (cursor < points.length) out.push({ text: points.slice(cursor).join(""), match: false });
  return out;
}

export interface ShortcutKeyEvent {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
}

function hasFindKeys(e: ShortcutKeyEvent, isMac: boolean): boolean {
  const modifier = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return modifier && !e.altKey && e.key.toLowerCase() === "f";
}

export function isSearchShortcut(e: ShortcutKeyEvent, isMac: boolean): boolean {
  return e.shiftKey && hasFindKeys(e, isMac);
}

export function isFindShortcut(e: ShortcutKeyEvent, isMac: boolean): boolean {
  return !e.shiftKey && hasFindKeys(e, isMac);
}

export type PendingScrollAction = "scroll" | "wait" | "clear";

// Decide how ConversationView handles a pending scroll target. Wait until the
// `conversation.get` started by the click has settled so a stale already-loaded
// view does not drop the request or scroll to an outdated section. Once settled,
// scroll if the element exists, or clear if it is still absent.
export function resolvePendingScroll(targetFound: boolean, settled: boolean): PendingScrollAction {
  if (!settled) return "wait";
  return targetFound ? "scroll" : "clear";
}

import { RenameButton } from "./RenameDialog";
import { useEffect, useMemo, useRef, useState } from "react";
import { EyeOff, MessageSquare, Search, Star, X } from "lucide-react";
import { call } from "../lib/backend";
import { draftTitle, timeOf } from "../lib/drafts";
import { taskLabel } from "../lib/attachments";
import {
  ALL_SEARCH_SOURCES,
  SEARCH_SOURCES,
  defaultSearchIncludeHidden,
  defaultSearchSources,
  resolveSearchPrefs,
  sameSources,
  snippetSegments,
  sourceLabel,
  toggleSearchSource,
} from "../lib/taskSearch";
import type { Project, SearchSnippet, Summary, TaskSearchHit, TaskSearchResponse, WorkerStatus } from "../lib/types";
import { useStore } from "../store";
import { IS_MAC } from "./PreferencesDialog";
import { DictateButton } from "./DictateButton";
import { StateMark, stateText } from "./Sidebar";
import { Button } from "./ui";

export const SEARCH_SHORTCUT = IS_MAC ? "Command-Shift-F" : "Control-Shift-F";

const EMPTY_CONVERSATIONS: Summary[] = [];
const DEBOUNCE_MS = 180;

function HighlightedText({ text, highlights }: { text: string; highlights: [number, number][] }) {
  const parts = snippetSegments(text, highlights);
  return (
    <>
      {parts.map((part, i) =>
        part.match ? (
          <mark key={i} className="rounded bg-wait-soft px-0.5 font-medium text-ink">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}

function rolesBrief(summary: Summary): string {
  const impl = summary.roles.implementer?.provider ?? "unknown";
  if (summary.chat || summary.roles.reviewer === null) return `${impl} (chat)`;
  const rev = summary.roles.reviewer?.provider ?? "unknown";
  return impl === rev ? impl : `${impl} · ${rev}`;
}

function formatUpdated(iso: string): string {
  const ms = timeOf(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function SnippetRow({ snippet, onOpen }: { snippet: SearchSnippet; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full flex-col gap-1 rounded-md border border-line/80 bg-base/70 px-3 py-2 text-left transition-colors hover:border-impl/50 hover:bg-sunk/70"
    >
      <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted">
        <span>{snippet.label}</span>
        {snippet.count > 1 && <span className="font-mono text-faint">{snippet.count} hits</span>}
      </div>
      <p className="break-words text-[13px] leading-relaxed text-ink/90">
        <HighlightedText text={snippet.text} highlights={snippet.highlights} />
      </p>
    </button>
  );
}

function ResultCard({
  hit,
  project,
  worker,
  hidden,
  favorite,
  onOpen,
}: {
  hit: TaskSearchHit;
  project: Project;
  worker: WorkerStatus | undefined;
  hidden: boolean;
  favorite: boolean;
  onOpen: (anchor?: string | null) => void;
}) {
  const { summary } = hit;
  const status = stateText(summary, worker);
  const label = taskLabel(summary.task);
  const title = summary.name || draftTitle(label) || label.trim() || "(Untitled conversation)";
  const updated = formatUpdated(summary.updated_at);
  const shownHits = hit.matches.reduce((acc, m) => acc + m.count, 0);
  const extraMatches = Math.max(0, hit.total_matches - shownHits);

  return (
    <li className="rounded-lg border border-line bg-panel p-4 transition-colors hover:border-impl/50">
      <div className="flex items-start gap-2.5">
        <button
          type="button"
          onClick={() => onOpen(null)}
          className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
        >
          <span className="mt-1 flex w-3.5 shrink-0 justify-center" aria-label={status} title={status}>
            <StateMark summary={summary} worker={worker} />
          </span>
          <span className={"min-w-0 flex-1 line-clamp-2 text-[15px] font-bold leading-snug hover:text-impl " + (hidden ? "text-muted" : "text-ink")}>
            {title}
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          <RenameButton summary={summary} />
          {summary.chat && (
            <span className="inline-flex items-center gap-1 rounded-full bg-sunk px-2 py-0.5 text-[11px] font-medium text-muted">
              <MessageSquare size={11} aria-hidden /> Chat
            </span>
          )}
          {favorite && (
            <span className="text-wait" title="Favorite" aria-label="Favorite">
              <Star size={13} className="fill-current" aria-hidden />
            </span>
          )}
          {hidden && (
            <span className="inline-flex items-center gap-1 rounded-full bg-sunk px-2 py-0.5 text-[11px] font-medium text-muted" title={`Hidden in ${project.name}`}>
              <EyeOff size={11} aria-hidden /> Hidden
            </span>
          )}
          <span className="rounded-full bg-impl-soft px-2 py-0.5 font-mono text-[11px] font-medium text-impl">
            {hit.total_matches === 1 ? "1 match" : `${hit.total_matches} matches`}
          </span>
        </div>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-6 text-[12px] text-faint">
        <span>{status}</span>
        <span aria-hidden>·</span>
        <span>{rolesBrief(summary)}</span>
        {updated && (
          <>
            <span aria-hidden>·</span>
            <span>{updated}</span>
          </>
        )}
        <div className="flex flex-wrap items-center gap-1">
          {hit.matched_sources.map((src) => (
            <span key={src} className="rounded bg-sunk px-1.5 py-0.5 text-[11px] text-muted">
              {sourceLabel(src)}
            </span>
          ))}
        </div>
      </div>

      {hit.matches.length > 0 && (
        <div className="mt-3 flex flex-col gap-1.5 pl-6">
          {hit.matches.map((snippet, idx) => (
            <SnippetRow key={`${snippet.source}-${snippet.label}-${idx}`} snippet={snippet} onOpen={() => onOpen(snippet.anchor)} />
          ))}
          {extraMatches > 0 && (
            <p className="text-[11px] text-faint">
              +{extraMatches} more {extraMatches === 1 ? "match" : "matches"} in this {summary.chat ? "chat" : "task"}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

export function SearchTasks({ project }: { project: Project }) {
  const defaults = useStore((s) => s.defaults);
  const searchState = useStore((s) => s.searchPrefs[project.path]);
  const setSearchPrefs = useStore((s) => s.setSearchPrefs);
  const resetSearchPrefs = useStore((s) => s.resetSearchPrefs);
  const openConversationAt = useStore((s) => s.openConversationAt);
  const conversations = useStore((s) => s.conversations[project.path]) ?? EMPTY_CONVERSATIONS;
  const workers = useStore((s) => s.workers);
  const connected = useStore((s) => s.connected);
  const backendGeneration = useStore((s) => s.backendGeneration);

  const defaultSources = useMemo(() => defaultSearchSources(defaults), [defaults]);
  const defaultIncludeHidden = defaultSearchIncludeHidden(defaults);
  const prefs = useMemo(() => resolveSearchPrefs(defaults, searchState), [defaults, searchState]);

  const [response, setResponse] = useState<TaskSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitCount, setSubmitCount] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const requestSeq = useRef(0);
  const prevQuery = useRef(prefs.query);

  const hiddenIds = useMemo(() => new Set(project.hidden ?? []), [project.hidden]);
  const favoriteIds = useMemo(() => new Set(project.favorites ?? []), [project.favorites]);
  const hiddenCount = useMemo(() => conversations.filter((c) => hiddenIds.has(c.id)).length, [conversations, hiddenIds]);
  const hiddenKey = useMemo(() => [...hiddenIds].sort().join("\n"), [hiddenIds]);
  const sourcesKey = prefs.sources.join(",");
  const latestUpdate = conversations[0]?.updated_at ?? "";
  const nameRevisions = conversations.map((c) => c.name_revision ?? 0).join(",");

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [project.path]);

  useEffect(() => {
    const trimmed = prefs.query.trim();
    const queryChanged = prevQuery.current !== prefs.query;
    prevQuery.current = prefs.query;

    if (!connected || !trimmed || prefs.sources.length === 0) {
      requestSeq.current += 1;
      setLoading(false);
      setError(null);
      setResponse(null);
      return;
    }

    const seq = ++requestSeq.current;
    const delay = queryChanged ? DEBOUNCE_MS : 0;
    setLoading(true);
    setError(null);

    const timer = setTimeout(() => {
      call<TaskSearchResponse>("projects.search_tasks", {
        workspace: project.path,
        query: prefs.query,
        sources: prefs.sources,
        include_hidden: prefs.includeHidden,
      }).then(
        (res) => {
          if (requestSeq.current !== seq) return;
          setResponse(res);
          setLoading(false);
        },
        (err) => {
          if (requestSeq.current !== seq) return;
          setError((err as Error).message);
          setLoading(false);
        },
      );
    }, delay);

    return () => clearTimeout(timer);
  }, [connected, backendGeneration, project.path, prefs.query, sourcesKey, prefs.includeHidden, hiddenKey, conversations.length, latestUpdate, nameRevisions, submitCount]);

  const isDefaultOptions = sameSources(prefs.sources, defaultSources) && prefs.includeHidden === defaultIncludeHidden;
  const isAllSources = sameSources(prefs.sources, ALL_SEARCH_SOURCES);
  const trimmedQuery = prefs.query.trim();

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[860px] flex-col gap-5 px-8 py-10">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-[22px] font-bold leading-tight">Search conversations in {project.name}</h1>
            <p className="mt-1 font-mono text-[12px] text-faint">{project.path}</p>
          </div>
          {(prefs.query !== "" || !isDefaultOptions) && (
            <Button
              type="button"
              onClick={() => {
                resetSearchPrefs(project.path);
                inputRef.current?.focus();
              }}
            >
              New search
            </Button>
          )}
        </header>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            prevQuery.current = prefs.query;
            setSubmitCount((n) => n + 1);
          }}
        >
          <div className="flex items-center gap-1.5 rounded-lg border border-line bg-panel px-3 focus-within:border-impl">
            <Search size={16} className="shrink-0 text-faint" aria-hidden />
            <input
              ref={inputRef}
              type="text"
              value={prefs.query}
              onChange={(e) => setSearchPrefs(project.path, { query: e.target.value })}
              placeholder='Search conversations... (use "quotes" for exact phrases)'
              aria-label={`Search conversations in ${project.name}`}
              className="composer-input min-w-0 flex-1 bg-transparent py-2.5 text-[14px] text-ink placeholder:text-faint focus:outline-none"
            />
            {prefs.query && (
              <button
                type="button"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => {
                  setSearchPrefs(project.path, { query: "" });
                  inputRef.current?.focus();
                }}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-faint hover:bg-sunk hover:text-ink"
              >
                <X size={14} aria-hidden />
              </button>
            )}
            <DictateButton
              inputRef={inputRef}
              value={prefs.query}
              onChange={(nextQuery) => setSearchPrefs(project.path, { query: nextQuery })}
            />
          </div>
        </form>

        <section className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-3.5" aria-label="Search options">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-muted">Include in search</span>
            <div className="flex items-center gap-3 text-[12px]">
              <button
                type="button"
                disabled={isDefaultOptions}
                onClick={() => setSearchPrefs(project.path, { sources: undefined, includeHidden: undefined })}
                className="text-muted enabled:hover:text-ink disabled:opacity-40"
              >
                Default
              </button>
              <button
                type="button"
                disabled={isAllSources}
                onClick={() => setSearchPrefs(project.path, { sources: [...ALL_SEARCH_SOURCES] })}
                className="text-muted enabled:hover:text-ink disabled:opacity-40"
              >
                All
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-x-5 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            {SEARCH_SOURCES.map((meta) => {
              const checked = prefs.sources.includes(meta.id);
              return (
                <label
                  key={meta.id}
                  title={meta.description}
                  className="inline-flex cursor-pointer select-none items-center gap-2 text-[13px] text-ink"
                >
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-line accent-impl"
                    checked={checked}
                    onChange={(e) =>
                      setSearchPrefs(project.path, {
                        sources: toggleSearchSource(prefs.sources, meta.id, e.target.checked),
                      })
                    }
                  />
                  <span>{meta.label}</span>
                </label>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
            <label className="inline-flex cursor-pointer select-none items-center gap-2 text-[13px] text-ink">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-line accent-impl"
                checked={prefs.includeHidden}
                onChange={(e) => setSearchPrefs(project.path, { includeHidden: e.target.checked })}
              />
              <span>{hiddenCount > 0 ? `Include hidden conversations (${hiddenCount})` : "Include hidden conversations"}</span>
            </label>
            <span className="text-[12px] text-faint">All words must match. Use quotes for an exact phrase.</span>
          </div>
        </section>

        {error && <p className="whitespace-pre-wrap rounded-md bg-block-soft px-3 py-2 text-[13px] text-block">{error}</p>}

        {prefs.sources.length === 0 ? (
          <p className="text-[13px] text-muted">Select at least one source to search.</p>
        ) : !trimmedQuery ? (
          <div className="flex flex-col gap-1 text-[13px] text-muted">
            {conversations.length === 0 ? (
              <p>This project has no saved conversations yet.</p>
            ) : (
              <p>
                Enter one or more words to search {conversations.length} {conversations.length === 1 ? "conversation" : "conversations"} in {project.name}.
              </p>
            )}
            <p className="text-[12px] text-faint">
              Search excludes tool calls, tool output, and debug logs. Press {SEARCH_SHORTCUT} anytime to open search.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted" role="status">
              <span>
                {loading && !response
                  ? "Searching..."
                  : response
                    ? response.truncated
                      ? `Showing top ${response.results.length} of ${response.total_results} matching conversations (searched ${response.total_conversations})`
                      : `${response.total_results} matching ${response.total_results === 1 ? "conversation" : "conversations"} (searched ${response.total_conversations})`
                    : ""}
                {response && response.hidden_excluded > 0
                  ? ` · ${response.hidden_excluded} hidden ${response.hidden_excluded === 1 ? "conversation" : "conversations"} excluded`
                  : ""}
                {loading && response ? " · Searching..." : ""}
              </span>
            </div>

            {response && response.results.length === 0 && !loading && (
              <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-5 text-[13px] text-muted">
                <p>No conversations matched &ldquo;{trimmedQuery}&rdquo;.</p>
                <div className="flex flex-wrap items-center gap-3 text-[12px] text-faint">
                  {response.hidden_excluded > 0 && (
                    <button
                      type="button"
                      className="text-impl hover:underline"
                      onClick={() => setSearchPrefs(project.path, { includeHidden: true })}
                    >
                      Include {response.hidden_excluded} hidden {response.hidden_excluded === 1 ? "conversation" : "conversations"}
                    </button>
                  )}
                  {!isAllSources && (
                    <button
                      type="button"
                      className="text-impl hover:underline"
                      onClick={() => setSearchPrefs(project.path, { sources: [...ALL_SEARCH_SOURCES] })}
                    >
                      {prefs.sources.includes("reasoning") ? "Search all sources" : "Search all sources (including agent reasoning)"}
                    </button>
                  )}
                </div>
              </div>
            )}

            {response && response.results.length > 0 && (
              <ul className="flex flex-col gap-3">
                {response.results.map((hit) => {
                  const id = hit.summary.id;
                  const worker = workers[id] ?? hit.summary.worker;
                  return (
                    <ResultCard
                      key={id}
                      hit={hit}
                      project={project}
                      worker={worker}
                      hidden={hit.hidden || hiddenIds.has(id)}
                      favorite={favoriteIds.has(id)}
                      onOpen={(anchor) => openConversationAt(project.path, id, anchor)}
                    />
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

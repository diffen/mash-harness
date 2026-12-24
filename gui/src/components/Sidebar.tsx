import { RenameButton } from "./RenameDialog";
import { panelName } from "../lib/providers";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import {
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Eye,
  EyeOff,
  Folder,
  FolderPlus,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  Search,
  Settings,
  Settings2,
  SquarePen,
  Star,
  StarOff,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { conversationState, newTaskSelection, searchTasksSelection, useStore, type State } from "../store";
import { PREFERENCES_SHORTCUT } from "./PreferencesDialog";
import { SEARCH_SHORTCUT } from "./SearchTasks";
import { desktop, pickFolder } from "../lib/backend";
import { draftLabel, draftSettings, hasTaskText, projectDrafts } from "../lib/drafts";
import { taskLabel } from "../lib/attachments";
import { sidebarTasks, TASK_ROW_LIMIT } from "../lib/hiddenTasks";
import { dropSlot, moveProject, orderProjects } from "../lib/projectOrder";
import { focusIfLost, focusSoon } from "../focus";
import type { Project, Summary, WorkerStatus } from "../lib/types";
import { DeleteTaskDialog } from "./DeleteTaskDialog";
import { Button, IconButton, ModeIcon } from "./ui";

export function StateMark({ summary, worker }: { summary: Summary; worker?: WorkerStatus }) {
  const state = conversationState(summary, worker);
  const mode = summary.mode ?? (summary.chat ? "chat" : "task");
  const chatWarning = mode === "chat" && state === "ready" && summary.chat_turn_count > 0 && summary.last_chat_outcome !== "replied";
  return <ModeIcon mode={mode} size={mode === "task" ? 18 : 15} color={chatWarning ? "text-wait" : undefined} />;
}

export function ActivityMark({ summary, state }: { summary: Summary; state: ReturnType<typeof conversationState> }) {
  const role = summary.current_role ?? summary.next_role ?? "implementer";
  switch (state) {
    case "waiting":
      return <span className="pulse-wait h-2 w-2 shrink-0 rounded-full bg-wait" />;
    case "running":
      return <span className={`role-${role} h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-(--role) border-t-transparent`} />;
    case "blocked":
      return <span className="h-2 w-2 shrink-0 rounded-sm bg-block" />;
    case "stopped":
      return <Pause size={12} className="shrink-0 text-faint" />;
    case "aborted":
      return <CircleSlash size={12} className="shrink-0 text-faint" />;
    default:
      return null;
  }
}

export function stateText(summary: Summary, worker?: WorkerStatus) {
  if (summary.panel_status) {
    const { waiting, working, reason } = summary.panel_status;
    const display = (name: string) => summary.panel ? panelName(summary.panel, name) : name;
    if (waiting) return display(waiting) + " waiting for you";
    if (working.length) return (working.length > 1 ? working.length + " agents" : display(working[0])) + " working";
    return "Brainstorm · " + (reason.replace(/^Agent\d+\b/, display) || "Starting");
  }
  const state = conversationState(summary, worker);
  if (summary.chat && state === "ready") {
    return summary.last_chat_outcome === "failed" ? "Chat: the last turn failed"
      : summary.last_chat_outcome === "replied" || summary.chat_turn_count === 0 ? "Chat: ready" : "Chat: the last turn stopped";
  }
  const role = summary.current_role ?? summary.next_role;
  return {
    waiting: "Waiting for you",
    running: role === "reviewer" ? "Reviewer working" : "Implementer working",
    done: summary.completion_reason === "user_accepted_with_blockers" ? "Accepted with blockers" : "Completed with no blockers",
    blocked: "Reviewer reported blockers",
    stopped: "Stopped",
    aborted: "Aborted",
    ready: summary.next_role === "reviewer" ? "Next: reviewer" : "Next: implementer",
  }[state];
}

const menuItem = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] enabled:hover:bg-sunk disabled:opacity-50";
const rowIconColumn = "flex w-4.5 shrink-0 justify-center";

function TaskRow({
  summary,
  current,
  hidden,
  favorite,
  onHide,
  onFavorite,
  onDelete,
}: {
  summary: Summary;
  current: boolean;
  hidden: boolean;
  favorite: boolean;
  onHide: (task: Summary, hide: boolean) => void;
  onFavorite: (task: Summary, favorite: boolean) => void;
  onDelete: (task: Summary) => void;
}) {
  const select = useStore((s) => s.select);
  const worker = useStore((s) => s.workers[summary.id]);
  const state = conversationState(summary, worker);
  const status = stateText(summary, worker);
  const [menu, setMenu] = useState<"above" | "below" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = "task-actions-" + summary.id;
  const kind = summary.mode ?? (summary.chat ? "chat" : "task");
  return (
    <li
      className={"group relative flex items-center rounded-lg " + (current ? "bg-side-active" : "hover:bg-side-hover")}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setMenu(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && menu) {
          e.stopPropagation();
          setMenu(null);
          trigger.current?.focus();
        }
      }}
    >
      <button
        onClick={() => select({ project: summary.workspace, conversation: summary.id })}
        title={`${taskLabel(summary.task)}\n${status}${favorite ? "\nFavorite" : ""}${hidden ? "\nHidden" : ""}`}
        aria-current={current ? "page" : undefined}
        className={"flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1.5 pl-8 pr-1 text-left text-[13px]" + (hidden ? " text-faint" : "")}
      >
        <span className={rowIconColumn} role="img" aria-label={`${kind} · ${status}`}>
          <StateMark summary={summary} worker={worker} />
        </span>
        <span className="min-w-0 flex-1 truncate">{summary.name || taskLabel(summary.task)}</span>
        <ActivityMark summary={summary} state={state} />
        {favorite && (
          <span className={"shrink-0 " + (hidden ? "text-wait opacity-60" : "text-wait")} aria-label="Favorite">
            <Star size={12} className="fill-current" aria-hidden />
          </span>
        )}
        {state === "waiting" && <span className="shrink-0 text-[11px] font-medium text-wait">Answer</span>}
      </button>
      <div className={"shrink-0 pr-1 group-focus-within:opacity-100 group-hover:opacity-100 " + (menu ? "opacity-100" : "opacity-0")}>
        <IconButton
          ref={trigger}
          label="Conversation actions"
          className="h-6 w-6"
          aria-expanded={!!menu}
          aria-controls={menu ? menuId : undefined}
          onClick={(e) => {
            const button = e.currentTarget;
            button.focus();
            const bottom = button.closest("nav")?.getBoundingClientRect().bottom ?? window.innerHeight;
            const position = bottom - button.getBoundingClientRect().bottom < 150 ? "above" : "below";
            setMenu(menu ? null : position);
          }}
        >
          <MoreHorizontal size={15} />
        </IconButton>
      </div>
      {menu && (
        <div id={menuId} className={"absolute right-1 z-20 w-44 rounded-lg border border-line bg-panel p-1 shadow-lg " + (menu === "above" ? "bottom-full" : "top-full")}>
          <RenameButton summary={summary} menuClass={menuItem} onOpen={() => setMenu(null)} />
          <button
            className={menuItem}
            title={favorite ? `Remove this ${kind} from favorites.` : `Mark this ${kind} as a favorite.`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenu(null);
              onFavorite(summary, !favorite);
            }}
          >
            {favorite ? <StarOff size={14} /> : <Star size={14} />} {favorite ? "Unfavorite" : "Favorite"} {kind}
          </button>
          <button
            className={menuItem}
            title={hidden ? `Show this ${kind} in the list again.` : `Remove this ${kind} from the list. The saved ${kind} does not change.`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenu(null);
              onHide(summary, !hidden);
            }}
          >
            {hidden ? <Eye size={14} /> : <EyeOff size={14} />} {hidden ? "Unhide" : "Hide"} {kind}
          </button>
          <button
            className={menuItem + " text-block"}
            title={worker?.busy ? "Stop the turn first." : undefined}
            disabled={worker?.busy}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenu(null);
              onDelete(summary);
            }}
          >
            <Trash2 size={14} /> Delete {kind}
          </button>
        </div>
      )}
    </li>
  );
}

// The state of one draft that the sidebar shows with a warning icon.
function draftWarning(id: string, s: Pick<State, "drafts" | "unsavedDrafts" | "starts">): string | null {
  if (s.unsavedDrafts[id]) return s.drafts[id] ? "Not saved" : "Discard not saved";
  if (s.drafts[id] && s.starts[id]?.state === "unknown") return "Start result unknown";
  return null;
}

function DraftRow({ id, project, current, focusProjectRow }: { id: string; project: Project; current: boolean; focusProjectRow: () => void }) {
  const draft = useStore((s) => s.drafts[id]);
  const starting = useStore((s) => s.starts[id]?.state === "starting");
  const select = useStore((s) => s.select);
  const discardDraft = useStore((s) => s.discardDraft);
  const warning = useStore((s) => draftWarning(id, s));
  const [menu, setMenu] = useState<"above" | "below" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = "draft-actions-" + id;
  const title = draftLabel(draft);
  const hasText = hasTaskText(draft);
  const status = starting ? "Starting…" : warning;
  // The text, or the changed settings of a draft without text.
  const files = draft?.attachments?.length ? `${draft.attachments.length} attached ${draft.attachments.length === 1 ? "file" : "files"}` : null;
  const body = hasText
    ? [(draft?.task ?? "").slice(0, 500), files].filter(Boolean).join("\n")
    : ["No text.", files, ...draftSettings(draft)].filter(Boolean).join("\n");
  const tooltip = `${body}\nDraft. Not started.${status ? `\n${status}` : ""}`;
  return (
    <li
      className={"group relative flex items-center rounded-lg " + (current ? "bg-side-active" : "hover:bg-side-hover")}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setMenu(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && menu) {
          e.stopPropagation();
          setMenu(null);
          trigger.current?.focus();
        }
      }}
    >
      <button
        onClick={() => select({ project: project.path, conversation: null, draft: id })}
        title={tooltip}
        aria-label={`Draft in ${project.name}: ${title}${status ? `. ${status}` : ""}`}
        aria-current={current ? "page" : undefined}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1.5 pl-8 pr-1 text-left text-[13px]"
      >
        <span className={rowIconColumn}>
          {starting ? (
            <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent" />
          ) : warning ? (
            <TriangleAlert size={13} className="shrink-0 text-wait" />
          ) : (
            <SquarePen size={13} className="shrink-0 text-muted" />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">
          <span className="text-muted">{starting ? "Starting…" : "Draft"}</span> · {hasText ? title : <span className="italic text-muted">{title}</span>}
        </span>
      </button>
      <div className={"shrink-0 pr-1 group-focus-within:opacity-100 group-hover:opacity-100 " + (menu ? "opacity-100" : "opacity-0")}>
        <IconButton
          ref={trigger}
          label="Draft actions"
          className="h-6 w-6"
          aria-expanded={!!menu}
          aria-controls={menu ? menuId : undefined}
          onClick={(e) => {
            const button = e.currentTarget;
            button.focus();
            const bottom = button.closest("nav")?.getBoundingClientRect().bottom ?? window.innerHeight;
            const position = bottom - button.getBoundingClientRect().bottom < 44 ? "above" : "below";
            setMenu(menu ? null : position);
          }}
        >
          <MoreHorizontal size={15} />
        </IconButton>
      </div>
      {menu && (
        <div id={menuId} className={"absolute right-1 z-20 w-36 rounded-lg border border-line bg-panel p-1 shadow-lg " + (menu === "above" ? "bottom-full" : "top-full")}>
          <button
            className={menuItem + " text-block"}
            title={starting ? "Mash is starting this conversation." : "Remove this draft. You can undo this."}
            disabled={starting}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              const byKeyboard = e.detail === 0;
              setMenu(null);
              // The draft row goes. The focus goes back to the project row.
              discardDraft(id, () => focusIfLost(focusProjectRow), byKeyboard);
              if (!byKeyboard) focusSoon(focusProjectRow);
            }}
          >
            <Trash2 size={14} /> Discard draft
          </button>
        </div>
      )}
    </li>
  );
}

// Props of a project row for the reorder by drag and by keyboard.
interface ProjectDragProps {
  // The project row is in the drag.
  dragging: boolean;
  // The drop line before or after this project.
  dropLine: "before" | "after" | null;
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  // True when a drag ended with this click. Then the click does nothing.
  dragClick: (e: ReactMouseEvent) => boolean;
  // Move the project one position up (-1) or down (1) in its group.
  onKeyMove: (direction: -1 | 1) => void;
}

function ProjectGroup({ project, onDelete, drag }: { project: Project; onDelete: (task: Summary) => void; drag: ProjectDragProps }) {
  const conversations = useStore((s) => s.conversations[project.path]) || [];
  const drafts = useStore((s) => s.drafts);
  const unsavedDrafts = useStore((s) => s.unsavedDrafts);
  const starts = useStore((s) => s.starts);
  const draftRows = useMemo(() => projectDrafts(drafts, project.path), [drafts, project.path]);
  const projectRow = useRef<HTMLButtonElement>(null);
  const selection = useStore((s) => s.selection);
  const select = useStore((s) => s.select);
  const removeProject = useStore((s) => s.removeProject);
  const setProjectPinned = useStore((s) => s.setProjectPinned);
  const setTaskHidden = useStore((s) => s.setTaskHidden);
  const setTaskFavorite = useStore((s) => s.setTaskFavorite);
  const setToast = useStore((s) => s.setToast);
  const showHidden = useStore((s) => !!s.showHidden[project.path]);
  const setShowHidden = useStore((s) => s.setShowHidden);
  const showFavorites = useStore((s) => !!s.showFavorites[project.path]);
  const setShowFavorites = useStore((s) => s.setShowFavorites);
  // A project is collapsed until the user expands it. The app remembers the
  // expanded projects after a restart.
  const open = useStore((s) => s.expandedProjects.includes(project.path));
  const setProjectExpanded = useStore((s) => s.setProjectExpanded);
  const setOpen = (expanded: boolean) => setProjectExpanded(project.path, expanded);
  const [showAll, setShowAll] = useState(false);
  const [menu, setMenu] = useState(false);
  const newTaskHere = selection?.project === project.path && !selection.conversation && selection.view !== "search";
  const searchHere = selection?.project === project.path && selection.view === "search";
  // The open form has a draft row when its draft has text.
  const formHasRow = newTaskHere && draftRows.some(([id]) => id === selection?.draft);
  // A warning that no draft row shows: the project is collapsed, the draft of
  // the open form has no text, or the draft is discarded and the discard
  // is not saved.
  const rowIds = new Set(draftRows.map(([id]) => id));
  const state = { drafts, unsavedDrafts, starts };
  const projectIds = new Set([
    ...Object.entries(unsavedDrafts).filter(([, p]) => p === project.path).map(([id]) => id),
    ...Object.entries(drafts).filter(([, d]) => d.project === project.path).map(([id]) => id),
  ]);
  let projectWarning: string | null = null;
  for (const id of projectIds) {
    const warning = draftWarning(id, state);
    if (warning && (!open || !rowIds.has(id))) projectWarning ??= warning;
    if (warning === "Discard not saved") projectWarning = warning;
  }
  const draftCount = draftRows.length;
  const draftLabelText = draftCount === 1 ? "This project has a draft." : `This project has ${draftCount} drafts.`;
  const hiddenIds = project.hidden ?? [];
  const favoriteIds = project.favorites ?? [];
  const { tasks, hiddenCount, showingHidden, favoriteCount, showingFavorites } = sidebarTasks(
    conversations,
    hiddenIds,
    showHidden,
    favoriteIds,
    showFavorites,
  );
  // Show every row when the user asks to see hidden conversations.
  const shown = showAll || showingHidden ? tasks : tasks.slice(0, TASK_ROW_LIMIT);
  // Count hidden conversations too when a collapsed project needs an answer.
  const waitingCount = useStore((s) =>
    open ? 0 : (s.conversations[project.path] ?? []).filter((c) => conversationState(c, s.workers[c.id]) === "waiting").length,
  );
  const waitingLabel = waitingCount === 1
    ? "One conversation in this project needs your input."
    : `${waitingCount} conversations in this project need your input.`;
  // Highlight the collapsed project that contains the current selection.
  const highlight = open ? (newTaskHere && !formHasRow) || searchHere : selection?.project === project.path;

  // Reset the filter so that the next conversation the user hides stays hidden.
  useEffect(() => {
    if (hiddenCount === 0 && showHidden) setShowHidden(project.path, false);
  }, [hiddenCount, showHidden, project.path, setShowHidden]);

  // When no favorite remains, turn off the favorites filter so a later favorite
  // does not hide the rest of the list.
  useEffect(() => {
    if (favoriteCount === 0 && showFavorites) setShowFavorites(project.path, false);
  }, [favoriteCount, showFavorites, project.path, setShowFavorites]);

  // An open conversation stays open when the user hides it, so that its view and an
  // unsent draft do not change. Only its sidebar row goes.
  const hideTask = async (task: Summary, hide: boolean) => {
    try {
      await setTaskHidden(project.path, task.id, hide);
    } catch (e) {
      setToast((e as Error).message);
    }
  };

  const favoriteTask = async (task: Summary, favorite: boolean) => {
    try {
      await setTaskFavorite(project.path, task.id, favorite);
    } catch (e) {
      setToast((e as Error).message);
    }
  };

  return (
    <section className={"relative mb-0.5" + (drag.dragging ? " opacity-50" : "")}>
      {drag.dropLine && (
        <span
          aria-hidden
          className={"pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-muted " + (drag.dropLine === "before" ? "-top-0.5" : "-bottom-0.5")}
        />
      )}
      {/* When the open form has a draft row, the draft row has the highlight. */}
      <div
        data-project-row={project.path}
        data-pinned={project.pinned ? "true" : "false"}
        className={`group relative flex items-center rounded-lg ${highlight ? "bg-side-active" : drag.dragging ? "" : "hover:bg-side-hover"}`}
      >
        <button
          ref={projectRow}
          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 pr-1 text-left text-[13px] font-medium"
          title={`${project.path}${project.pinned ? "\nPinned" : ""}\nDrag to change the order.`}
          aria-expanded={open}
          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
          onPointerDown={drag.onPointerDown}
          onClick={(e) => {
            if (drag.dragClick(e)) return;
            setOpen(!open);
          }}
          onKeyDown={(e) => {
            if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
            e.preventDefault();
            drag.onKeyMove(e.key === "ArrowUp" ? -1 : 1);
            // The row moves in the list. The focus stays on it.
            focusSoon(() => projectRow.current?.focus());
          }}
        >
          <span className="relative h-4 w-4 shrink-0 text-muted">
            <Folder size={16} className="group-hover:invisible" />
            {open ? (
              <ChevronDown size={16} className="invisible absolute inset-0 group-hover:visible" />
            ) : (
              <ChevronRight size={16} className="invisible absolute inset-0 group-hover:visible" />
            )}
          </span>
          <span className="truncate">{project.name}</span>
          {project.pinned && (
            <span className="shrink-0 text-faint" role="img" aria-label="Pinned">
              <Pin size={12} aria-hidden />
            </span>
          )}
          {!project.exists && <span className="shrink-0 text-[11px] font-normal text-block">missing</span>}
          {projectWarning ? (
            <span className="shrink-0 text-wait" title={projectWarning} role="img" aria-label={projectWarning}>
              <TriangleAlert size={13} />
            </span>
          ) : (
            !open && draftCount > 0 && (
              <span
                className="shrink-0 text-muted"
                title={draftLabelText}
                role="img"
                aria-label={draftLabelText}
              >
                <SquarePen size={13} />
              </span>
            )
          )}
          {!open && showingFavorites && (
            <span className="shrink-0 text-wait" title="Showing favorites only." role="img" aria-label="Showing favorites only.">
              <Star size={12} className="fill-current" />
            </span>
          )}
          {waitingCount > 0 && (
            <span
              className="flex w-3 shrink-0 justify-center"
              title={waitingLabel}
              role="img"
              aria-label={waitingLabel}
            >
              <span className="pulse-wait h-2 w-2 rounded-full bg-wait" />
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center pr-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
          <IconButton label={`More actions for ${project.name}`} className="h-6 w-6" onClick={() => setMenu(!menu)}>
            <MoreHorizontal size={15} />
          </IconButton>
          <IconButton label={`Search conversations in ${project.name}`} className="h-6 w-6" onClick={() => select(searchTasksSelection(project.path))}>
            <Search size={14} />
          </IconButton>
          <IconButton label={`New conversation in ${project.name}`} className="h-6 w-6" onClick={() => select(newTaskSelection(project.path))}>
            <Plus size={15} />
          </IconButton>
        </div>
        {menu && (
          <div
            className="absolute right-1 top-8 z-20 w-60 rounded-lg border border-line bg-panel p-1 shadow-lg"
            onMouseLeave={() => setMenu(false)}
          >
            <p className="truncate px-2 py-1 font-mono text-[11px] text-faint">{project.path}</p>
            <button
              className={menuItem}
              title={project.pinned ? "Move this project out of the pinned group." : "Add this project to the pinned group at the top of the list."}
              onClick={() => {
                setMenu(false);
                setProjectPinned(project.path, !project.pinned).catch((e) => setToast((e as Error).message));
              }}
            >
              {project.pinned ? <PinOff size={14} /> : <Pin size={14} />} {project.pinned ? "Unpin project" : "Pin project"}
            </button>
            <button
              className={menuItem}
              onClick={() => {
                setMenu(false);
                select(searchTasksSelection(project.path));
              }}
            >
              <Search size={14} /> Search conversations
            </button>
            <button
              className={menuItem}
              disabled={favoriteCount === 0}
              title={favoriteCount === 0 ? "This project has no favorites." : undefined}
              onClick={() => {
                setMenu(false);
                setShowFavorites(project.path, !showingFavorites);
                if (!showingFavorites) setOpen(true);
              }}
            >
              {showingFavorites ? <StarOff size={14} /> : <Star size={14} />}
              {showingFavorites ? "Stop showing favorites only" : favoriteCount ? `Show favorites (${favoriteCount})` : "Show favorites"}
            </button>
            <button
              className={menuItem}
              disabled={hiddenCount === 0}
              title={hiddenCount === 0 ? "This project has no hidden conversations." : undefined}
              onClick={() => {
                setMenu(false);
                setShowHidden(project.path, !showingHidden);
                if (!showingHidden) setOpen(true);
              }}
            >
              {showingHidden ? <EyeOff size={14} /> : <Eye size={14} />}
              {showingHidden ? "Stop showing hidden conversations" : hiddenCount ? `Show hidden conversations (${hiddenCount})` : "Show hidden conversations"}
            </button>
            <button
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-block hover:bg-sunk"
              onClick={() => {
                setMenu(false);
                removeProject(project.path);
              }}
            >
              <Trash2 size={14} /> Remove from list
            </button>
            <p className="px-2 pb-1 text-[11px] text-faint">Files and saved conversations do not change.</p>
          </div>
        )}
      </div>
      {open && (
        <ul>
          {showingFavorites && (
            <li className="flex items-center justify-between py-1 pl-8 pr-2 text-[12px] text-muted">
              <span className="flex items-center gap-1.5">
                <Star size={11} className="shrink-0 fill-current text-wait" aria-hidden />
                Favorites only
              </span>
              <button className="text-muted hover:text-ink" onClick={() => setShowFavorites(project.path, false)}>
                Clear
              </button>
            </li>
          )}
          {/* Draft rows do not count for the row limit, and hidden conversations do not hide them. */}
          {draftRows.map(([id]) => (
            <DraftRow key={id} id={id} project={project} current={newTaskHere && selection?.draft === id} focusProjectRow={() => projectRow.current?.focus()} />
          ))}
          {conversations.length === 0 && draftCount === 0 && <li className="py-1 pl-8 text-[12px] text-faint">No conversations yet</li>}
          {conversations.length > 0 && tasks.length === 0 && (
            <li className="py-1 pl-8 text-[12px] text-faint">{showingFavorites ? "All favorites are hidden" : "All conversations are hidden"}</li>
          )}
          {shown.map((c) => (
            <TaskRow
              key={c.id}
              summary={c}
              current={selection?.conversation === c.id}
              hidden={hiddenIds.includes(c.id)}
              favorite={favoriteIds.includes(c.id)}
              onHide={hideTask}
              onFavorite={favoriteTask}
              onDelete={onDelete}
            />
          ))}
          {tasks.length > TASK_ROW_LIMIT && !showingHidden && (
            <li>
              <button className="py-1 pl-8 text-[12px] text-muted hover:text-ink" onClick={() => setShowAll(!showAll)}>
                {showAll ? "Show fewer" : showingFavorites ? `Show all ${tasks.length} favorites` : `Show all ${tasks.length} conversations`}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

interface ProjectDrag {
  path: string;
  pinned: boolean;
  // The drop slot in the group of the project. See moveProject in lib/projectOrder.
  slot: number;
}

// Drag a project row to another position in its group. The drag uses pointer
// events, not HTML drag and drop, so that it works the same in the desktop app,
// which receives the file drops, and in a browser. A drag starts after the
// pointer moves 4 pixels. Escape cancels it.
function useProjectDrag(nav: RefObject<HTMLElement | null>) {
  const move = useStore((s) => s.moveProject);
  const setToast = useStore((s) => s.setToast);
  const [drag, setDrag] = useState<ProjectDrag | null>(null);
  const suppressClick = useRef(false);
  const stop = useRef<(() => void) | null>(null);

  useEffect(() => () => stop.current?.(), []);

  const start = useCallback(
    (e: ReactPointerEvent<HTMLElement>, project: Project) => {
      suppressClick.current = false;
      if (e.button !== 0 || !e.isPrimary) return;
      stop.current?.();
      const row = e.currentTarget;
      const { pointerId, clientX: startX, clientY: startY } = e;
      let active = false;
      let slot: number | null = null;
      const slotAt = (y: number) => {
        const group = project.pinned ? "true" : "false";
        const rows = nav.current?.querySelectorAll<HTMLElement>(`[data-project-row][data-pinned="${group}"]`) ?? [];
        return dropSlot(
          Array.from(rows, (r) => {
            const box = r.getBoundingClientRect();
            return box.top + box.height / 2;
          }),
          y,
        );
      };
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!active) {
          if (Math.abs(ev.clientX - startX) < 4 && Math.abs(ev.clientY - startY) < 4) return;
          active = true;
          suppressClick.current = true;
          row.setPointerCapture?.(pointerId);
          document.body.classList.add("project-drag");
        }
        ev.preventDefault();
        // Scroll the list when the pointer is near its top or bottom edge.
        const list = nav.current;
        if (list) {
          const box = list.getBoundingClientRect();
          if (ev.clientY < box.top + 24) list.scrollBy(0, -12);
          else if (ev.clientY > box.bottom - 24) list.scrollBy(0, 12);
        }
        const next = slotAt(ev.clientY);
        if (next !== slot) {
          slot = next;
          setDrag({ path: project.path, pinned: project.pinned, slot });
        }
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const drop = active ? slot : null;
        cleanup();
        if (drop !== null) move(project.path, drop).catch((err) => setToast((err as Error).message));
      };
      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId === pointerId) cleanup();
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape" || !active) return;
        ev.preventDefault();
        ev.stopPropagation();
        cleanup();
      };
      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey, true);
        if (row.hasPointerCapture?.(pointerId)) row.releasePointerCapture(pointerId);
        document.body.classList.remove("project-drag");
        stop.current = null;
        setDrag(null);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKey, true);
      stop.current = cleanup;
    },
    [nav, move, setToast],
  );

  // A click that ends a drag does not open or close the project. A keyboard
  // click (detail 0) always works.
  const dragClick = useCallback((e: ReactMouseEvent) => {
    if (!suppressClick.current || e.detail === 0) return false;
    suppressClick.current = false;
    return true;
  }, []);

  return { drag, start, dragClick };
}

function useAddProject() {
  const addProject = useStore((s) => s.addProject);
  const setToast = useStore((s) => s.setToast);
  const [typing, setTyping] = useState(false);
  const add = async () => {
    if (desktop) {
      const folder = await pickFolder();
      if (folder) await addProject(folder).catch((e) => setToast(e.message));
    } else setTyping(true);
  };
  return { add, typing, setTyping };
}

export function Sidebar({ onPreferences, onProviders, onLogs }: { onPreferences: () => void; onProviders: () => void; onLogs: () => void }) {
  const projects = useStore((s) => s.projects);
  const selection = useStore((s) => s.selection);
  const select = useStore((s) => s.select);
  const open = useStore((s) => s.sidebarOpen);
  const setOpen = useStore((s) => s.setSidebarOpen);
  const addProject = useStore((s) => s.addProject);
  const setToast = useStore((s) => s.setToast);
  const { add, typing, setTyping } = useAddProject();
  const [path, setPath] = useState("");
  const [deleteTask, setDeleteTask] = useState<Summary | null>(null);
  const moveProjectTo = useStore((s) => s.moveProject);
  const nav = useRef<HTMLElement>(null);
  const { drag, start: startDrag, dragClick } = useProjectDrag(nav);
  const ordered = useMemo(() => orderProjects(projects), [projects]);
  const pinnedCount = ordered.filter((p) => p.pinned).length;
  // The drop line shows only for a slot that changes the order.
  const dropChanges = !!drag && moveProject(projects, drag.path, drag.slot) !== null;

  const currentProject = selection?.project ?? ordered[0]?.path;

  // New conversation always opens a blank form. The sidebar shows the drafts.
  const newTask = () => {
    if (currentProject) select(newTaskSelection(currentProject));
    else add();
  };

  const searchTasks = () => {
    if (currentProject) select(searchTasksSelection(currentProject));
    else add();
  };

  // Command-B shows or hides the sidebar, as in other desktop apps.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setOpen(!useStore.getState().sidebarOpen);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen]);

  if (!open) {
    return (
      <aside className="flex h-full w-[52px] shrink-0 flex-col items-center gap-1 border-r border-line bg-side py-3">
        <IconButton label="Open sidebar (Command-B)" onClick={() => setOpen(true)}>
          <PanelLeftOpen size={17} />
        </IconButton>
        <IconButton label="New conversation" onClick={newTask}>
          <SquarePen size={17} />
        </IconButton>
        <IconButton label={`Search conversations (${SEARCH_SHORTCUT})`} onClick={searchTasks} disabled={!currentProject}>
          <Search size={17} />
        </IconButton>
        <div className="flex-1" />
        <IconButton label={`Preferences (${PREFERENCES_SHORTCUT})`} onClick={onPreferences}>
          <Settings size={17} />
        </IconButton>
        <IconButton label="Providers" onClick={onProviders}>
          <Settings2 size={17} />
        </IconButton>
        <IconButton label="Logs" onClick={onLogs}>
          <ScrollText size={17} />
        </IconButton>
      </aside>
    );
  }

  return (
    <aside className="flex h-full w-[272px] shrink-0 flex-col border-r border-line bg-side">
      <div className="flex items-center justify-between px-3 pb-1 pt-3">
        <span className="pl-1 text-[16px] font-bold tracking-tight">mash</span>
        <IconButton label="Close sidebar (Command-B)" onClick={() => setOpen(false)}>
          <PanelLeftClose size={17} />
        </IconButton>
      </div>

      <div className="flex flex-col gap-0.5 px-2 pt-2">
        <button
          onClick={newTask}
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-[13px] font-medium hover:bg-side-hover"
        >
          <SquarePen size={16} className="text-muted" /> New conversation
        </button>
        <button
          onClick={searchTasks}
          disabled={!currentProject}
          title={currentProject ? SEARCH_SHORTCUT : "Add a project folder first."}
          aria-current={selection?.view === "search" ? "page" : undefined}
          className={
            "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45 " +
            (selection?.view === "search" ? "bg-side-active" : "enabled:hover:bg-side-hover")
          }
        >
          <Search size={16} className="text-muted" /> Search conversations
        </button>
      </div>

      <div className="flex items-center justify-between px-4 pb-1 pt-4">
        <h2 className="text-[12px] font-medium text-faint">Projects</h2>
        <IconButton label="Add project" className="h-6 w-6" onClick={add}>
          <FolderPlus size={15} />
        </IconButton>
      </div>

      {/* The top padding keeps the drop line above the first project in view. */}
      <nav ref={nav} className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 pt-0.5" aria-label="Projects and conversations">
        {typing && (
          <form
            className="mb-2 flex flex-col gap-2 rounded-lg bg-panel p-2"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await addProject(path.trim());
                setTyping(false);
                setPath("");
              } catch (err) {
                setToast((err as Error).message);
              }
            }}
          >
            <input
              autoFocus
              className="rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-[12px]"
              placeholder="/absolute/path/to/project"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <div className="flex gap-2">
              <Button type="submit" variant="primary" disabled={!path.trim()}>
                Add project
              </Button>
              <Button type="button" onClick={() => setTyping(false)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
        {projects.length === 0 && !typing && (
          <button onClick={add} className="w-full rounded-lg px-2 py-2 text-left text-[13px] text-muted hover:bg-side-hover">
            Add a project folder. Each conversation uses one folder.
          </button>
        )}
        {ordered.map((p, index) => {
          const groupSize = p.pinned ? pinnedCount : ordered.length - pinnedCount;
          const position = p.pinned ? index : index - pinnedCount;
          const lineHere = dropChanges && drag.pinned === p.pinned;
          const dropLine = lineHere && drag.slot === position ? "before" : lineHere && drag.slot === groupSize && position === groupSize - 1 ? "after" : null;
          return (
            <Fragment key={p.path}>
              {/* A line separates the pinned projects from the other projects. */}
              {index === pinnedCount && pinnedCount > 0 && <div role="separator" className="mx-2 my-1.5 border-t border-line" />}
              <ProjectGroup
                project={p}
                onDelete={setDeleteTask}
                drag={{
                  dragging: drag?.path === p.path,
                  dropLine,
                  onPointerDown: (e) => startDrag(e, p),
                  dragClick,
                  onKeyMove: (direction) => {
                    moveProjectTo(p.path, direction < 0 ? position - 1 : position + 2).catch((e) => setToast((e as Error).message));
                  },
                }}
              />
            </Fragment>
          );
        })}
      </nav>

      <div className="border-t border-line p-2">
        <button onClick={onPreferences} title={PREFERENCES_SHORTCUT} className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-[13px] hover:bg-side-hover">
          <Settings size={16} className="text-muted" /> Preferences
        </button>
        <button onClick={onProviders} className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-[13px] hover:bg-side-hover">
          <Settings2 size={16} className="text-muted" /> Providers
        </button>
        <button onClick={onLogs} className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-[13px] hover:bg-side-hover">
          <ScrollText size={16} className="text-muted" /> Logs
        </button>
      </div>
      {deleteTask && <DeleteTaskDialog summary={deleteTask} onClose={() => setDeleteTask(null)} />}
    </aside>
  );
}

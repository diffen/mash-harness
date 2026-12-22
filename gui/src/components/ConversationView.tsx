import { RenameButton } from "./RenameDialog";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, MessageCircleQuestion, MessageSquare, Pencil, Send, Square, Trash2, UserPlus } from "lucide-react";
import { call } from "../lib/backend";
import { BackendReplyError } from "../lib/pending";
import {
  beginSteer,
  finishSteer,
  sendingSteer,
  steerTarget,
  clearPendingChatDraft,
  clearTaskDraft,
  composerFiles,
  composerText,
  continueDraftFiles,
  continueDraftText,
  hasPendingChatSend,
  setComposerFiles,
  setComposerText,
  setContinueDraftFiles,
  setContinueDraftText,
  setTaskDraftFiles,
  setTaskDraftText,
  stageChatDraft,
  stageSentChatDraft,
  subscribeComposerText,
  syncComposerMode,
  taskDraftFiles,
  taskDraftKey,
  taskDraftText,
} from "../lib/composer";
import { mergeAttachments, splitAttachments, withAttachments } from "../lib/attachments";
import { canReinstateOrAddReviewer, ledgerItems, reinstateInstructionsRequired, resumeRecoveryRoles, stabilizeGroups, timelineGroups, type Entry, type Group } from "../lib/merge";
import { atStripEnd, stripEdges, stripStep, type StripEdges } from "../lib/turnStrip";
import { resolvePendingScroll } from "../lib/taskSearch";
import { acceptedFindingTurnsKey, buildFindingsHistory, createFindingLogCache, findingsRelevantEntriesKey, logCardId, type FindingSource } from "../lib/reviewFindings";
import { reviewDecision } from "../lib/reviewLog";
import {
  buildReferenceQaHistory,
  clampRestoredScrollTop,
  OUTPUT_MODE_LABELS,
  qaRelevantEntriesKey,
  resolveOutputMode,
  supportsOutputViewToggle,
  TASK_OUTPUT_MODES,
} from "../lib/timelineView";
import { conversationState, discardAttachmentCopies, useStore, type ConversationView as View } from "../store";
import { ROLES, type AcceptedLog, type ModeTransition, type Reopening, type Role, type RoleChoice, type Summary, type TaskOutputMode, type Detail, type SteerResult, type WorkerStatus } from "../lib/types";

const IDLE: WorkerStatus = { alive: false, busy: false, pending_request: null };
// Hide the per-conversation output selector for now. Users set the output mode in Preferences.
const SHOW_CONVERSATION_OUTPUT_SELECTOR = false;
import { RequestPanel } from "./RequestPanel";
import { ConversationFind } from "./ConversationFind";
import { SentAttachments, stageAttachments, useComposeMessage } from "./Attachments";
import { DeleteTaskDialog } from "./DeleteTaskDialog";
import { QaHistoryDialog } from "./QaHistoryDialog";
import { ReviewFindings, type FindingsSelection } from "./ReviewFindings";
import { RolePicker } from "./RolePicker";
import { TaskDescription, type TaskDescriptionHandle } from "./TaskDescription";
import { Timeline, type LogNavigation } from "./Timeline";
import { Button, Field, IconButton, Modal, RoleMark, Select, Toggle, roleName } from "./ui";

// Send one conversation command. `pending` is true until the response
// arrives, so that the controls cannot send the same command two times.
function useCommand(id: string) {
  const updated_at = useStore((s) => s.views[id]?.summary.updated_at);
  const setToast = useStore((s) => s.setToast);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const command = async (name: string, params: Record<string, unknown> = {}) => {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    try {
      await call("conversation.command", { id, name, params, updated_at });
      return true;
    } catch (e) {
      // Terminal changes do not send desktop notifications. Never replay the command.
      if (e instanceof BackendReplyError && e.message === "The conversation changed. Check the last turn and try again.") {
        try {
          await useStore.getState().openConversation(id);
        } catch {
          setToast("The conversation changed. Reopen it to see the latest turn.");
          return false;
        }
      }
      setToast((e as Error).message);
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  return [command, pending] as const;
}

// The header shows up to 3 lines of the original request. Then a
// button shows the full text, and a second button shows only 3 lines again.
// Both forms keep the line breaks that the user typed. Thus a request with many
// short lines also gets the button.
function TaskTitle({ task: fullTask, workspace, ref, name }: {
  name?: string | null;
  task: string;
  workspace: string;
  ref: RefObject<HTMLHeadingElement | null>;
}) {
  // The attached files show as chips below the title, not as the text list.
  const { body: task, paths } = splitAttachments(fullTask);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);

  // Measure only the 3-line form. The full form keeps the last result, so
  // that the "Show less" button stays visible.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [task, expanded, ref, name]);

  return (
    <div className="min-w-0 flex-1">
      <h1
        ref={ref}
        // The full form can scroll. Keyboard users can focus it and then scroll it with the arrow keys.
        tabIndex={expanded ? 0 : undefined}
        className={`min-w-0 whitespace-pre-wrap break-words leading-snug ${name ? "text-[13px] text-muted" : "text-[19px] font-bold"} ${
          expanded ? "max-h-[40vh] overflow-y-auto" : "line-clamp-3"
        }`}
      >
        {name && <span className="mb-1 block text-[19px] font-bold text-ink">{name}</span>}
        {task.trim() || (paths.length === 1 ? "Attached file" : "Attached files")}
      </h1>
      <SentAttachments paths={paths} workspace={workspace} className="mt-1.5" />
      {clamped && (
        <button className="mt-1 flex items-center gap-1 text-[12px] text-faint hover:text-muted" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

// An arrow at one side of the turn strip. Only the round button takes
// clicks; the fade lets clicks through to the pills below it.
function StripArrow({ side, onClick }: { side: "before" | "after"; onClick: () => void }) {
  const before = side === "before";
  const label = before ? "Show earlier turns" : "Show later turns";
  return (
    <div
      className={`pointer-events-none absolute bottom-1 top-0 flex w-14 items-center ${
        before ? "left-0 justify-start bg-linear-to-r" : "right-0 justify-end bg-linear-to-l"
      } from-panel from-40% to-transparent`}
    >
      <button
        // Keyboard users reach each pill with Tab, and a focused pill scrolls into view.
        tabIndex={-1}
        aria-label={label}
        title={label}
        onClick={onClick}
        className="pointer-events-auto flex h-6 w-6 items-center justify-center rounded-full border border-line bg-panel text-muted shadow-sm hover:bg-sunk hover:text-ink"
      >
        {before ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
      </button>
    </div>
  );
}

// The turn strip (GUI-9a): accepted turns and user follow-ups in sequence, then
// the turn in progress or the next role. The strip stays one line and follows
// its end, so that the newest item is visible, until the user scrolls it away
// from the end.
function Ledger({
  summary,
  logs,
  entries,
  reopenings,
  busy,
  waiting,
  onJump,
}: {
  summary: Summary;
  logs: AcceptedLog[];
  entries: Entry[];
  reopenings: Reopening[];
  busy: boolean;
  waiting: boolean;
  onJump: (targetId: string) => void;
}) {
  const strip = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  const [edges, setEdges] = useState<StripEdges>({ before: false, after: false });

  const blockers = useMemo(() => new Map(logs.filter((log) => log.role === "reviewer")
    .map((log) => [log.turn_number, reviewDecision(log.text)])), [logs]);
  const items = ledgerItems(summary, entries, reopenings);
  const empty = items.length === 0;

  const sync = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    // When the last item is visible, the strip follows its end again. This
    // also applies when a wider window or a narrower item makes all items fit:
    // such a change sends no scroll event, but the user can see the end.
    if (atStripEnd(el.scrollLeft, el.scrollWidth, el.clientWidth)) following.current = true;
    if (following.current) el.scrollLeft = el.scrollWidth;
    const now = stripEdges(el.scrollLeft, el.scrollWidth, el.clientWidth);
    setEdges((old) => (old.before === now.before && old.after === now.after ? old : now));
  }, []);

  // Each render can add an item or change its width. Run before paint, so
  // that the strip does not show a frame at the old position.
  useLayoutEffect(sync);

  // A change of the window width changes the visible part of the strip.
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [empty, sync]);

  if (empty) return null;
  const step = (direction: -1 | 1) => {
    const el = strip.current;
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ left: direction * stripStep(el.clientWidth), behavior: reduce ? "auto" : "smooth" });
  };

  return (
    <div
      className="relative"
      // On the outer strip, so that a wheel movement over an arrow button also
      // scrolls the strip. The header does not scroll vertically, so a vertical
      // wheel movement scrolls the strip horizontally.
      onWheel={(e) => {
        const el = strip.current;
        if (el && Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY;
      }}
    >
      <ol
        ref={strip}
        // The scroll padding keeps a focused pill clear of the arrow buttons.
        className="flex scroll-px-14 items-center gap-0 overflow-x-auto pb-1"
        aria-label="Turns"
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = atStripEnd(el.scrollLeft, el.scrollWidth, el.clientWidth);
          const now = stripEdges(el.scrollLeft, el.scrollWidth, el.clientWidth);
          setEdges((old) => (old.before === now.before && old.after === now.after ? old : now));
        }}
      >
        {items.map((item, i) => {
          const connector = i > 0 && <span className="h-px w-4 bg-line" aria-hidden />;
          if (item.kind === "accepted") {
            const b = blockers.get(item.turn_number);
            return (
              <li key={`turn-${item.turn_number}`} className={`role-${item.role} flex shrink-0 items-center`}>
                {connector}
                <button
                  onClick={() => onJump(`turn-${item.turn_number}`)}
                  title={`Turn ${item.turn_number}: ${roleName(item.role)}${item.role === "reviewer" ? (b === "Yes" ? ", blockers" : b === "No" ? ", no blockers" : "") : ""}`}
                  className="flex h-8 items-center gap-1.5 rounded-full bg-(--role) pl-2.5 pr-3 text-[12px] font-bold text-(--on-role)"
                >
                  <span className="font-mono">{item.turn_number}</span>
                  <span>{item.role === "implementer" ? "Impl" : "Review"}</span>
                  {item.role === "reviewer" && b === "Yes" && <span className="ml-0.5 rounded-full bg-white px-1.5 text-[11px] text-block">Blockers</span>}
                  {item.role === "reviewer" && b === "No" && <Check size={13} strokeWidth={3} />}
                </button>
              </li>
            );
          }
          if (item.kind === "followup") {
            const preview = item.text.replace(/\s+/g, " ").trim();
            const title = preview ? `Follow-up ${item.number}: ${preview.length > 80 ? preview.slice(0, 79).trimEnd() + "…" : preview}` : `Follow-up ${item.number}`;
            return (
              <li key={`followup-${item.number}`} className="flex shrink-0 items-center">
                {connector}
                <button
                  onClick={() => onJump(`followup-${item.number}`)}
                  title={title}
                  className="flex h-8 items-center gap-1.5 rounded-full border border-user/50 bg-user-soft pl-2.5 pr-3 text-[12px] font-bold text-user hover:bg-user hover:text-(--on-role)"
                >
                  <MessageSquare size={12} aria-hidden />
                  <span>Follow-up</span>
                </button>
              </li>
            );
          }
          if (item.kind === "live") {
            return (
              <li key={`live-${item.turn_number}`} className={`role-${item.role} flex shrink-0 items-center`}>
                {connector}
                <button
                  onClick={() => onJump(`turn-${item.turn_number}`)}
                  className={`flex h-8 items-center gap-1.5 rounded-full border-2 border-dashed border-(--role) px-3 text-[12px] font-bold text-(--role) ${waiting ? "pulse-wait" : ""}`}
                >
                  <span className="font-mono">{item.turn_number}</span>
                  <span>{busy ? (waiting ? "Waiting for you" : "Working") : summary.status === "interrupted" ? "Stopped" : "Not accepted"}</span>
                </button>
              </li>
            );
          }
          return (
            <li key={`next-${item.role}`} className={`role-${item.role} flex shrink-0 items-center`}>
              {connector}
              <span className="flex h-8 items-center rounded-full border border-dashed border-line px-3 text-[12px] text-faint">Next: {roleName(item.role)}</span>
            </li>
          );
        })}
      </ol>
      {edges.before && <StripArrow side="before" onClick={() => step(-1)} />}
      {edges.after && <StripArrow side="after" onClick={() => step(1)} />}
    </div>
  );
}

function RoleChip({ role, choice, editable, onEdit }: { role: Role; choice: RoleChoice; editable: boolean; onEdit: () => void }) {
  return (
    <div className={`role-${role} flex min-w-0 items-center gap-2 rounded-md bg-(--role-soft) px-2.5 py-1`}>
      <RoleMark role={role} className="text-[13px]" />
      <span className="truncate text-[13px]">
        {choice.provider}
        <span className="text-muted"> / {choice.model || "default model"}</span>
        {choice.effort && <span className="text-muted"> / {choice.effort}</span>}
      </span>
      {editable && (
        <IconButton label={`Change the ${role}`} className="h-6 w-6" onClick={onEdit}>
          <Pencil size={13} />
        </IconButton>
      )}
    </div>
  );
}

function ChangeRole({ view, role, onClose }: { view: View; role: Role; onClose: () => void }) {
  const [choice, setChoice] = useState<RoleChoice>(view.summary.roles[role] ?? { provider: null, model: null, effort: null });
  const [command, pending] = useCommand(view.summary.id);
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title={`Change the ${role}`} wide>
      <p className="mb-3 text-[13px] text-muted">
        {view.summary.chat
          ? "The next message starts a new provider session. It gets the saved messages and replies of this chat. Private session context does not transfer."
          : `The next ${role} turn starts a new provider session. It gets the task, the accepted logs, and your instructions. Private session context does not transfer.`}
      </p>
      <RolePicker role={role} value={choice} onChange={setChoice} workspace={view.summary.workspace} />
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!choice.provider || pending}
          onClick={async () => {
            if (await command("set_role", { role, choice })) onClose();
          }}
        >
          Save {role}
        </Button>
      </div>
    </Modal>
  );
}

// Keep a draft across a role change or the end of a task. A delayed
// receipt must settle before a follow-up can reuse the text or files.
function useTaskDraft(id: string, completed: boolean) {
  const key = taskDraftKey(id);
  const readText = completed ? continueDraftText : taskDraftText;
  const readFiles = completed ? continueDraftFiles : taskDraftFiles;
  const [text, setTextState] = useState(() => readText(id));
  const [files, setFilesState] = useState(() => readFiles(id));
  const [sending, setSending] = useState(() => !!sendingSteer(key));
  useLayoutEffect(() => {
    const sync = () => {
      const locked = !!sendingSteer(key);
      setSending(locked);
      if (completed && !locked && (taskDraftText(id) || taskDraftFiles(id).length)) {
        setContinueDraftText(id, [continueDraftText(id), taskDraftText(id)].filter(Boolean).join("\n\n"));
        setContinueDraftFiles(id, mergeAttachments(continueDraftFiles(id), taskDraftFiles(id)));
        clearTaskDraft(id);
      }
      setTextState(readText(id));
      setFilesState(readFiles(id));
    };
    sync();
    return subscribeComposerText(key, sync);
  }, [id, key, completed, readText, readFiles]);
  const setText = (value: string) => {
    (completed ? setContinueDraftText : setTaskDraftText)(id, value);
    setTextState(value);
  };
  const setFiles = (value: string[]) => {
    (completed ? setContinueDraftFiles : setTaskDraftFiles)(id, value);
    setFilesState(value);
  };
  return { text, setText, files, setFiles, sending };
}

// A completed task can continue with follow-up instructions (`/reopen TEXT`).
// Both roles get the instructions. The implementer starts. The follow-up gets
// its own number of reviews; the default is the saved review limit for new tasks.
function ContinueBar({ summary, findingsControl }: { summary: Summary; findingsControl: ReactNode }) {
  const worker = useStore((s) => s.workers[summary.id]) || IDLE;
  const [command, pending] = useCommand(summary.id);
  const defaultReviews = useStore((s) => s.defaults?.max_reviews) ?? summary.max_reviews ?? 7;
  const { text, setText, files, setFiles, sending } = useTaskDraft(summary.id, true);
  const [compose, staging] = useComposeMessage(summary.workspace);
  const [adding, setAdding] = useState(false);
  const busy = pending || staging || sending;
  // No send while mash writes pasted files: they belong to this message.
  const blocked = busy || adding;
  const [reviews, setReviews] = useState<number | null>(null);
  const count = reviews ?? defaultReviews;
  const valid = (text.trim() !== "" || files.length > 0) && Number.isInteger(count) && count > 0;
  const approved = summary.completion_reason === "reviewer_approved";

  const submit = async () => {
    if (!valid || blocked) return;
    const message = await compose(text, files);
    if (message === null) return;
    clearPendingChatDraft(summary.id);
    if (await command("reopen", { text: message, reviews: count })) {
      setText("");
      setFiles([]);
      setReviews(null);
    }
  };

  return (
    <div className="border-t border-line bg-panel">
      <div className="mx-auto flex max-w-[900px] flex-col gap-2 px-8 py-3">
        <span className={`text-[13px] ${approved ? "text-pass" : "text-wait"}`}>
          {approved ? "Completed. The reviewer reported no blocking issue." : "Completed. You accepted the result with blockers."}
        </span>
        <TaskDescription
          workspace={summary.workspace}
          value={text}
          onChange={setText}
          onStart={submit}
          readOnly={busy}
          label="Follow-up instructions"
          placeholder="To continue this task, enter follow-up instructions. For example: Address the non-blocking feedback. Type @ to find a project file."
          variant="compact"
          autoFocus={false}
          attachments={files}
          onAttachmentsChange={setFiles}
          onAddingChange={setAdding}
        />
        <div className="flex flex-wrap items-center gap-2">
          <span className="role-implementer">
            <Button variant="role" disabled={!valid || blocked} onClick={submit} title="Both roles get the instructions. The implementer starts.">
              Continue task
            </Button>
          </span>
          <Button
            disabled={blocked}
            onClick={async () => {
              if (blocked) return;
              const draft = text.trim();
              const message = await compose(draft, files);
              if (message === null) return;
              stageSentChatDraft(summary.id, draft, summary.chat_turn_count, worker.alive && summary.status !== "completed", files);
              if (!(await command("enter_chat", { text: message }))) {
                clearPendingChatDraft(summary.id);
              }
            }}
            title="Pause the reviewer and continue this conversation in single-agent chat mode with the implementer."
          >
            <MessageSquare size={13} /> Chat with implementer
          </Button>
          <label className="flex items-center gap-1.5 text-[13px] text-muted">
            More reviews
            <input
              type="number"
              min={1}
              className="w-16 rounded border border-line bg-panel px-1.5 py-0.5 text-ink"
              value={Number.isFinite(count) ? count : ""}
              onChange={(e) => setReviews(e.target.value === "" ? NaN : Number(e.target.value))}
            />
          </label>
          {findingsControl && <div className="ml-auto">{findingsControl}</div>}
        </div>
      </div>
    </div>
  );
}

// The active task role and the chat implementer use the same send path.
function MessageComposer({ summary, findingsControl, pin }: { summary: Summary; findingsControl: ReactNode; pin: () => void }) {
  const id = summary.id;
  const draftId = summary.chat ? id : taskDraftKey(id);
  const role = summary.chat ? "implementer" : summary.current_role ?? summary.next_role ?? "implementer";
  const input = useRef<TaskDescriptionHandle>(null);
  const [sending, setSending] = useState(() => !!sendingSteer(draftId));
  const worker = useStore((s) => s.workers[summary.id]) || IDLE;
  const setToast = useStore((s) => s.setToast);
  const [command, pending] = useCommand(summary.id);
  const [text, setTextState] = useState(() => composerText(draftId));
  const [files, setFilesState] = useState(() => composerFiles(draftId));
  useEffect(() => {
    setTextState(composerText(draftId));
    setFilesState(composerFiles(draftId));
    setSending(!!sendingSteer(draftId));
    return subscribeComposerText(draftId, (value) => {
      setSending(!!sendingSteer(draftId));
      setTextState(value);
      setFilesState(composerFiles(draftId));
    });
  }, [draftId]);
  const setText = (value: string) => {
    setComposerText(draftId, value);
    setTextState(value);
  };
  const setFiles = (paths: string[]) => {
    setComposerFiles(draftId, paths);
    setFilesState(paths);
  };
  const [compose, staging] = useComposeMessage(summary.workspace);
  const [adding, setAdding] = useState(false);
  const busy = worker.busy;
  // No send while mash writes pasted files: they belong to this message.
  const target = steerTarget(worker);
  const steerHint = ["antigravity", "codex"].includes(summary.roles[role]?.provider ?? "")
    ? `Enter sends to the ${role} during this turn.`
    : `Enter sends to the ${role} after active tools finish.`;
  const locked = sending || hasPendingChatSend(id) || staging || pending;
  const canSend = (!!text.trim() || files.length > 0) && ((summary.chat && !busy) || !!target) && !locked && !adding;

  const steer = async (target: string) => {
    const steerId = crypto.randomUUID();
    const draft = beginSteer(draftId, steerId);
    if (!draft) return;
    input.current?.focusEnd();
    pin();
    let copies: string[] = [];
    let submitted = false;
    let accepted = false;
    let refresh = false;
    try {
      const staged = await stageAttachments(summary.workspace, draft.files);
      draft.staged = staged.map((a) => a.absolute);
      copies = staged.filter((a) => a.copied).map((a) => a.absolute);
      if (sendingSteer(draftId) !== draft) return;
      submitted = true;
      const result = await call<SteerResult>("conversation.steer", {
        id, steer_target: target, steer_id: steerId, text: withAttachments(draft.text, staged),
      });
      accepted = result.disposition === "accepted";
      refresh = !!result.refresh;
      if (!accepted) setToast(result.reason === "save_failed"
        ? "Mash could not save the message. Your draft is still in the box."
        : summary.chat ? "The turn ended. Press Enter to send this as a new message."
          : "The turn ended. Check the active role before you send the draft.");
    } catch (error) {
      if (!submitted) {
        setToast((error as Error).message);
      } else {
        // A failed connection can hide a successful save. Never resend here.
        const detail = await call<Detail>("conversation.get", { id }).catch(() => null);
        accepted = !!detail?.task_steers?.some((s) => s.steer_id === steerId) || !!detail?.chat_turns.some((t) =>
          t.steer_id === steerId || t.steers?.some((s) => s.steer_id === steerId));
        refresh = accepted;
        if (!accepted && sendingSteer(draftId) === draft) {
          setToast("Mash could not confirm delivery. Check the conversation before you send the message again.");
          copies = [];
        }
      }
    } finally {
      finishSteer(draftId, steerId, accepted);
      if (refresh) void useStore.getState().openConversation(id).catch((e) => setToast(e.message));
      if (!accepted) discardAttachmentCopies(summary.workspace, copies);
    }
  };
  const send = async () => {
    if (!canSend || sendingSteer(draftId)) return;
    if (target) return steer(target);
    if (!summary.chat) return;
    const message = await compose(text, files);
    if (message === null) return;
    if (await command("message", { text: message })) {
      setText("");
      setFiles([]);
    }
  };
  const resumeErr = summary.chat && !busy && summary.has_saved_session?.implementer ? summary.resume_error?.implementer || null : null;
  return (
    <div className={`role-${role} border-t border-line bg-panel`}>
      <div className="mx-auto flex max-w-[900px] flex-col gap-2 px-8 py-3">
        {resumeErr && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-sunk px-3 py-1.5 text-[12px] text-muted">
            <span className="min-w-0 flex-1 break-words">{resumeErr}</span>
            <Button
              className="ml-auto px-2 py-0.5 text-[12px]"
              disabled={pending}
              onClick={() => command("reset_session", { role: "implementer" })}
            >
              Start fresh session
            </Button>
          </div>
        )}
        <TaskDescription
          key={summary.id}
          ref={input}
          workspace={summary.workspace}
          value={text}
          onChange={setText}
          onStart={send}
          readOnly={locked}
          label="Message"
          placeholder={!summary.chat && !worker.supports_steer
            ? "Draft a message. Type @ to find a project file."
            : `Send a message to the ${role}. Type @ to find a project file.`}
          enterSends
          variant="compact"
          attachments={files}
          onAttachmentsChange={setFiles}
          onAddingChange={setAdding}
        />
        <div className="flex flex-wrap items-center gap-3">
          {busy || sending || staging ? (
            <>
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-(--role) border-t-transparent" aria-hidden />
              <span className="text-[13px] text-muted">
                {sending || staging ? "Sending…" : target ? steerHint
                  : worker.supports_steer ? "Starting turn…" : summary.chat ? "The implementer is working."
                    : `${roleName(role)} is working on turn ${summary.turn_number}.`}
              </span>
            </>
          ) : (
            <span className="text-[12px] text-faint">Enter sends. Shift-Enter adds a new line.</span>
          )}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {findingsControl}
            {busy && (
              <Button onClick={() => call("conversation.interrupt", { id, command_token: worker.command_token }).catch((e) => setToast(e.message))}>
                <Square size={12} fill="currentColor" /> {summary.chat ? "Stop" : "Stop turn"}
              </Button>
            )}
            {(!busy || worker.supports_steer || sending) && (
              <Button variant="role" aria-label={busy ? "Send mid-turn message" : "Send"} disabled={!canSend} onClick={send}>
                <Send size={13} /> Send
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// Add a reviewer to a pure initial chat, or reinstate the reviewer on a task-derived chat.
function AddReviewer({ summary, modeTransitions, onClose }: { summary: Summary; modeTransitions: ModeTransition[]; onClose: () => void }) {
  const defaults = useStore((s) => s.defaults);
  const taskDerived = !!summary.has_task_to_chat;
  const suspended = summary.suspended_reviewer ?? null;
  // For task-derived chats, pre-fill the paused reviewer; otherwise use the saved reviewer default or implementer.
  const preset = defaults?.roles.reviewer;
  const initialChoice = taskDerived && suspended?.provider ? suspended : preset?.provider ? preset : summary.roles.implementer;
  const [choice, setChoice] = useState<RoleChoice>(initialChoice);
  const [reviews, setReviews] = useState<number>(defaults?.max_reviews ?? 7);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [command, commandPending] = useCommand(summary.id);
  const [compose, staging] = useComposeMessage(summary.workspace);
  const [adding, setAdding] = useState(false);
  const pending = commandPending || staging;
  const instructions = useRef<TaskDescriptionHandle>(null);
  const sameAsPaused =
    taskDerived &&
    suspended != null &&
    (suspended.provider || null) === (choice.provider || null) &&
    (suspended.model || null) === (choice.model || null) &&
    (suspended.effort || null) === (choice.effort || null);
  const instructionsRequired = reinstateInstructionsRequired(summary, modeTransitions);
  // No start while mash writes pasted files: they belong to these instructions.
  const valid = !adding && !!choice.provider && Number.isInteger(reviews) && reviews > 0 && (!instructionsRequired || text.trim() !== "" || files.length > 0);
  // True from the start of `submit` until it fails. A started command can
  // still save the file paths, so a close in that time keeps the copies.
  const started = useRef(false);
  const submit = async () => {
    if (!valid || pending) return;
    started.current = true;
    const message = await compose(text, files);
    if (message === null) {
      started.current = false;
      return;
    }
    const cmd = taskDerived ? "reinstate_review" : "add_reviewer";
    if (await command(cmd, { choice, reviews, text: message })) onClose();
    else started.current = false;
  };
  // Without a start, remove the unsent pasted copies of the dialog.
  const cancel = () => {
    if (!started.current) discardAttachmentCopies(summary.workspace, files);
    onClose();
  };
  return (
    <Modal
      open
      onOpenChange={(v) => !v && cancel()}
      onEscapeKeyDown={(e) => {
        if (instructions.current?.dismissMention()) e.preventDefault();
      }}
      title={taskDerived ? "Bring back reviewer" : "Add a reviewer"}
      wide
    >
      <p className="mb-3 text-[13px] text-muted">
        {taskDerived
          ? "The implementer updates the cumulative implementation log, then the reviewer checks the current workspace and log."
          : "The implementer writes an implementation log of the chat result. Then the reviewer checks it."}
      </p>
      <div className="flex flex-col gap-3">
        <RolePicker role="reviewer" value={choice} onChange={setChoice} workspace={summary.workspace}>
          <button
            type="button"
            className="text-[13px] text-muted hover:text-ink"
            onClick={() => setChoice({ ...summary.roles.implementer })}
          >
            Use the implementer settings for the reviewer
          </button>
        </RolePicker>
        {taskDerived && suspended && (
          <p className="text-[12px] text-muted">
            {sameAsPaused
              ? summary.has_saved_session?.reviewer
                ? "Matches the paused reviewer. Mash will try to resume its saved session."
                : "Matches the paused reviewer. No saved session is available, so mash will start a new session."
              : "Different from the paused reviewer. Mash will start a new session."}
          </p>
        )}
        <Field label={taskDerived ? "More reviews" : "Review limit"}>
          <input
            type="number"
            min={1}
            step={1}
            className="w-24 rounded-md border border-line bg-panel px-2 py-1.5"
            value={Number.isFinite(reviews) ? reviews : ""}
            onChange={(e) => setReviews(e.target.value === "" ? NaN : Math.trunc(Number(e.target.value)))}
          />
        </Field>
        <TaskDescription
          ref={instructions}
          workspace={summary.workspace}
          value={text}
          onChange={setText}
          onStart={submit}
          readOnly={pending}
          label={instructionsRequired ? "Follow-up instructions (required)" : "Review instructions (optional)"}
          placeholder="For example: Check that the fix does not change the protocol. Type @ to find a project file."
          variant="field"
          autoFocus={false}
          attachments={files}
          onAttachmentsChange={setFiles}
          onAddingChange={setAdding}
        />
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={cancel}>Cancel</Button>
        <Button variant="primary" disabled={!valid || pending} onClick={submit}>
          {taskDerived ? "Bring back reviewer and start" : "Add reviewer and start"}
        </Button>
      </div>
    </Modal>
  );
}

function ActionBar({ view, findingsControl, pin }: { view: View; findingsControl: ReactNode; pin: () => void }) {
  const { summary } = view;
  const worker = useStore((s) => s.workers[summary.id]) || IDLE;
  const [command, pending] = useCommand(summary.id);
  const { text, setText, files, setFiles, sending } = useTaskDraft(summary.id, false);
  const [compose, staging] = useComposeMessage(summary.workspace);
  const [adding, setAdding] = useState(false);
  const busy = pending || staging || sending;
  // No send while mash writes pasted files: they belong to this text.
  const blocked = busy || adding;
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [confirmChat, setConfirmChat] = useState(false);
  const next = summary.next_role ?? "implementer";

  // Keep the input through log validation and role changes. Wait for a
  // late receipt before the idle controls can reuse the draft.
  if (worker.busy || sending) {
    return <MessageComposer key={taskDraftKey(summary.id)} summary={summary} findingsControl={findingsControl} pin={pin} />;
  }

  if (summary.status === "completed") return <ContinueBar summary={summary} findingsControl={findingsControl} />;

  if (!summary.incomplete) {
    return (
      <div className="border-t border-line bg-panel">
        <div className="mx-auto flex max-w-[900px] flex-wrap items-center gap-3 px-8 py-3 text-[13px]">
          <span className="text-muted">You aborted this task.</span>
          {findingsControl && <div className="ml-auto">{findingsControl}</div>}
        </div>
      </div>
    );
  }

  // Send the text and the files, then clear the box.
  const send = async (name: string, params: Record<string, unknown>) => {
    if (blocked) return;
    const message = await compose(text, files);
    if (message === null) return;
    if (await command(name, { ...params, text: message })) {
      setText("");
      setFiles([]);
    }
  };
  const run = (role: Role) => send("run", { role });
  const recoveryRoles = summary.turn_phase === "finalizing" ? [] : resumeRecoveryRoles(summary);

  return (
    <div className="border-t border-line bg-panel">
      <div className="mx-auto flex max-w-[900px] flex-col gap-2 px-8 py-3">
        {recoveryRoles.map((role) => (
          <div key={role} className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-sunk px-3 py-1.5 text-[12px] text-muted">
            <span className="min-w-0 flex-1 break-words">{summary.resume_error?.[role]}</span>
            <Button
              className="ml-auto px-2 py-0.5 text-[12px]"
              disabled={busy}
              onClick={() => command("reset_session", { role })}
            >
              Start fresh {role} session
            </Button>
          </div>
        ))}
        <TaskDescription
          workspace={summary.workspace}
          value={text}
          onChange={setText}
          onStart={() => {
            if (!blocked) run(next);
          }}
          readOnly={busy}
          label="Instructions for the next turn"
          placeholder={`Optional instructions for the next turn. The ${next} is next. Type @ to find a project file.`}
          variant="compact"
          autoFocus={false}
          attachments={files}
          onAttachmentsChange={setFiles}
          onAddingChange={setAdding}
        />
        <div className="flex flex-wrap items-center gap-2">
          {[next, next === "implementer" ? "reviewer" : "implementer"].map((role, i) => (
            <span key={role} className={`role-${role}`}>
              <Button variant={i === 0 ? "role" : "quiet"} disabled={blocked} onClick={() => run(role as Role)}>
                {summary.turn_number === 0 ? "Start" : "Run"} {role}
              </Button>
            </span>
          ))}
          <Button
            disabled={(!text.trim() && !files.length) || blocked}
            title="Save the text as a note for the next turn of each role. No turn starts."
            onClick={() => send("clarify", {})}
          >
            Save note for both roles
          </Button>
          {summary.turn_phase !== "finalizing" && (
            <Button
              disabled={blocked}
              title="Pause the reviewer and chat directly with the implementer."
              onClick={() => setConfirmChat(true)}
            >
              <MessageSquare size={13} /> Chat with implementer
            </Button>
          )}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {findingsControl}
            <Button disabled={busy} onClick={() => setConfirmAbort(true)}>
              Abort task
            </Button>
          </div>
        </div>
      </div>
      <Modal open={confirmChat} onOpenChange={setConfirmChat} title="Chat with implementer?">
        <p className="mb-3 text-[13px] text-muted">
          Mash pauses the reviewer session so you can chat directly with the implementer. Accepted logs stay, and you can bring the reviewer back later.
        </p>
        {summary.status === "interrupted" && (
          <p className="mb-3 text-[13px] text-wait">
            The previous turn stopped before completion. The workspace may contain partial changes or temporary validation files.
          </p>
        )}
        {(text.trim() || files.length > 0) && (
          <p className="mb-3 text-[13px] text-muted">
            {text.trim() && files.length
              ? "Your typed text and attached files will move to the chat message box so you can review or send them."
              : files.length
                ? "Your attached files will move to the chat message box so you can review or send them."
                : "Your typed text will move to the chat message box so you can review or send it."}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={() => setConfirmChat(false)}>Cancel</Button>
          <Button
            variant="primary"
            disabled={blocked}
            onClick={async () => {
              if (blocked) return;
              setConfirmChat(false);
              const draft = text;
              if (draft.trim() || files.length) stageChatDraft(summary.id, draft, worker.alive, files);
              if (!(await command("enter_chat", { text: "" }))) {
                clearPendingChatDraft(summary.id);
              }
            }}
          >
            Chat with implementer
          </Button>
        </div>
      </Modal>
      <Modal open={confirmAbort} onOpenChange={setConfirmAbort} title="Abort this task?">
        <p className="mb-4 text-[13px] text-muted">Mash stops both agent sessions and marks the task as aborted. Workspace changes and logs stay. You cannot resume an aborted task.</p>
        <div className="flex justify-end gap-2">
          <Button onClick={() => setConfirmAbort(false)}>Keep task</Button>
          <Button
            variant="danger"
            onClick={async () => {
              setConfirmAbort(false);
              await command("abort");
            }}
          >
            Abort task
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function newFindingsMemory() {
  const selection: FindingsSelection = { filter: "All", reviewTurn: null, finding: null, expanded: new Set<string>() };
  return { selection, parse: createFindingLogCache(), visited: false, visible: false, returningFromSource: false, scroll: 0, timelineScroll: 0 };
}

const findingsMemory = new Map<string, ReturnType<typeof newFindingsMemory>>();
useStore.subscribe((state, previous) => {
  if (state.views === previous.views) return;
  for (const id of findingsMemory.keys()) if (!state.views[id]) findingsMemory.delete(id);
});

export function ConversationView({ id }: { id: string }) {
  const view = useStore((s) => s.views[id]);
  const worker = useStore((s) => s.workers[id]) || IDLE;
  const defaults = useStore((s) => s.defaults);
  const outputModeOverrides = useStore((s) => s.outputModeOverrides);
  const setConversationOutputMode = useStore((s) => s.setConversationOutputMode);
  const summaryFromList = useStore((s) => Object.values(s.conversations).flat().find((c) => c.id === id));
  const pendingScroll = useStore((s) => (s.pendingScroll?.conversation === id ? s.pendingScroll : null));
  const clearPendingScroll = useStore((s) => s.clearPendingScroll);
  const setToast = useStore((s) => s.setToast);
  const [editRole, setEditRole] = useState<Role | null>(null);
  const [addReviewer, setAddReviewer] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [qaOpen, setQaOpen] = useState(false);
  const [editLimit, setEditLimit] = useState(false);
  const [limit, setLimit] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const timelineContent = useRef<HTMLDivElement>(null);
  const findingsScroller = useRef<HTMLDivElement>(null);
  const findingsButton = useRef<HTMLButtonElement>(null);
  const sourceOpener = useRef<HTMLButtonElement | null>(null);
  const missingSourceNotice = useRef<HTMLParagraphElement>(null);
  const restoringPane = useRef<"timeline" | "findings" | "return" | null>(null);
  const logRequest = useRef(0);
  const [memory] = useState(() => findingsMemory.get(id) ?? newFindingsMemory());
  if (view && !findingsMemory.has(id)) findingsMemory.set(id, memory);
  const [findingsVisible, setFindingsVisible] = useState(memory.visible);
  const [findingsVisited, setFindingsVisited] = useState(memory.visited);
  const [findingSelection, setFindingSelection] = useState(memory.selection);
  const [logNavigation, setLogNavigation] = useState<LogNavigation>();
  const [returningFromSource, setReturningFromSource] = useState(memory.returningFromSource);
  const [missingSource, setMissingSource] = useState<FindingSource>();
  const pinned = useRef(!pendingScroll);
  const scrollAnchor = useRef<{ groupId: string; topOffset: number } | null>(null);
  const [command, pending] = useCommand(id);

  const outputMode = resolveOutputMode(defaults, outputModeOverrides, id);
  const visibleAnchor = useRef<{ groupId: string; topOffset: number } | null>(null);

  const prevGroups = useRef<{ id: string; groups: Group[] }>({ id, groups: [] });
  const groups = useMemo(() => {
    if (!view) {
      prevGroups.current = { id, groups: [] };
      return [];
    }
    const raw = timelineGroups(view.entries, view.logs, view.chat, view.reopenings, view.modeTransitions, view.taskSteers);
    const prior = prevGroups.current.id === id ? prevGroups.current.groups : [];
    const next = stabilizeGroups(prior, raw);
    prevGroups.current = { id, groups: next };
    return next;
  }, [id, view?.entries, view?.logs, view?.chat, view?.reopenings, view?.modeTransitions, view?.taskSteers]);

  const activeRequestId = worker.alive ? (worker.pending_request?.id ?? null) : null;
  const turnRunning = worker.alive && worker.busy;

  const findingTurnsKey = view ? acceptedFindingTurnsKey(view.summary.accepted_turns) : "";
  const findingEntriesKey = view ? findingsRelevantEntriesKey(view.entries) : "";
  const findings = useMemo(() => view && buildFindingsHistory(
    id, view.summary.accepted_turns, view.logs, view.entries, view.reopenings, memory.parse,
    // Stream and timer updates need only the acceptance and attribution keys.
  ), [id, memory, findingTurnsKey, findingEntriesKey, view?.logs, view?.reopenings]);
  const timelineLogWarnings = useMemo(() => findings && !findings.reviews.length
    ? findings.warnings.filter((warning) => warning.excerpt && warning.source.role === "implementer")
    : undefined, [findings]);
  const selectFinding = useCallback((selection: FindingsSelection) => {
    memory.selection = selection;
    setFindingSelection(selection);
  }, [memory]);
  const openFindings = () => {
    if (!returningFromSource) memory.timelineScroll = scroller.current?.scrollTop ?? 0;
    memory.visible = true;
    memory.visited = true;
    memory.returningFromSource = false;
    restoringPane.current = returningFromSource ? "return" : "findings";
    setFindingsVisited(true);
    setFindingsVisible(true);
    setReturningFromSource(false);
    setLogNavigation(undefined);
    setMissingSource(undefined);
  };
  const closeFindings = useCallback(() => {
    memory.visible = false;
    restoringPane.current = "timeline";
    pinned.current = false;
    setFindingsVisible(false);
  }, [memory]);
  const completeLogJump = useCallback((request: number) => {
    setLogNavigation((active) => active?.request === request ? undefined : active);
  }, []);
  const openFindingSource = useCallback((target: FindingSource, opener: HTMLButtonElement) => {
    memory.scroll = findingsScroller.current?.scrollTop ?? memory.scroll;
    memory.visible = false;
    memory.returningFromSource = true;
    sourceOpener.current = opener;
    pinned.current = false;
    setMissingSource(undefined);
    setReturningFromSource(true);
    setLogNavigation({ target, request: ++logRequest.current, onComplete: completeLogJump });
    setFindingsVisible(false);
  }, [memory, completeLogJump]);

  useLayoutEffect(() => {
    const action = restoringPane.current;
    if (!action) {
      if (findingsVisible && findingsScroller.current) findingsScroller.current.scrollTop = memory.scroll;
      return;
    }
    restoringPane.current = null;
    if (action === "timeline") {
      if (scroller.current) scroller.current.scrollTop = memory.timelineScroll;
      findingsButton.current?.focus({ preventScroll: true });
    } else {
      if (findingsScroller.current) findingsScroller.current.scrollTop = memory.scroll;
      const opener = action === "return" && sourceOpener.current?.isConnected ? sourceOpener.current : null;
      (opener ?? document.getElementById("review-findings-title"))?.focus({ preventScroll: true });
    }
  }, [findingsVisible, memory]);

  useLayoutEffect(() => {
    if (!logNavigation || findingsVisible) return;
    const targetId = logCardId(logNavigation.target);
    const available = view?.logs.some((log) => logCardId(log) === targetId && log.text.trim());
    if (!available || !document.getElementById(targetId)) {
      setMissingSource(logNavigation.target);
      completeLogJump(logNavigation.request);
    }
  }, [logNavigation, findingsVisible, view?.logs, completeLogJump]);

  useLayoutEffect(() => {
    if (missingSource) missingSourceNotice.current?.focus({ preventScroll: true });
  }, [missingSource]);

  // Fingerprint Q&A-relevant entries so live stream/activity/debug updates reuse the previous qaHistory.
  const qaEntriesKey = view ? qaRelevantEntriesKey(view.entries) : "";
  const qaHistory = useMemo(() => {
    if (!view) return { ordered: [], decisionsSeparate: [], restoredOnly: [], canonicalByQaKey: new Map(), totalCount: 0 };
    return buildReferenceQaHistory(groups, view.askUserHistory, view.chat, view.modeTransitions, {
      activeRequestId,
      running: turnRunning,
    });
    // Intentionally keyed on qaEntriesKey rather than raw view.entries so stream chunks do not rebuild history.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qaEntriesKey, view?.logs, view?.askUserHistory, view?.chat, view?.reopenings, view?.modeTransitions, activeRequestId, turnRunning]);

  const captureVisibleAnchor = (el: HTMLDivElement | null): { groupId: string; topOffset: number } | null => {
    if (!el || pinned.current) return null;
    const rect = el.getBoundingClientRect();
    const sections = el.querySelectorAll<HTMLElement>("[data-timeline-group]");
    for (const sec of sections) {
      const secRect = sec.getBoundingClientRect();
      if (secRect.bottom > rect.top + 8) {
        return { groupId: sec.dataset.timelineGroup!, topOffset: secRect.top - rect.top };
      }
    }
    return null;
  };

  const changeOutputMode = (next: TaskOutputMode) => {
    if (!findingsVisible && !logNavigation) scrollAnchor.current = captureVisibleAnchor(scroller.current);
    setConversationOutputMode(id, next);
  };

  const jumpToAnchor = (targetId: string) => {
    setMissingSource(undefined);
    setLogNavigation(undefined);
    const target = document.getElementById(targetId);
    if (!target) return;
    pinned.current = false;
    if (findingsVisible) {
      memory.visible = false;
      setFindingsVisible(false);
    }
    window.requestAnimationFrame(() => {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    });
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && !findingsVisible && !logNavigation && pinned.current) el.scrollTop = el.scrollHeight;
  }, [view?.entries, findingsVisible, logNavigation]);

  const prevOutputMode = useRef(outputMode);
  useLayoutEffect(() => {
    const modeChanged = prevOutputMode.current !== outputMode;
    prevOutputMode.current = outputMode;
    if (!modeChanged || findingsVisible || logNavigation) return;
    const el = scroller.current;
    if (!el) return;
    const saved = scrollAnchor.current ?? (pinned.current ? null : visibleAnchor.current);
    scrollAnchor.current = null;
    if (saved) {
      const target = Array.from(el.querySelectorAll<HTMLElement>("[data-timeline-group]")).find(
        (sec) => sec.dataset.timelineGroup === saved.groupId,
      );
      if (target) {
        const targetRect = target.getBoundingClientRect();
        const currentTopOffset = targetRect.top - el.getBoundingClientRect().top;
        el.scrollTop = clampRestoredScrollTop(el.scrollTop, currentTopOffset, saved.topOffset, targetRect.height);
        visibleAnchor.current = captureVisibleAnchor(el);
      }
    } else if (pinned.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [outputMode, findingsVisible, logNavigation]);

  // Markdown can change the height of a reply between stream events.
  const streaming = view?.entries.at(-1)?.open;
  useEffect(() => {
    const el = scroller.current;
    if (!el || findingsVisible || logNavigation) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (streaming && timelineContent.current) observer.observe(timelineContent.current);
    return () => observer.disconnect();
  }, [view != null, findingsVisible, logNavigation, streaming]);

  useEffect(() => {
    pinned.current = useStore.getState().pendingScroll?.conversation !== id;
  }, [id]);

  useEffect(() => {
    if (!pendingScroll || !view?.loaded) return;
    if (findingsVisible) {
      memory.visible = false;
      setFindingsVisible(false);
      return;
    }
    const target = document.getElementById(pendingScroll.targetId);
    const action = resolvePendingScroll(!!target, pendingScroll.settled);
    if (action === "wait") return;
    if (action === "scroll" && target) {
      pinned.current = false;
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    } else if (action === "clear") {
      pinned.current = true;
      const el = scroller.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    clearPendingScroll(id);
  }, [
    id,
    pendingScroll,
    view?.loaded,
    view?.entries.length,
    view?.logs.length,
    view?.chat.length,
    view?.reopenings.length,
    view?.modeTransitions.length,
    clearPendingScroll,
    findingsVisible,
    memory,
  ]);

  if (!view) {
    return <div className="flex h-full items-center justify-center text-muted">{summaryFromList ? "Loading the conversation..." : "The conversation does not exist."}</div>;
  }

  const { summary } = view;
  const request = worker.pending_request;
  const state = conversationState(summary, worker);
  const editable = summary.incomplete && !worker.busy && summary.turn_phase !== "finalizing";
  const chat = summary.chat;
  const showOutputSelector = SHOW_CONVERSATION_OUTPUT_SELECTOR && supportsOutputViewToggle(summary);
  const loadingFindings = !view.loaded && (findings?.warnings.some((warning) => !warning.source.available) ?? false);
  const findingsControl = findings?.reviews.length ? (
    <Button
      ref={findingsButton}
      type="button"
      className="whitespace-nowrap"
      aria-expanded={findingsVisible}
      aria-controls={findingsVisited ? "review-findings-pane" : undefined}
      onClick={findingsVisible ? closeFindings : openFindings}
    >
      {findingsVisible ? "Back to conversation" : returningFromSource ? "Back to findings" : "Review findings"}
    </Button>
  ) : null;
  syncComposerMode(id, chat, worker.busy, summary.chat_turn_count);

  return (
    <div className="isolate flex h-full min-w-0 flex-col">
      <header className="relative border-b border-line bg-panel">
        <ConversationFind
          key={findingsVisible ? "findings" : "timeline"}
          title={title}
          pane={findingsVisible ? findingsScroller : scroller}
        />
        <div className="mx-auto flex max-w-[900px] flex-col gap-3 px-8 pb-3 pt-5">
          <div className="flex items-start gap-3">
            <TaskTitle ref={title} task={summary.task} workspace={summary.workspace} name={summary.name} />
            <RenameButton summary={summary} />
            <IconButton label={chat ? "Delete chat" : "Delete task"} onClick={() => setConfirmDelete(true)} disabled={worker.busy}>
              <Trash2 size={15} />
            </IconButton>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {ROLES.map((role) => {
              const choice = summary.roles[role];
              return choice && <RoleChip key={role} role={role} choice={choice} editable={editable} onEdit={() => setEditRole(role)} />;
            })}
            <span className="mx-1 h-4 w-px bg-line" aria-hidden />
            <Toggle checked={summary.yolo} label={summary.yolo ? "YOLO · automatic approval" : "YOLO"} disabled={!summary.incomplete || worker.busy || pending} onChange={(v) => command("yolo", { enabled: v })} />
            <span className="mx-1 h-4 w-px bg-line" aria-hidden />
            {chat ? (
              <span className="role-reviewer">
                <Button
                  disabled={!canReinstateOrAddReviewer(summary, editable)}
                  title={
                    summary.has_task_to_chat
                      ? "Bring back the reviewer. The implementer updates the cumulative implementation log, then the reviewer checks it."
                      : "The implementer writes an implementation log of the chat result. Then a reviewer checks it."
                  }
                  onClick={() => setAddReviewer(true)}
                >
                  <UserPlus size={13} /> {summary.has_task_to_chat ? "Bring back reviewer" : "Add reviewer"}
                </Button>
              </span>
            ) : editLimit ? (
              <form
                className="flex items-center gap-1 text-[13px]"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (await command("max_reviews", { value: limit })) setEditLimit(false);
                }}
              >
                <label htmlFor="limit">Review limit</label>
                <input id="limit" type="number" min={(summary.max_reviews ?? 0) + 1} autoFocus className="w-16 rounded border border-line bg-panel px-1.5 py-0.5" value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
                <Button type="submit" variant="primary" className="px-2 py-0.5" disabled={pending}>
                  Save
                </Button>
                <Button type="button" className="px-2 py-0.5" onClick={() => setEditLimit(false)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <button
                className="text-[13px] text-muted enabled:hover:text-ink"
                disabled={!editable}
                title={editable ? "Increase the review limit" : undefined}
                onClick={() => {
                  setLimit((summary.max_reviews ?? 0) + 1);
                  setEditLimit(true);
                }}
              >
                Reviews {summary.review_count} of {summary.max_reviews}
              </button>
            )}
            {(qaHistory.totalCount > 0 || showOutputSelector) && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {qaHistory.totalCount > 0 && (
                  <Button
                    className="px-2.5 py-1 text-[12px]"
                    title="Show questions and answers for this conversation"
                    onClick={() => setQaOpen(true)}
                  >
                    <MessageCircleQuestion size={13} aria-hidden />
                    Q&amp;A ({qaHistory.totalCount})
                  </Button>
                )}
                {showOutputSelector && (
                  <label className="inline-flex items-center gap-1.5 text-[12px] text-muted">
                    <span>Output</span>
                    <Select
                      aria-label="Conversation output detail"
                      title="Select output detail for this conversation: Focused (responses, logs, and Q&A), Compact (also show one-line tool calls), or Verbose (show saved tool output inline and folded-output notices for full provider records). Set the default in Preferences."
                      className="w-auto py-1 text-[12px]"
                      value={outputMode}
                      onChange={(e) => changeOutputMode(e.target.value as TaskOutputMode)}
                    >
                      {TASK_OUTPUT_MODES.map((mode) => (
                        <option key={mode} value={mode}>
                          {OUTPUT_MODE_LABELS[mode]}
                        </option>
                      ))}
                    </Select>
                  </label>
                )}
              </div>
            )}
          </div>
          {(!chat || summary.accepted_turns.length > 0 || view.logs.length > 0) && <Ledger summary={summary} logs={view.logs} entries={view.entries} reopenings={view.reopenings} busy={worker.busy} waiting={state === "waiting"} onJump={jumpToAnchor} />}
        </div>
      </header>

      <div
        ref={scroller}
        hidden={findingsVisible}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (findingsVisible || logNavigation) return;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          visibleAnchor.current = captureVisibleAnchor(el);
        }}
      >
        <div ref={timelineContent} className="mx-auto max-w-[900px] px-8 py-6">
          {view.entries.length === 0 &&
          view.logs.length === 0 &&
          view.askUserHistory.length === 0 &&
          view.chat.length === 0 &&
          view.reopenings.length === 0 &&
          view.modeTransitions.length === 0 ? (
            <p className="text-muted">{chat ? "The chat starts..." : "No agent activity is saved for this task."}</p>
          ) : (
            <Timeline
              entries={view.entries}
              logs={view.logs}
              askUserHistory={view.askUserHistory}
              groups={groups}
              qaHistory={qaHistory}
              chat={view.chat}
              conversions={view.conversions}
              reopenings={view.reopenings}
              modeTransitions={view.modeTransitions}
              chatOutcomes={view.chatOutcomes}
              summary={summary}
              busy={turnRunning}
              activeRequestId={activeRequestId}
              outputMode={outputMode}
              logNavigation={logNavigation}
              logWarnings={timelineLogWarnings}
            />
          )}
        </div>
      </div>

      {findingsVisited && findings && (
        <div
          id="review-findings-pane"
          ref={findingsScroller}
          hidden={!findingsVisible}
          className="min-h-0 flex-1 overflow-y-auto"
          onScroll={(event) => {
            if (findingsVisible) memory.scroll = event.currentTarget.scrollTop;
          }}
        >
          <ReviewFindings
            history={findings}
            summary={summary}
            selection={findingSelection}
            onSelect={selectFinding}
            onOpen={openFindingSource}
            onClose={closeFindings}
            loading={loadingFindings}
          />
        </div>
      )}

      {missingSource && (
        <p ref={missingSourceNotice} role="status" tabIndex={-1} className="mx-auto w-full max-w-[900px] px-8 py-2 text-[13px] text-muted">
          The {roleName(missingSource.role).toLowerCase()} log for turn {missingSource.turn_number} is unavailable.
        </p>
      )}
      {request && worker.alive ? (
        <RequestPanel
          conversation={id}
          request={request}
          findingsControl={findingsControl}
          onStop={worker.busy ? () => call("conversation.interrupt", { id, command_token: worker.command_token }).catch((e) => setToast(e.message)) : undefined}
        />
      ) : chat ? (
        <MessageComposer key={id} summary={summary} findingsControl={findingsControl} pin={() => { pinned.current = true; }} />
      ) : (
        <ActionBar key={id} view={view} findingsControl={findingsControl} pin={() => { pinned.current = true; }} />
      )}

      {editRole && <ChangeRole view={view} role={editRole} onClose={() => setEditRole(null)} />}
      {addReviewer && <AddReviewer summary={summary} modeTransitions={view.modeTransitions} onClose={() => setAddReviewer(false)} />}
      {confirmDelete && <DeleteTaskDialog summary={summary} onClose={() => setConfirmDelete(false)} />}
      <QaHistoryDialog open={qaOpen} onOpenChange={setQaOpen} history={qaHistory} onJump={jumpToAnchor} />
    </div>
  );
}

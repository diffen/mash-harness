import { createContext, memo, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CornerDownRight, Bug, Check, ChevronDown, ChevronRight, Copy, FileText, MessageCircleQuestion, MessageSquare, UserPlus, Wrench } from "lucide-react";
import { chatParts, chatTurnState, timelineGroups, turnOfPath, type ChatOutcomes, type Entry, type Group, type LogEntry, type ModeChangeEntry, type ReopenEntry, type TurnEntry } from "../lib/merge";
import { logCardId, type FindingSource, type FindingsWarning } from "../lib/reviewFindings";
import { reviewDecision } from "../lib/reviewLog";
import {
  buildReferenceQaHistory,
  detailsSummaryLabel,
  formatCompactActionLine,
  nextOpenedLeafDetailKey,
  sectionParts,
  STEER_LABELS,
  supportsOutputViewToggle,
  type ActionPart,
  type DetailItem,
  type PermissionEntry,
  type QaEntry,
  type ReferenceQaHistory,
  type ReferenceQaItem,
} from "../lib/timelineView";
import type { AcceptedLog, AskUserRecord, ChatTurn, Conversion, ModeTransition, Reopening, Role, Summary, TaskOutputMode } from "../lib/types";
import { Md, RoleMark, TurnNumbers } from "./ui";
import { SentAttachments } from "./Attachments";
import { splitAttachments } from "../lib/attachments";
import { restoreSteer, sendingSteer, taskDraftKey } from "../lib/composer";

const DraftContext = createContext<string | null>(null);
const ActiveTaskTurn = createContext<number | null>(null);

function blockersOf(text: string): boolean | null {
  const decision = reviewDecision(text);
  return decision === null ? null : decision === "Yes";
}

export interface LogNavigation {
  target: FindingSource;
  request: number;
  onComplete: (request: number) => void;
}

const LogContext = createContext<{ navigation?: LogNavigation; warnings?: FindingsWarning[] }>({});

export function BlockerBadge({ value }: { value: boolean | null }) {
  if (value === null) return null;
  return value ? (
    <span className="rounded-full bg-block-soft px-2 py-0.5 text-[12px] font-medium text-block">Blockers</span>
  ) : (
    <span className="rounded-full bg-pass-soft px-2 py-0.5 text-[12px] font-medium text-pass">No blockers</span>
  );
}

function LogCard({ entry, initiallyOpen, workspace }: { entry: LogEntry; initiallyOpen: boolean; workspace?: string }) {
  const [open, setOpen] = useState(initiallyOpen);
  const { navigation, warnings } = useContext(LogContext);
  const card = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const number = entry.acceptedTurn ?? turnOfPath(entry.path);
  const id = number === null ? undefined : logCardId({ turn_number: number, role: entry.role });
  const request = navigation && logCardId(navigation.target) === id ? navigation.request : 0;
  const onComplete = navigation?.onComplete;
  const hasText = request !== 0 && !!entry.text.trim();
  useLayoutEffect(() => {
    if (!request || !hasText) return;
    if (!open) {
      setOpen(true);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      card.current?.scrollIntoView({ block: "start" });
      toggle.current?.focus({ preventScroll: true });
      onComplete?.(request);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [request, open, hasText, onComplete]);
  const review = entry.role === "reviewer";
  const blockers = review ? blockersOf(entry.text) : null;
  const body = review && blockers !== null ? entry.text.split("\n").slice(1).join("\n").trim() : entry.text;
  return (
    <div ref={card} id={id} className={`role-${entry.role} my-3 scroll-mt-3 rounded-lg border border-line bg-panel`}>
      <button ref={toggle} className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={15} className="text-faint" /> : <ChevronRight size={15} className="text-faint" />}
        <FileText size={15} className="text-(--role)" />
        <span className="font-bold">{review ? "Review log accepted" : "Implementation log accepted"}</span>
        <BlockerBadge value={blockers} />
        <span className="ml-auto truncate font-mono text-[11px] text-faint" title={entry.path}>
          {entry.path.split("/").pop()}
        </span>
      </button>
      {warnings?.filter((warning) => warning.source.turn_number === number && warning.source.role === entry.role).map((warning, index) => (
        <p key={index} className="border-t border-line px-4 py-2 text-[13px] text-muted">{warning.message}</p>
      ))}
      {open && (
        <div className="border-t border-line px-4 py-3">
          <Md text={body || "The log is empty."} workspace={workspace} hideImages />
        </div>
      )}
    </div>
  );
}

function Reasoning({ text, open: streaming }: { text: string; open?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="my-1.5">
      <button className="flex items-center gap-1 text-[12px] text-faint hover:text-muted" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {streaming ? "Thinking..." : "Reasoning"}
      </button>
      {open && <p className="mt-1 whitespace-pre-wrap border-l-2 border-line pl-3 text-[13px] italic text-muted">{text}</p>}
    </div>
  );
}

// Debug output: a full prompt or a raw provider line, shown as mash sent or received it.
function Debug({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [title, ...rest] = text.split("\n");
  return (
    <div className="my-1">
      <button className="flex max-w-full items-center gap-1 text-[12px] text-faint hover:text-muted" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Bug size={12} aria-hidden />
        <span className="truncate font-mono">{rest.length ? title : "Debug"}</span>
      </button>
      {open && (
        <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-sunk px-3 py-2 font-mono text-[11px] leading-relaxed text-muted">
          {rest.length ? rest.join("\n") : text}
        </pre>
      )}
    </div>
  );
}

function qaStatusLabel(qa: Pick<QaEntry, "status" | "statusDetail">): string | null {
  if (qa.status === "answered") return null;
  if (qa.status === "declined") return "Declined";
  if (qa.status === "pending") {
    return qa.statusDetail === "waiting_confirmation" ? "Waiting for confirmation" : "Waiting for your answer";
  }
  if (qa.statusDetail === "stopped_confirmation") return "Stopped before confirmation";
  if (qa.statusDetail === "stopped_answer") return "Stopped before answer";
  return "Cancelled";
}

function QaCard({ id, qa }: { id: string; qa: Pick<QaEntry, "role" | "message" | "items" | "combinedAnswer" | "status" | "statusDetail"> }) {
  const status = qaStatusLabel(qa);
  const actorLabel = qa.role === "implementer" ? "Implementer asked" : qa.role === "reviewer" ? "Reviewer asked" : "Mash decision";
  return (
    <div id={id} className={`${qa.role ? `role-${qa.role}` : ""} my-2.5 rounded-lg border border-line bg-panel px-4 py-3`}>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px]">
        <MessageCircleQuestion size={14} className={qa.role ? "text-(--role)" : "text-muted"} aria-hidden />
        <span className={`font-bold ${qa.role ? "text-(--role)" : "text-ink"}`}>{actorLabel}</span>
        {status && <span className="rounded-full bg-wait-soft px-2 py-0.5 text-[11px] font-medium text-wait">{status}</span>}
      </div>

      {qa.message && <p className="mb-2 whitespace-pre-wrap text-[13px] text-muted">{qa.message}</p>}

      <div className="divide-y divide-line">
        {qa.items.map((pair, idx) => (
          <div key={idx} className={idx === 0 ? "pb-2 last:pb-0" : "py-2 last:pb-0"}>
            {pair.header && <p className="mb-0.5 text-[11px] font-medium text-muted">{pair.header}</p>}
            <p className="whitespace-pre-wrap break-words text-[13px] text-ink">{pair.question}</p>
            {pair.answer !== null && (
              <div className="mt-1.5 flex items-start gap-2 text-[13px]">
                <span className="shrink-0 rounded bg-user-soft px-1.5 py-0.5 text-[11px] font-medium text-user">Your answer</span>
                <span className="min-w-0 whitespace-pre-wrap break-words font-medium text-ink">{pair.answer || "(empty)"}</span>
              </div>
            )}
          </div>
        ))}
      </div>

      {qa.combinedAnswer !== null && (
        <div className="mt-2 flex items-start gap-2 border-t border-line pt-2 text-[13px]">
          <span className="shrink-0 rounded bg-user-soft px-1.5 py-0.5 text-[11px] font-medium text-user">Your answer</span>
          <span className="min-w-0 whitespace-pre-wrap break-words font-medium text-ink">{qa.combinedAnswer || "(empty)"}</span>
        </div>
      )}
    </div>
  );
}

function PermissionView({ permission }: { permission: PermissionEntry }) {
  return (
    <div className="my-1 text-[13px]">
      <p className="text-wait">Asked you for permission.</p>
      {permission.answer !== null && (
        <p className="whitespace-pre-wrap">
          <span className="text-muted">Your answer: </span>
          <span className="font-medium">{permission.answer || "(empty)"}</span>
        </p>
      )}
    </div>
  );
}

const ReplyMarkdown = memo(Md);

function StreamingReply({ text, open, workspace }: { text: string; open?: boolean; workspace?: string }) {
  const [shown, setShown] = useState(text);
  const pending = open && shown !== text;
  const showLatest = useEffectEvent(() => setShown(text));

  // New chunks must not restart the timer. Use the final text immediately.
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(showLatest, 75);
    return () => window.clearTimeout(timer);
  }, [pending, shown]);

  return <ReplyMarkdown text={open ? shown : text} workspace={workspace} hideImages={!!open} />;
}

function EntryView({ entry, lastLog, workspace }: { entry: Entry; lastLog: boolean; workspace?: string }) {
  switch (entry.type) {
    case "stream":
      if (entry.kind === "Reasoning") return <Reasoning text={entry.text} open={entry.open} />;
      if (entry.kind === "Tool output")
        return (
          <pre className="my-1 max-h-48 overflow-auto rounded-md bg-sunk px-3 py-2 font-mono text-[12px] leading-relaxed text-muted">{entry.text.trimEnd()}</pre>
        );
      return (
        <div id={entry.kind === "Agent" ? `agent-${entry.key}` : undefined} className="my-2 scroll-mt-4">
          <StreamingReply text={entry.text} open={entry.open} workspace={workspace} />
        </div>
      );
    case "activity":
      return (
        <div className="my-0.5 flex items-start gap-2 text-[13px] text-muted">
          <Wrench size={13} className="mt-[3px] shrink-0 text-faint" aria-hidden />
          <span className="min-w-0 whitespace-pre-wrap break-words font-mono text-[12px]">{entry.text}</span>
        </div>
      );
    case "log":
      return <LogCard entry={entry} initiallyOpen={lastLog} workspace={workspace} />;
    case "error":
      return (
        <p className="my-2 flex items-start gap-2 rounded-md bg-block-soft px-3 py-2 text-block">
          <AlertTriangle size={15} className="mt-[3px] shrink-0" />
          <span className="whitespace-pre-wrap">{entry.text}</span>
        </p>
      );
    case "note":
      if (entry.text.startsWith("[mash -> ")) return null;
      return <p className="my-1 whitespace-pre-wrap text-[13px] text-muted">{entry.text}</p>;
    case "request":
      return (
        <p className="my-1 text-[13px] text-wait">
          {entry.kind === "permission" ? "Asked you for permission." : entry.kind === "questions" ? "Asked you a question." : entry.kind === "choose" ? entry.prompt : "Asked you for input."}
        </p>
      );
    case "debug":
      return <Debug text={entry.text} />;
    case "steer":
      return <SteerMessage entry={entry} workspace={workspace} />;
    case "message":
      return <UserMessage text={entry.text} workspace={workspace} />;
    case "instructions":
      return <UserInstructions id={`user-${entry.key}`} role={entry.role} text={entry.text} workspace={workspace} />;
    case "answered":
      return (
        <p className="my-1 whitespace-pre-wrap text-[13px]">
          <span className="text-muted">Your answer: </span>
          <span className="font-medium">{entry.text || "(empty)"}</span>
        </p>
      );
    default:
      return null;
  }
}

function ActionRow({ action, workspace }: { action: ActionPart; workspace?: string }) {
  const [open, setOpen] = useState(false);
  const [expandedCmd, setExpandedCmd] = useState(false);
  const { preview, expandable } = formatCompactActionLine(action.entry.text);
  return (
    <div className="my-0.5">
      <div className="flex items-start gap-2 text-[13px] text-muted">
        <Wrench size={13} className="mt-[3px] shrink-0 text-faint" aria-hidden />
        {expandable ? (
          <button
            type="button"
            className={`min-w-0 flex-1 text-left font-mono text-[12px] hover:text-ink ${
              expandedCmd ? "whitespace-pre-wrap break-words" : "truncate"
            }`}
            onClick={() => setExpandedCmd(!expandedCmd)}
            aria-expanded={expandedCmd}
            title={expandedCmd ? "Collapse command" : action.entry.text}
          >
            {expandedCmd ? action.entry.text : preview}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={action.entry.text}>
            {preview}
          </span>
        )}
        {action.hasToolOutput && (
          <button
            type="button"
            className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-faint hover:bg-sunk hover:text-muted"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
          >
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            Output
          </button>
        )}
      </div>
      {open && action.outputs.length > 0 && (
        <div className="ml-5 mt-1 border-l-2 border-line pl-3">
          {action.outputs.map((out) => (
            <EntryView key={out.key} entry={out} lastLog={false} workspace={workspace} />
          ))}
        </div>
      )}
    </div>
  );
}

function detailItemKey(item: DetailItem): number {
  if (item.kind === "action") return item.entry.key;
  if (item.kind === "permission") return item.permission.key;
  if (item.kind === "details") return item.entries.length ? detailItemKey(item.entries[0]) : 0;
  return item.entry.key;
}

function detailHasActions(entries: DetailItem[]): boolean {
  return entries.some((item) => {
    if (item.kind === "action") return true;
    if (item.kind === "details") return detailHasActions(item.entries);
    return item.kind === "entry" && item.entry.type === "activity";
  });
}

function detailAllNotes(entries: DetailItem[]): boolean {
  return entries.every((item) => {
    if (item.kind === "details") return detailAllNotes(item.entries);
    return item.kind === "entry" && item.entry.type === "note";
  });
}

// Nested disclosure for collapsed actions, tool outputs, permissions, debug, or setup details.
// Focused mode renders the exact Compact sub-rows (including nested `Details` and standalone
// `Tool output` disclosures) inside this tree.
function DetailsDisclosure({
  entries,
  current,
  outputMode,
  labelOverride,
  initialOpen = false,
  workspace,
}: {
  entries: DetailItem[];
  current: boolean;
  outputMode: TaskOutputMode;
  labelOverride?: string;
  initialOpen?: boolean;
  workspace?: string;
}) {
  const [open, setOpen] = useState(initialOpen);
  const openedLeafFirstKey = useRef<number | null>(null);
  if (!entries.length) return null;
  const { label, livePreview } = detailsSummaryLabel(entries, current);
  const shownLabel = labelOverride ?? label;
  const hasActions = detailHasActions(entries);
  const allDebug = !labelOverride && shownLabel === "Debug";

  const toggle = () => {
    const nextOpen = !open;
    openedLeafFirstKey.current = nextOpenedLeafDetailKey(entries, nextOpen);
    setOpen(nextOpen);
  };

  return (
    <div className="my-1">
      <button
        type="button"
        className="flex max-w-full items-center gap-1 text-[12px] text-faint hover:text-muted"
        onClick={toggle}
        aria-expanded={open}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {!labelOverride && hasActions && <Wrench size={12} aria-hidden />}
        {allDebug && <Bug size={12} aria-hidden />}
        <span className="shrink-0">{shownLabel}</span>
        {!open && livePreview && <span className="truncate font-mono">· {livePreview}</span>}
      </button>
      {open && (
        <div className="mt-1 border-l-2 border-line pl-3">
          {entries.map((item) => {
            const k = detailItemKey(item);
            if (item.kind === "action") {
              return <ActionRow key={`${outputMode}-${k}`} action={item} workspace={workspace} />;
            }
            if (item.kind === "permission") {
              return <PermissionView key={k} permission={item.permission} />;
            }
            if (item.kind === "details") {
              return (
                <DetailsDisclosure
                  key={`${outputMode}-${k}`}
                  entries={item.entries}
                  current={false}
                  outputMode={outputMode}
                  initialOpen={openedLeafFirstKey.current !== null && openedLeafFirstKey.current === k}
                  workspace={workspace}
                />
              );
            }
            return <EntryView key={k} entry={item.entry} lastLog={false} workspace={workspace} />;
          })}
        </div>
      )}
    </div>
  );
}

// Shared section renderer used by task turns, follow-ups, mode changes, setup/unturned sections,
// and chat turns (excluding user messages).
const SectionEntries = memo(function SectionEntries({
  entries,
  outputMode,
  isSetupSection = false,
  running = false,
  sectionEnded = false,
  activeRequestId,
  canonicalRequestIds,
  lastLogKey,
  turnNumber,
  chatTurnNumber,
  anchor,
  canonicalByQaKey,
  workspace,
}: {
  entries: Entry[];
  outputMode: TaskOutputMode;
  isSetupSection?: boolean;
  running?: boolean;
  sectionEnded?: boolean;
  activeRequestId?: number | null;
  canonicalRequestIds?: ReadonlySet<number>;
  lastLogKey?: number;
  turnNumber?: number | null;
  chatTurnNumber?: number | null;
  anchor?: string | null;
  canonicalByQaKey?: Map<number, QaEntry>;
  workspace?: string;
}) {
  const parts = useMemo(
    () =>
      sectionParts(entries, {
        mode: outputMode,
        isSetupSection,
        turnNumber,
        chatTurnNumber,
        anchor,
        canonicalRequestIds,
        sectionEnded,
        activeRequestId,
        running,
      }),
    [entries, outputMode, isSetupSection, turnNumber, chatTurnNumber, anchor, canonicalRequestIds, sectionEnded, activeRequestId, running],
  );

  return (
    <>
      {parts.map((part, idx) => {
        if (part.kind === "qa") {
          const qa = canonicalByQaKey?.get(part.qa.key) ?? part.qa;
          return <QaCard key={`qa-${qa.key}`} id={`qa-journal-${qa.key}`} qa={qa} />;
        }
        if (part.kind === "action") {
          return <ActionRow key={`${outputMode}-${part.entry.key}`} action={part} workspace={workspace} />;
        }
        if (part.kind === "details") {
          const firstKey = detailItemKey(part.entries[0]);
          const isSetupGroup = isSetupSection && detailAllNotes(part.entries);
          return (
            <DetailsDisclosure
              key={`${outputMode}-${firstKey}`}
              entries={part.entries}
              current={running && idx === parts.length - 1}
              outputMode={outputMode}
              labelOverride={isSetupGroup ? "Session details" : undefined}
              workspace={workspace}
            />
          );
        }
        return <EntryView key={part.entry.key} entry={part.entry} lastLog={part.entry.key === lastLogKey} workspace={workspace} />;
      })}
      {running && parts.length === 0 && <p className="my-1 text-[13px] text-faint">Working...</p>}
    </>
  );
});

function SteerMessage({ entry, workspace }: { entry: Extract<Entry, { type: "steer" }>; workspace?: string }) {
  const id = useContext(DraftContext);
  const active = useContext(ActiveTaskTurn);
  const status = entry.task_role && entry.status === "queued" && active !== entry.number ? "unknown" : entry.status;
  const { body, paths } = splitAttachments(entry.text);
  return (
    <div id={`user-${entry.key}`} className="my-2 flex scroll-mt-4 justify-end">
      <div className="flex max-w-[80%] flex-col gap-1.5 rounded-2xl rounded-br-md border border-user/25 bg-user-soft px-4 py-2.5 text-[14px]">
        <div className="flex flex-wrap items-center gap-1.5 text-[12px] font-medium text-user">
          <CornerDownRight size={12} aria-hidden />
          <span role="status" className={status === "applied" ? "" : "rounded bg-wait-soft px-1.5 text-wait"}>
            {STEER_LABELS[status]}
          </span>
          {entry.reason && <span>{entry.reason}</span>}
          {id && workspace && status === "not_sent" && (
            <button className="underline" onClick={() => {
              if (!sendingSteer(id)) restoreSteer(id, workspace, entry.text);
            }}>Restore</button>
          )}
        </div>
        {body && <p className="whitespace-pre-wrap break-words">{body}</p>}
        <SentAttachments paths={paths} workspace={workspace} className="justify-end" />
      </div>
    </div>
  );
}

function UserMessage({ text, workspace }: { text: string; workspace?: string }) {
  const { body, paths } = splitAttachments(text);
  return (
    <div className="flex justify-end">
      <div className="flex max-w-[80%] flex-col gap-2 rounded-2xl rounded-br-md bg-sunk px-4 py-2.5 text-[14px]">
        {body && <p className="whitespace-pre-wrap break-words">{body}</p>}
        <SentAttachments paths={paths} workspace={workspace} className="justify-end" />
      </div>
    </div>
  );
}

// Instructions for the next turn of a role, or a note for both roles, with
// the attached files below them.
function UserInstructions({ id, role, text, workspace }: { id: string; role: "implementer" | "reviewer" | "both"; text: string; workspace?: string }) {
  const { body, paths } = splitAttachments(text);
  return (
    <div id={id} className="my-2 scroll-mt-4 rounded-lg border-l-[3px] border-l-user bg-user-soft px-4 py-2.5">
      <p className="mb-1 text-[12px] font-bold text-user">
        {role === "both" ? "Your note for both roles" : `Your instructions for the ${role}`}
      </p>
      {body && <p className="max-w-[76ch] whitespace-pre-wrap break-words text-[14px] text-ink">{body}</p>}
      <SentAttachments paths={paths} workspace={workspace} className={body ? "mt-2" : ""} />
    </div>
  );
}

// Instructions in a centered divider, with the attached files below them.
function DividerText({ label, text, workspace }: { label: string; text: string; workspace?: string }) {
  const { body, paths } = splitAttachments(text);
  return (
    <>
      {body && <p className="whitespace-pre-wrap text-center text-[13px] text-muted">{label}: {body}</p>}
      {!body && paths.length > 0 && <p className="text-center text-[13px] text-muted">{label}: attached files</p>}
      <SentAttachments paths={paths} workspace={workspace} className="justify-center" />
    </>
  );
}

export function CopyReply({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="flex items-center gap-1 text-[12px] text-faint hover:text-muted"
      onClick={() =>
        navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => setCopied(false))
      }
    >
      {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
    </button>
  );
}

// One chat turn: the user message on the right, then the reply of the agent.
function ChatTurnView({
  group,
  running,
  outcome,
  outputMode,
  sectionEnded,
  activeRequestId,
  canonicalRequestIds,
  canonicalByQaKey,
  workspace,
}: {
  group: Group;
  running: boolean;
  outcome: ChatTurn["outcome"] | "unknown";
  outputMode: TaskOutputMode;
  sectionEnded?: boolean;
  activeRequestId?: number | null;
  canonicalRequestIds?: ReadonlySet<number>;
  canonicalByQaKey?: Map<number, QaEntry>;
  workspace?: string;
}) {
  const { message, reply } = chatParts(group.entries, group.chat);
  const nonMessageEntries = useMemo(() => group.entries.filter((e) => e.type !== "message").map((e) =>
    e.type === "steer" && e.status === "queued" && !running ? { ...e, status: "unknown" as const } : e
  ), [group.entries, running]);
  const chatNumber = group.turn?.number ?? null;
  const anchor = group.chatAnchor && chatNumber != null ? `chat-turn-${chatNumber}` : null;
  return (
    <section
      id={anchor ?? undefined}
      data-timeline-group={group.turn ? `chat-${group.turn.key}` : undefined}
      className="flex scroll-mt-4 flex-col gap-1"
    >
      {message && <UserMessage text={message} workspace={workspace} />}
      <div id={anchor ? `chat-response-${chatNumber}` : undefined} className="role-implementer scroll-mt-4">
        <SectionEntries
          entries={nonMessageEntries}
          outputMode={outputMode}
          running={running}
          sectionEnded={sectionEnded}
          activeRequestId={activeRequestId}
          canonicalRequestIds={canonicalRequestIds}
          chatTurnNumber={chatNumber}
          anchor={anchor}
          canonicalByQaKey={canonicalByQaKey}
          workspace={workspace}
        />
        {!running && (
          <div className="mt-1 flex items-center gap-3">
            {outcome === "interrupted" || outcome === "unknown" ? (
              <span className="text-[12px] font-medium text-wait">Stopped</span>
            ) : outcome === "failed" ? (
              <span className="text-[12px] font-medium text-block">Failed</span>
            ) : null}
            {reply && <CopyReply text={reply} />}
          </div>
        )}
      </div>
    </section>
  );
}

function ReviewerAdded({ conversion, workspace }: { conversion: Conversion; workspace?: string }) {
  return (
    <div id="review-instructions" className="flex scroll-mt-4 flex-col gap-1">
      <div className="flex items-center gap-3 text-[12px] font-medium text-muted">
        <span className="h-px flex-1 bg-line" aria-hidden />
        <span className="flex items-center gap-1.5">
          <UserPlus size={13} aria-hidden /> Reviewer added
        </span>
        <span className="h-px flex-1 bg-line" aria-hidden />
      </div>
      {conversion.text && <DividerText label="Review instructions" text={conversion.text} workspace={workspace} />}
    </div>
  );
}

function ModeChangeDivider({
  entry,
  entries,
  outputMode,
  running,
  sectionEnded,
  activeRequestId,
  canonicalRequestIds,
  lastLogKey,
  canonicalByQaKey,
  workspace,
}: {
  entry: ModeChangeEntry;
  entries: Entry[];
  outputMode: TaskOutputMode;
  running?: boolean;
  sectionEnded?: boolean;
  activeRequestId?: number | null;
  canonicalRequestIds?: ReadonlySet<number>;
  lastLogKey?: number;
  canonicalByQaKey?: Map<number, QaEntry>;
  workspace?: string;
}) {
  const paused = entry.kind === "task_to_chat";
  const reviewMeta = !paused && entry.reviews != null ? `+${entry.reviews} ${entry.reviews === 1 ? "review" : "reviews"}` : null;
  return (
    <div id={`mode-instructions-${entry.number}`} data-timeline-group={`mode-${entry.key}`} className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3 text-[12px] font-medium text-muted">
        <span className="h-px flex-1 bg-line" aria-hidden />
        <span className="flex items-center gap-1.5">
          {paused ? <MessageSquare size={13} aria-hidden /> : <UserPlus size={13} aria-hidden />}
          <span>{paused ? "Reviewer paused — chatting with Implementer" : "Reviewer reinstated"}</span>
          {reviewMeta && <span className="rounded-full bg-sunk px-2 py-0.5 font-mono text-[11px]">{reviewMeta}</span>}
        </span>
        <span className="h-px flex-1 bg-line" aria-hidden />
      </div>
      {!paused && entry.text && <DividerText label="Follow-up instructions" text={entry.text} workspace={workspace} />}
      {entries.length > 0 && (
        <div className="mt-1 pl-[19px]">
          <SectionEntries
            entries={entries}
            outputMode={outputMode}
            running={running}
            sectionEnded={sectionEnded}
            activeRequestId={activeRequestId}
            canonicalRequestIds={canonicalRequestIds}
            lastLogKey={lastLogKey}
            turnNumber={entry.after_turn_number}
            chatTurnNumber={entry.after_chat_turn || null}
            canonicalByQaKey={canonicalByQaKey}
            workspace={workspace}
          />
        </div>
      )}
    </div>
  );
}

function TurnHeader({ turn }: { turn: TurnEntry }) {
  const numbers = useContext(TurnNumbers);
  return (
    <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <span className="font-mono text-[12px] text-faint">Turn {numbers.task(turn.number)}</span>
      <RoleMark role={turn.role as Role} className="text-[15px]" />
      {turn.restored ? (
        <span className="text-[13px] text-faint">No agent activity is saved for this turn.</span>
      ) : (
        <>
          <span className="text-[13px] text-muted">{turn.provider}</span>
          <span className="text-[13px] text-faint">{turn.model || "provider default"}</span>
        </>
      )}
    </div>
  );
}

function FollowUpText({ text, workspace }: { text: string; workspace?: string }) {
  const { body, paths } = splitAttachments(text);
  return (
    <>
      {body && <p className="max-w-[76ch] whitespace-pre-wrap break-words text-[15px] leading-relaxed text-ink">{body}</p>}
      <SentAttachments paths={paths} workspace={workspace} className={body ? "mt-2" : ""} />
    </>
  );
}

// Follow-up instructions that the user sent to continue a completed task.
// Styled as its own distinct section so that user input stands out from agent turns.
function FollowUpSection({
  reopen,
  entries,
  outputMode,
  running,
  sectionEnded,
  activeRequestId,
  canonicalRequestIds,
  lastLogKey,
  canonicalByQaKey,
  workspace,
}: {
  reopen: ReopenEntry;
  entries: Entry[];
  outputMode: TaskOutputMode;
  running?: boolean;
  sectionEnded?: boolean;
  activeRequestId?: number | null;
  canonicalRequestIds?: ReadonlySet<number>;
  lastLogKey?: number;
  canonicalByQaKey?: Map<number, QaEntry>;
  workspace?: string;
}) {
  const meta =
    reopen.reviews != null && reopen.max_reviews != null
      ? `+${reopen.reviews} ${reopen.reviews === 1 ? "review" : "reviews"} · limit ${reopen.max_reviews}`
      : null;
  const anchor = `followup-${reopen.number}`;
  return (
    <section id={anchor} data-timeline-group={`reopen-${reopen.key}`} className="scroll-mt-4">
      <div className="rounded-xl border border-user/30 border-l-[4px] border-l-user bg-user-soft px-5 py-3.5">
        <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-[13px] font-bold text-user">
            <MessageSquare size={14} aria-hidden />
            Follow-up
          </span>
          <span className="text-[12px] text-muted">Sent to both roles</span>
          {meta && <span className="ml-auto font-mono text-[11px] text-muted">{meta}</span>}
        </div>
        <FollowUpText text={reopen.text} workspace={workspace} />
      </div>
      {entries.length > 0 && (
        <div className="mt-2 pl-[19px]">
          <SectionEntries
            entries={entries}
            outputMode={outputMode}
            running={running}
            sectionEnded={sectionEnded}
            activeRequestId={activeRequestId}
            canonicalRequestIds={canonicalRequestIds}
            lastLogKey={lastLogKey}
            turnNumber={reopen.turn_number}
            anchor={anchor}
            canonicalByQaKey={canonicalByQaKey}
            workspace={workspace}
          />
        </div>
      )}
    </section>
  );
}

function RestoredQaCard({ items, initiallyOpen }: { items: ReferenceQaItem[]; initiallyOpen: boolean }) {
  if (!items.length) return null;
  const allTerminal = items.every((item) => item.source === "terminal");
  const title = allTerminal ? "Recorded Q&A (from terminal)" : "Additional saved Q&A";
  const missingTurnPosition = items.some((item) => item.turnNumber === null && item.chatTurnNumber === null);
  const note = missingTurnPosition
    ? allTerminal
      ? "Recorded in terminal. Exact turn position is not saved."
      : "Exact turn position is not saved."
    : null;
  return (
    <details open={initiallyOpen} data-timeline-group="restored-qa" className="group rounded-lg border border-line bg-panel">
      <summary className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left">
        <ChevronRight size={15} className="text-faint group-open:rotate-90" />
        <MessageCircleQuestion size={15} className="text-user" aria-hidden />
        <span className="text-[13px] font-bold text-ink">{title}</span>
        <span className="rounded-full bg-sunk px-2 py-0.5 font-mono text-[11px] text-muted">{items.length}</span>
      </summary>
      <div className="border-t border-line px-4 py-3">
        {note && <p className="mb-2 text-[12px] text-muted">{note}</p>}
        {items.map((item) => <QaCard key={item.id} id={`qa-${item.id}`} qa={item} />)}
      </div>
    </details>
  );
}

export function Timeline({
  entries,
  logs,
  askUserHistory = [],
  groups: precomputedGroups,
  qaHistory: precomputedQaHistory,
  restoredQa,
  chat = [],
  conversions = [],
  reopenings = [],
  modeTransitions = [],
  chatOutcomes = {},
  summary,
  busy = false,
  activeRequestId,
  outputMode = "focused",
  logNavigation,
  logWarnings,
}: {
  entries: Entry[];
  logs: AcceptedLog[];
  askUserHistory?: AskUserRecord[];
  groups?: Group[];
  qaHistory?: ReferenceQaHistory;
  restoredQa?: ReferenceQaItem[];
  chat?: ChatTurn[];
  conversions?: Conversion[];
  reopenings?: Reopening[];
  modeTransitions?: ModeTransition[];
  chatOutcomes?: ChatOutcomes;
  summary?: Summary;
  busy?: boolean;
  activeRequestId?: number | null;
  outputMode?: TaskOutputMode;
  logNavigation?: LogNavigation;
  logWarnings?: FindingsWarning[];
}) {
  const groups = useMemo(
    () => precomputedGroups ?? timelineGroups(entries, logs, chat, reopenings, modeTransitions, [], summary?.accepted_turns),
    [precomputedGroups, entries, logs, chat, reopenings, modeTransitions, summary?.accepted_turns],
  );
  const canonicalRequestIds = useMemo(() => {
    const ids = new Set<number>();
    for (const rec of askUserHistory) {
      if (typeof rec.request_id === "number") ids.add(rec.request_id);
    }
    return ids;
  }, [askUserHistory]);
  const computedQaHistory = useMemo(() => {
    if (precomputedQaHistory) return precomputedQaHistory;
    if (restoredQa) return null;
    if (!askUserHistory.length) return null;
    return buildReferenceQaHistory(groups, askUserHistory, chat, modeTransitions, { activeRequestId, running: busy });
  }, [precomputedQaHistory, restoredQa, groups, askUserHistory, chat, modeTransitions, activeRequestId, busy]);
  const restoredItems = restoredQa ?? computedQaHistory?.restoredOnly ?? [];
  const canonicalByQaKey = computedQaHistory?.canonicalByQaKey;

  const initialConversion = conversions[0];
  const chatState = (group: Group) => chatTurnState(group.turn!.number, group.chat, chatOutcomes, summary, busy);
  const lastLogKey = groups
    .flatMap((g) => g.entries)
    .reverse()
    .find((e) => e.type === "log")?.key;
  const lastTaskTurnKey = [...groups].reverse().find((g) => g.turn && !g.turn.chat)?.turn?.key;
  const workspace = summary?.workspace;
  const chatOutputMode: TaskOutputMode = summary && supportsOutputViewToggle(summary) ? outputMode : "focused";

  const logContext = useMemo(() => ({ navigation: logNavigation, warnings: logWarnings }), [logNavigation, logWarnings]);
  const timeline = (
    <div className="flex flex-col gap-6">
      {summary?.task && !summary.chat_origin && (
        <section id="task-request" data-timeline-group="task-request" className="scroll-mt-4">
          <UserMessage text={summary.task} workspace={workspace} />
        </section>
      )}
      {restoredItems.length > 0 && <RestoredQaCard items={restoredItems} initiallyOpen={entries.length === 0} />}
      {groups.map((group, i) => {
        const isLast = i === groups.length - 1;
        const sectionEnded = !isLast;
        const sectionActiveRequestId = activeRequestId;
        return group.turn?.chat ? (
          <div key={group.turn.key} className="flex flex-col gap-6">
            <ChatTurnView
              group={group}
              {...chatState(group)}
              outputMode={chatOutputMode}
              sectionEnded={sectionEnded}
              activeRequestId={sectionActiveRequestId}
              canonicalRequestIds={canonicalRequestIds}
              canonicalByQaKey={canonicalByQaKey}
              workspace={workspace}
            />
            {initialConversion && group.chatAnchor && group.turn.number === initialConversion.chat_turns && <ReviewerAdded conversion={initialConversion} workspace={workspace} />}
          </div>
        ) : group.modeChange ? (
          <ModeChangeDivider
            key={group.modeChange.key}
            entry={group.modeChange}
            entries={group.entries}
            outputMode={outputMode}
            running={busy && isLast}
            sectionEnded={sectionEnded}
            activeRequestId={sectionActiveRequestId}
            canonicalRequestIds={canonicalRequestIds}
            lastLogKey={lastLogKey}
            canonicalByQaKey={canonicalByQaKey}
            workspace={workspace}
          />
        ) : group.reopen ? (
          <FollowUpSection
            key={group.reopen.key}
            reopen={group.reopen}
            entries={group.entries}
            outputMode={outputMode}
            running={busy && isLast}
            sectionEnded={sectionEnded}
            activeRequestId={sectionActiveRequestId}
            canonicalRequestIds={canonicalRequestIds}
            lastLogKey={lastLogKey}
            canonicalByQaKey={canonicalByQaKey}
            workspace={workspace}
          />
        ) : group.turn ? (
          <section
            key={group.turn.key}
            id={group.anchor ? `turn-${group.turn.number}` : undefined}
            data-timeline-group={`turn-${group.turn.key}`}
            className={`role-${group.turn.role} scroll-mt-4 border-l-[3px] border-(--role) pl-4`}
          >
            <TurnHeader turn={group.turn} />
            <SectionEntries
              entries={group.entries}
              outputMode={outputMode}
              running={busy && !summary?.chat && group.turn.key === lastTaskTurnKey}
              sectionEnded={sectionEnded}
              activeRequestId={sectionActiveRequestId}
              canonicalRequestIds={canonicalRequestIds}
              lastLogKey={lastLogKey}
              turnNumber={group.turn.number}
              anchor={group.anchor ? `turn-${group.turn.number}` : null}
              canonicalByQaKey={canonicalByQaKey}
              workspace={workspace}
            />
          </section>
        ) : (
          <section key={`pre-${i}`} data-timeline-group={`pre-${i}`} className="pl-[19px]">
            <SectionEntries
              entries={group.entries}
              outputMode={outputMode}
              isSetupSection={i === 0}
              running={busy && isLast}
              sectionEnded={sectionEnded}
              activeRequestId={sectionActiveRequestId}
              canonicalRequestIds={canonicalRequestIds}
              lastLogKey={lastLogKey}
              canonicalByQaKey={canonicalByQaKey}
              workspace={workspace}
            />
          </section>
        );
      })}
    </div>
  );
  return <LogContext.Provider value={logContext}>
    <DraftContext.Provider value={summary ? (summary.chat ? summary.id : taskDraftKey(summary.id)) : null}>
      <ActiveTaskTurn.Provider value={busy && summary && !summary.chat ? summary.turn_number : null}>
        {timeline}
      </ActiveTaskTurn.Provider>
    </DraftContext.Provider>
  </LogContext.Provider>;
}

import { useState } from "react";
import { AlertTriangle, Bug, Check, ChevronDown, ChevronRight, Copy, FileText, MessageSquare, UserPlus, Wrench } from "lucide-react";
import { chatParts, chatTurnState, timelineGroups, type ChatOutcomes, type Entry, type Group, type LogEntry, type ReopenEntry, type TurnEntry } from "../lib/merge";
import type { AcceptedLog, ChatTurn, Conversion, Reopening, Role, Summary } from "../lib/types";
import { Md, RoleMark } from "./ui";

function blockersOf(text: string): boolean | null {
  const first = text.split("\n", 1)[0].trim();
  return first === "Blockers: Yes" ? true : first === "Blockers: No" ? false : null;
}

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
  const review = entry.role === "reviewer";
  const blockers = review ? blockersOf(entry.text) : null;
  const body = review && blockers !== null ? entry.text.split("\n").slice(1).join("\n").trim() : entry.text;
  return (
    <div className={`role-${entry.role} my-3 rounded-lg border border-line bg-panel`}>
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={15} className="text-faint" /> : <ChevronRight size={15} className="text-faint" />}
        <FileText size={15} className="text-(--role)" />
        <span className="font-bold">{review ? "Review log accepted" : "Implementation log accepted"}</span>
        <BlockerBadge value={blockers} />
        <span className="ml-auto truncate font-mono text-[11px] text-faint" title={entry.path}>
          {entry.path.split("/").pop()}
        </span>
      </button>
      {open && (
        <div className="border-t border-line px-4 py-3">
          <Md text={body || "The log is empty."} workspace={workspace} />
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

function EntryView({ entry, lastLog, workspace }: { entry: Entry; lastLog: boolean; workspace?: string }) {
  switch (entry.type) {
    case "stream":
      if (entry.kind === "Reasoning") return <Reasoning text={entry.text} open={entry.open} />;
      if (entry.kind === "Tool output")
        return (
          <pre className="my-1 max-h-48 overflow-auto rounded-md bg-sunk px-3 py-2 font-mono text-[12px] leading-relaxed text-muted">{entry.text.trimEnd()}</pre>
        );
      return (
        <div className="my-2">
          {entry.open ? <p className="max-w-[76ch] whitespace-pre-wrap">{entry.text}</p> : <Md text={entry.text} workspace={workspace} />}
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
    case "message":
      return <UserMessage text={entry.text} />;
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

function UserMessage({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <p className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-sunk px-4 py-2.5 text-[14px]">{text}</p>
    </div>
  );
}

// The tool calls, tool output, reasoning, and mash notes between two parts of
// a chat reply. They are collapsed, as in chat apps. While the turn runs, the
// last group shows the current action.
function Actions({ entries, current, workspace }: { entries: Entry[]; current: boolean; workspace?: string }) {
  const [open, setOpen] = useState(false);
  const actions = entries.filter((e) => e.type === "activity");
  const shown = entries.filter((e) => !(e.type === "note" && e.text.startsWith("[mash -> ")));
  if (!shown.length) return null;
  const label = actions.length === 1 ? "1 action" : actions.length ? `${actions.length} actions` : "Details";
  const last = current ? actions[actions.length - 1] : undefined;
  return (
    <div className="my-1">
      <button className="flex max-w-full items-center gap-1 text-[12px] text-faint hover:text-muted" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Wrench size={12} aria-hidden />
        <span className="shrink-0">{label}</span>
        {last?.type === "activity" && !open && <span className="truncate font-mono">· {last.text}</span>}
      </button>
      {open && (
        <div className="mt-1 border-l-2 border-line pl-3">
          {shown.map((entry) => (
            <EntryView key={entry.key} entry={entry} lastLog={false} workspace={workspace} />
          ))}
        </div>
      )}
    </div>
  );
}

function CopyReply({ text }: { text: string }) {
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
function ChatTurnView({ group, running, outcome, workspace }: { group: Group; running: boolean; outcome: ChatTurn["outcome"] | "unknown"; workspace?: string }) {
  const { message, parts, reply } = chatParts(group.entries, group.chat);
  return (
    <section id={group.chatAnchor && group.turn ? `chat-turn-${group.turn.number}` : undefined} className="flex scroll-mt-4 flex-col gap-1">
      {message && <UserMessage text={message} />}
      <div className="role-implementer">
        {parts.map((part, i) =>
          part.kind === "actions" ? (
            <Actions key={part.entries[0].key} entries={part.entries} current={running && i === parts.length - 1} workspace={workspace} />
          ) : (
            <EntryView key={part.entry.key} entry={part.entry} lastLog={false} workspace={workspace} />
          ),
        )}
        {running && !parts.length && <p className="my-1 text-[13px] text-faint">Working...</p>}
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

function ReviewerAdded({ conversion }: { conversion: Conversion }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-3 text-[12px] font-medium text-muted">
        <span className="h-px flex-1 bg-line" aria-hidden />
        <span className="flex items-center gap-1.5">
          <UserPlus size={13} aria-hidden /> Reviewer added
        </span>
        <span className="h-px flex-1 bg-line" aria-hidden />
      </div>
      {conversion.text && <p className="whitespace-pre-wrap text-center text-[13px] text-muted">Review instructions: {conversion.text}</p>}
    </div>
  );
}

function TurnHeader({ turn }: { turn: TurnEntry }) {
  return (
    <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <span className="font-mono text-[12px] text-faint">Turn {turn.number}</span>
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

// Follow-up instructions that the user sent to continue a completed task.
// Styled as its own distinct section so that user input stands out from agent turns.
function FollowUpSection({ reopen, entries, lastLogKey, workspace }: { reopen: ReopenEntry; entries: Entry[]; lastLogKey?: number; workspace?: string }) {
  const meta =
    reopen.reviews != null && reopen.max_reviews != null
      ? `+${reopen.reviews} ${reopen.reviews === 1 ? "review" : "reviews"} · limit ${reopen.max_reviews}`
      : null;
  return (
    <section id={`followup-${reopen.number}`} className="scroll-mt-4">
      <div className="rounded-xl border border-user/30 border-l-[4px] border-l-user bg-user-soft px-5 py-3.5">
        <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-[13px] font-bold text-user">
            <MessageSquare size={14} aria-hidden />
            Follow-up
          </span>
          <span className="text-[12px] text-muted">Sent to both roles</span>
          {meta && <span className="ml-auto font-mono text-[11px] text-muted">{meta}</span>}
        </div>
        <p className="max-w-[76ch] whitespace-pre-wrap break-words text-[15px] leading-relaxed text-ink">{reopen.text}</p>
      </div>
      {entries.length > 0 && (
        <div className="mt-2 pl-[19px]">
          {entries.map((entry) => (
            <EntryView key={entry.key} entry={entry} lastLog={entry.key === lastLogKey} workspace={workspace} />
          ))}
        </div>
      )}
    </section>
  );
}

export function Timeline({
  entries,
  logs,
  chat = [],
  conversions = [],
  reopenings = [],
  chatOutcomes = {},
  summary,
  busy = false,
}: {
  entries: Entry[];
  logs: AcceptedLog[];
  chat?: ChatTurn[];
  conversions?: Conversion[];
  reopenings?: Reopening[];
  chatOutcomes?: ChatOutcomes;
  summary?: Summary;
  busy?: boolean;
}) {
  const groups = timelineGroups(entries, logs, chat, reopenings);
  // The divider goes after the last chat turn of a chat that got a reviewer.
  const lastChat = groups.map((g) => !!g.turn?.chat).lastIndexOf(true);
  const conversion = summary && !summary.chat ? conversions[conversions.length - 1] : undefined;
  const chatState = (group: Group) => chatTurnState(group.turn!.number, group.chat, chatOutcomes, summary, busy);
  const lastLogKey = groups
    .flatMap((g) => g.entries)
    .reverse()
    .find((e) => e.type === "log")?.key;
  const [setupOpen, setSetupOpen] = useState(false);
  const workspace = summary?.workspace;
  return (
    <div className="flex flex-col gap-6">
      {groups.map((group, i) =>
        group.turn?.chat ? (
          <div key={group.turn.key} className="flex flex-col gap-6">
            <ChatTurnView group={group} {...chatState(group)} workspace={workspace} />
            {i === lastChat && conversion && <ReviewerAdded conversion={conversion} />}
          </div>
        ) : group.reopen ? (
          <FollowUpSection key={group.reopen.key} reopen={group.reopen} entries={group.entries} lastLogKey={lastLogKey} workspace={workspace} />
        ) : group.turn ? (
          <section key={group.turn.key} id={group.anchor ? `turn-${group.turn.number}` : undefined} className={`role-${group.turn.role} scroll-mt-4 border-l-[3px] border-(--role) pl-4`}>
            <TurnHeader turn={group.turn} />
            {group.entries.map((entry) => (
              <EntryView key={entry.key} entry={entry} lastLog={entry.key === lastLogKey} workspace={workspace} />
            ))}
          </section>
        ) : (
          <section key={`pre-${i}`} className="pl-[19px]">
            {i === 0 ? (
              <>
                <button className="flex items-center gap-1 text-[12px] text-faint hover:text-muted" onClick={() => setSetupOpen(!setupOpen)} aria-expanded={setupOpen}>
                  {setupOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  Session details
                </button>
                {setupOpen && group.entries.map((entry) => <EntryView key={entry.key} entry={entry} lastLog={false} workspace={workspace} />)}
                {!setupOpen &&
                  group.entries
                    .filter((e) => e.type === "error" || e.type === "request" || e.type === "answered")
                    .map((entry) => <EntryView key={entry.key} entry={entry} lastLog={false} workspace={workspace} />)}
              </>
            ) : (
              group.entries.map((entry) => <EntryView key={entry.key} entry={entry} lastLog={entry.key === lastLogKey} workspace={workspace} />)
            )}
          </section>
        ),
      )}
    </div>
  );
}

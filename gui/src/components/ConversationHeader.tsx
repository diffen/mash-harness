import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChevronDown, ChevronUp, Trash2 } from "lucide-react";
import { splitAttachments } from "../lib/attachments";
import type { Summary } from "../lib/types";
import { SentAttachments } from "./Attachments";
import { ConversationFind } from "./ConversationFind";
import { RenameButton } from "./RenameDialog";
import { IconButton, Toggle } from "./ui";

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

export function ConversationHeader({
  summary,
  pane,
  findingsVisible,
  busy,
  onDelete,
  models,
  yoloDisabled,
  onYoloChange,
  controls,
  children,
}: {
  summary: Summary;
  pane: RefObject<HTMLDivElement | null>;
  findingsVisible?: boolean;
  busy: boolean;
  onDelete: () => void;
  models: ReactNode;
  yoloDisabled: boolean;
  onYoloChange: (enabled: boolean) => void;
  controls?: ReactNode;
  children: ReactNode;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const kind = summary.panel ? "brainstorm" : summary.chat ? "chat" : "task";
  return (
    <header className="relative border-b border-line bg-panel">
      <ConversationFind key={findingsVisible ? "findings" : "timeline"} title={title} pane={pane} />
      <div className="mx-auto flex max-w-[900px] flex-col gap-3 px-8 pb-3 pt-5">
        <div className="flex items-start gap-3">
          <TaskTitle ref={title} task={summary.task} workspace={summary.workspace} name={summary.name} />
          <RenameButton summary={summary} />
          <IconButton label={`Delete ${kind}`} onClick={onDelete} disabled={busy}>
            <Trash2 size={15} />
          </IconButton>
        </div>
        <div className={`flex flex-wrap items-center gap-2 ${summary.panel ? "max-h-[22vh] overflow-y-auto" : ""}`}>
          {models}
          <span className="mx-1 h-4 w-px bg-line" aria-hidden />
          <Toggle
            checked={summary.yolo}
            label={summary.yolo ? "YOLO · automatic approval" : "YOLO"}
            disabled={busy || yoloDisabled}
            onChange={onYoloChange}
          />
          {controls}
        </div>
        {children}
      </div>
    </header>
  );
}

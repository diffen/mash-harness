import { Fragment, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ClipboardEvent, type Ref } from "react";
import { Paperclip } from "lucide-react";
import { call, desktop, pickFiles } from "../lib/backend";
import { isFilePaste, mergeAttachments, pastedName, removeAttachment } from "../lib/attachments";
import { fileMentionAt, fileMatchesQuery, insertFileMention, mentionOptions, type AgentMention, type FileMention } from "../lib/fileMentions";
import { discardAttachmentCopies, useStore } from "../store";
import { AttachmentChips, DropOverlay, stagePastedFiles, useFileDrop } from "./Attachments";
import { DictateButton } from "./DictateButton";

export interface TaskDescriptionHandle {
  // Focus the text box and put the caret at the end of the text.
  focusEnd(): void;
  // Close the open file list, if any. Returns true when a list was closed.
  dismissMention(): boolean;
}

export type TaskDescriptionVariant = "task" | "compact" | "field";

// The border and background of the box.
const FRAME_CLASS: Record<TaskDescriptionVariant, string> = {
  task: "rounded-lg border border-line bg-panel",
  compact: "rounded-lg border border-line bg-base",
  field: "rounded-md border border-line bg-panel",
};

const TEXT_CLASS: Record<TaskDescriptionVariant, string> = {
  task: "min-h-[170px] resize-y p-3 text-[15px] leading-relaxed",
  compact: "max-h-[40vh] min-h-[44px] resize-y px-3 py-2 text-[14px] leading-relaxed",
  field: "min-h-[64px] resize-y px-3 py-2 text-[14px] leading-relaxed",
};

// The limit of the files in one paste or one browser file choice.
const MAX_PASTED_FILES = 20;

// A text box with @ project file search: the new conversation form, conversation
// instruction and chat boxes at the bottom of the window, and modal instruction
// fields. With `enterSends`, Enter sends and Shift-Enter adds a new line, as in
// chat apps. Enter still selects a file when the file list is open.
//
// With `onAttachmentsChange`, the box also takes files: the attach button
// (the native file dialog, with multiple selection), a drop of files from
// Finder anywhere on the box, or a paste of files. The attached files show as
// chips in the box. `attachments` are absolute paths.
export function TaskDescription({ workspace, value, onChange, onStart, readOnly, ref, label = "Task",
  placeholder = "Describe the task. Type @ to find a project file.", enterSends = false, variant = "task", autoFocus = true,
  attachments, onAttachmentsChange, onAddingChange, agents }: {
  workspace: string;
  value: string;
  onChange: (text: string) => void;
  onStart: () => void;
  readOnly?: boolean;
  ref?: Ref<TaskDescriptionHandle>;
  label?: string;
  placeholder?: string;
  enterSends?: boolean;
  // `compact` is a small box at the bottom of the window (hidden label, list above).
  // `field` is a modal form field (visible label, list above).
  variant?: TaskDescriptionVariant;
  autoFocus?: boolean;
  attachments?: readonly string[];
  agents?: readonly AgentMention[];
  onAttachmentsChange?: (paths: string[]) => void;
  // Called with true while mash writes pasted files into the project, and
  // with false when it is done. The parent must not send in that time.
  onAddingChange?: (adding: boolean) => void;
}) {
  const id = useId();
  const listId = id + "-files";
  const input = useRef<HTMLTextAreaElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const browserFiles = useRef<HTMLInputElement>(null);
  const setToast = useStore((s) => s.setToast);
  const attachable = !!onAttachmentsChange;
  const attached = attachments ?? [];
  // Paste and file dialog results arrive later. Add them to the newest list.
  const latest = useRef({ attachments: attached, onAttachmentsChange });
  latest.current = { attachments: attached, onAttachmentsChange };
  const [adding, setAdding] = useState(0);
  const [dictating, setDictating] = useState(false);
  // Enter and Command-Enter do not send while pasted files or dictation are in progress.
  const start = () => {
    if (adding === 0 && !dictating) onStart();
  };
  const reportAdding = useRef(onAddingChange);
  reportAdding.current = onAddingChange;
  const isAdding = adding > 0 || dictating;
  // Also report false when the box unmounts during a write.
  useEffect(() => {
    if (!isAdding) return;
    reportAdding.current?.(true);
    return () => reportAdding.current?.(false);
  }, [isAdding]);
  const addFiles = (paths: readonly string[]) => {
    const { attachments: current, onAttachmentsChange: change } = latest.current;
    if (!paths.length || !change) return;
    const next = mergeAttachments(current, paths);
    latest.current = { attachments: next, onAttachmentsChange: change };
    change(next);
  };
  const dragging = useFileDrop(frame, attachable && !readOnly, (paths) => {
    addFiles(paths);
    input.current?.focus();
  });
  const insertedCaret = useRef<number | null>(null);
  const dismissed = useRef<{ text: string; caret: number } | null>(null);
  const [mention, setMention] = useState<FileMention | null>(null);
  const [result, setResult] = useState<{ workspace: string; query: string; files: string[] | null; error?: string } | null>(null);
  // The agent list is local. File results arrive later and can contain a matching name.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const query = mention?.query;

  useImperativeHandle(ref, () => ({
    focusEnd() {
      const element = input.current;
      if (!element?.isConnected) return;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    },
    dismissMention() {
      if (!mention) return false;
      const element = input.current;
      dismissed.current = { text: element?.value ?? value, caret: element?.selectionStart ?? 0 };
      setMention(null);
      return true;
    },
  }), [mention, value]);

  // A draft opens with the caret at the end of its text, so that the user can
  // continue to type. Only run on auto-focused boxes so WebKit does not steal focus.
  useLayoutEffect(() => {
    if (!autoFocus) return;
    const element = input.current;
    if (element) element.setSelectionRange(element.value.length, element.value.length);
  }, []);

  useEffect(() => {
    if (query === undefined) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const files = await call<string[]>("projects.search_files", { workspace, query });
        if (current) setResult({ workspace, query, files });
      } catch (e) {
        if (current) setResult({ workspace, query, files: null, error: (e as Error).message });
      }
    }, 150);
    return () => {
      clearTimeout(timer);
      current = false;
    };
  }, [workspace, query]);

  useLayoutEffect(() => {
    if (insertedCaret.current === null) return;
    input.current?.focus();
    input.current?.setSelectionRange(insertedCaret.current, insertedCaret.current);
    insertedCaret.current = null;
  }, [value]);

  // Until the new result arrives, keep the earlier files that also match the new query.
  // This prevents the list from disappearing at each key press.
  const sameWorkspace = !!result && result.workspace === workspace;
  const fresh = sameWorkspace && result.query === query;
  // A read-only text box has no file list, so no key can insert a file.
  const files = readOnly || !sameWorkspace || query === undefined ? undefined
    : fresh ? result.files
    : result.files?.filter((file) => fileMatchesQuery(file, query)) ?? undefined;
  const options = !readOnly && mention
    ? mentionOptions(agents ?? [], mention.query, files ?? [], value[mention.start + 1] === '"')
    : [];
  const active = Math.max(0, options.findIndex(item => item.key === activeKey));
  const option = options[active];
  const optionId = (index: number) => listId + "-" + index;

  const updateMention = (element: HTMLTextAreaElement) => {
    if (readOnly) return setMention(null);
    const { value: text, selectionStart: caret, selectionEnd } = element;
    if (dismissed.current?.text === text && dismissed.current.caret === caret) return;
    dismissed.current = null;
    const next = caret === selectionEnd ? fileMentionAt(text, caret) : null;
    if (next?.start !== mention?.start || next?.query !== query) setActiveKey(null);
    setMention(next);
  };

  // Close the file list when the text box becomes read-only or its text changes
  // externally (for example, when submission clears the box).
  useEffect(() => {
    if (readOnly) setMention(null);
  }, [readOnly]);
  useEffect(() => {
    if (mention && (mention.end > value.length || value[mention.start] !== "@")) setMention(null);
  }, [value, mention]);

  const choose = (item: typeof option) => {
    if (!mention || readOnly) return;
    const quote = !!agents && !item.agent && /^Agent[1-9]\d*$/.test(item.path);
    const inserted = insertFileMention(value, mention, item.path, quote);
    dismissed.current = inserted;
    if (inserted.text === value) input.current?.setSelectionRange(inserted.caret, inserted.caret);
    else insertedCaret.current = inserted.caret;
    setMention(null);
    onChange(inserted.text);
  };

  // Pasted files and files from the browser file input have no path. Mash
  // writes them into the project at once (stagePastedFiles).
  const addData = async (list: readonly File[]) => {
    if (!list.length) return;
    if (list.length > MAX_PASTED_FILES) {
      setToast(`Mash can add at most ${MAX_PASTED_FILES} pasted files at one time.`);
      return;
    }
    setAdding((n) => n + list.length);
    try {
      const named = list.map((file) => ({ file, name: pastedName(file.name, file.type) }));
      addFiles(await stagePastedFiles(workspace, named));
    } catch (e) {
      setToast(`Mash cannot attach the pasted files. ${(e as Error).message}`);
    } finally {
      setAdding((n) => n - list.length);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!attachable || readOnly) return;
    const pasted = Array.from(e.clipboardData.files);
    if (!isFilePaste(pasted.length, e.clipboardData.getData("text/plain"))) return;
    e.preventDefault();
    addData(pasted);
  };

  const chooseFiles = async () => {
    if (readOnly) return;
    if (!desktop) {
      browserFiles.current?.click();
      return;
    }
    try {
      addFiles(await pickFiles());
    } catch (e) {
      setToast(`Mash cannot open the file dialog. ${(e as Error).message}`);
    }
    input.current?.focus();
  };

  const opensAbove = variant !== "task";
  const rows = variant === "compact" ? 2 : variant === "field" ? 3 : undefined;
  const attachHint = "Attach files. You can also drop or paste files here.";

  const textarea = (
    <textarea
      id={id}
      ref={input}
      className={`${TEXT_CLASS[variant]} composer-input min-w-0 flex-1 bg-transparent`}
      rows={rows}
      placeholder={placeholder}
      value={value}
      readOnly={readOnly}
      aria-readonly={readOnly || undefined}
      autoFocus={autoFocus}
      aria-autocomplete="list"
      aria-controls={options.length ? listId : undefined}
      aria-activedescendant={option ? optionId(active) : undefined}
      onChange={(e) => {
        onChange(e.currentTarget.value);
        updateMention(e.currentTarget);
      }}
      onFocus={(e) => updateMention(e.currentTarget)}
      onSelect={(e) => updateMention(e.currentTarget)}
      onBlur={() => setMention(null)}
      onPaste={onPaste}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          start();
        } else if (e.key === "Escape" && mention) {
          e.preventDefault();
          e.stopPropagation();
          dismissed.current = { text: value, caret: e.currentTarget.selectionStart };
          setMention(null);
        } else if (options.length && (e.key === "ArrowDown" || e.key === "ArrowUp") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
          e.preventDefault();
          const step = e.key === "ArrowDown" ? 1 : -1;
          const index = (active + step + options.length) % options.length;
          setActiveKey(options[index].key);
          document.getElementById(optionId(index))?.scrollIntoView({ block: "nearest" });
        } else if (option && e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          choose(option);
        } else if (enterSends && e.key === "Enter" && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          start();
        }
      }}
    />
  );

  const fileList = (files !== undefined || options.length > 0) && (
    <div className={`absolute inset-x-0 z-10 rounded-lg border border-line bg-panel p-1 shadow-lg ${opensAbove ? "bottom-full mb-1" : "top-full mt-1"}`}>
      {options.length ? (
        <ul id={listId} role="listbox" aria-label={agents ? "Agents and project files" : "Project files"} className="max-h-52 overflow-y-auto">
          {options.map((item, index) => (
            <Fragment key={item.key}>
              {agents && (index === 0 || (!item.agent && options[index - 1].agent)) && (
                <li role="presentation" className="px-2 py-1 text-[12px] font-bold text-muted" onMouseDown={(e) => e.preventDefault()}>
                  {item.agent ? "Agents" : "Project files"}
                </li>
              )}
              <li
                id={optionId(index)}
                role="option"
                aria-selected={index === active}
                className={"flex cursor-pointer items-center gap-2 whitespace-pre-wrap break-all rounded-md px-2 py-1 text-[13px] " + (index === active ? "bg-side-active" : "")}
                onMouseEnter={() => setActiveKey(item.key)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(item)}
              >
                {item.agent?.provider && <span aria-hidden className="panel-logo" data-provider={item.agent.provider} />}
                {item.agent ? <><b>@{item.agent.name}</b>{item.agent.label}</> : <code className="text-[12px]">{item.path}</code>}
              </li>
            </Fragment>
          ))}
        </ul>
      ) : (
        <p role="status" className="px-2 py-1 text-[12px] text-muted">
          {files === null ? `Cannot search project files. ${result?.error ?? ""}`.trim()
            : fresh ? "No matching files." : "Searching..."}
        </p>
      )}
    </div>
  );

  const labelElement = (
    <label htmlFor={id} className={variant === "compact" ? "sr-only" : "text-[12px] font-medium text-muted"}>{label}</label>
  );

  const dictateButton = (
    <DictateButton
      inputRef={input}
      value={value}
      onChange={onChange}
      disabled={readOnly}
      variant={variant === "task" ? "labeled" : "icon"}
      onBusyChange={setDictating}
    />
  );

  if (!attachable) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        {labelElement}
        <div className={`relative flex flex-col ${FRAME_CLASS[variant]} has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-impl`}>
          {variant === "task" ? (
            <>
              {textarea}
              <div className="flex items-center justify-end gap-2 px-2 pb-1.5">
                {dictateButton}
              </div>
            </>
          ) : (
            <div className="flex min-w-0 items-stretch">
              {textarea}
              <div className="mb-1.5 mr-1.5 flex shrink-0 items-end self-end">
                {dictateButton}
              </div>
            </div>
          )}
          {fileList}
        </div>
      </div>
    );
  }

  // Keep the focus in the text box when the user clicks the attach button.
  const attachButton = variant === "task" ? (
    <button
      type="button"
      disabled={readOnly}
      title={attachHint}
      className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] font-medium text-muted hover:bg-sunk hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
      onMouseDown={(e) => e.preventDefault()}
      onClick={chooseFiles}
    >
      <Paperclip size={14} aria-hidden /> Attach files
    </button>
  ) : (
    <button
      type="button"
      disabled={readOnly}
      aria-label="Attach files"
      title={attachHint}
      className="mb-1.5 ml-1.5 inline-flex h-7 w-7 shrink-0 items-center justify-center self-end rounded-md text-muted hover:bg-sunk hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
      onMouseDown={(e) => e.preventDefault()}
      onClick={chooseFiles}
    >
      <Paperclip size={15} aria-hidden />
    </button>
  );

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {labelElement}
      <div
        ref={frame}
        className={`relative flex flex-col ${FRAME_CLASS[variant]} has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-impl`}
      >
        {(attached.length > 0 || adding > 0) && (
          <div className={variant === "task" ? "px-3 pt-3" : "px-2.5 pt-2"}>
            <AttachmentChips
              paths={attached}
              adding={adding}
              workspace={workspace}
              disabled={readOnly}
              onRemove={(path) => {
                const next = removeAttachment(latest.current.attachments, path);
                // An unsent pasted copy has no other use.
                discardAttachmentCopies(workspace, [path]);
                latest.current = { ...latest.current, attachments: next };
                latest.current.onAttachmentsChange?.(next);
                input.current?.focus();
              }}
            />
          </div>
        )}
        {variant === "task" ? (
          <>
            {textarea}
            <div className="flex flex-wrap items-center gap-2 px-2 pb-1.5">
              {attachButton}
              <span className="text-[12px] text-faint">or drop or paste files here</span>
              <div className="ml-auto flex items-center gap-1">
                {dictateButton}
              </div>
            </div>
          </>
        ) : (
          <div className="flex min-w-0 items-stretch">
            {attachButton}
            {textarea}
            <div className="mb-1.5 mr-1.5 flex shrink-0 items-end self-end">
              {dictateButton}
            </div>
          </div>
        )}
        {fileList}
        <DropOverlay count={dragging} />
        {!desktop && (
          <input
            ref={browserFiles}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const list = Array.from(e.currentTarget.files ?? []);
              e.currentTarget.value = "";
              addData(list);
              input.current?.focus();
            }}
          />
        )}
      </div>
    </div>
  );
}

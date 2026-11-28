import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { call } from "../lib/backend";
import { fileMentionAt, fileMatchesQuery, insertFileMention, type FileMention } from "../lib/fileMentions";

export interface TaskDescriptionHandle {
  // Focus the text box and put the caret at the end of the text.
  focusEnd(): void;
  // Close the open file list, if any. Returns true when a list was closed.
  dismissMention(): boolean;
}

export type TaskDescriptionVariant = "task" | "compact" | "field";

const INPUT_CLASS: Record<TaskDescriptionVariant, string> = {
  task: "min-h-[170px] resize-y rounded-lg border border-line bg-panel p-3 text-[15px] leading-relaxed",
  compact: "max-h-[40vh] min-h-[44px] resize-y rounded-lg border border-line bg-base px-3 py-2 text-[14px] leading-relaxed",
  field: "min-h-[64px] resize-y rounded-md border border-line bg-panel px-3 py-2 text-[14px] leading-relaxed",
};

// A text box with @ project file search: the new task form, conversation
// instruction and chat boxes at the bottom of the window, and modal instruction
// fields. With `enterSends`, Enter sends and Shift-Enter adds a new line, as in
// chat apps. Enter still selects a file when the file list is open.
export function TaskDescription({ workspace, value, onChange, onStart, readOnly, ref, label = "Task",
  placeholder = "Describe the task. Type @ to find a project file.", enterSends = false, variant = "task", autoFocus = true }: {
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
}) {
  const id = useId();
  const listId = id + "-files";
  const input = useRef<HTMLTextAreaElement>(null);
  const insertedCaret = useRef<number | null>(null);
  const dismissed = useRef<{ text: string; caret: number } | null>(null);
  const [mention, setMention] = useState<FileMention | null>(null);
  const [result, setResult] = useState<{ workspace: string; query: string; files: string[] | null; error?: string } | null>(null);
  // Keep the selected file by path, so a new result with another order does not change it.
  const [activeFile, setActiveFile] = useState<string | null>(null);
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
  const active = Math.max(0, activeFile === null ? 0 : files?.indexOf(activeFile) ?? 0);
  const option = files?.[active];
  const optionId = (index: number) => listId + "-" + index;

  const updateMention = (element: HTMLTextAreaElement) => {
    if (readOnly) return setMention(null);
    const { value: text, selectionStart: caret, selectionEnd } = element;
    if (dismissed.current?.text === text && dismissed.current.caret === caret) return;
    dismissed.current = null;
    const next = caret === selectionEnd ? fileMentionAt(text, caret) : null;
    if (next?.start !== mention?.start || next?.query !== query) setActiveFile(null);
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

  const choose = (file: string) => {
    if (!mention || readOnly) return;
    const inserted = insertFileMention(value, mention, file);
    dismissed.current = inserted;
    if (inserted.text === value) input.current?.setSelectionRange(inserted.caret, inserted.caret);
    else insertedCaret.current = inserted.caret;
    setMention(null);
    onChange(inserted.text);
  };

  const opensAbove = variant !== "task";
  const rows = variant === "compact" ? 2 : variant === "field" ? 3 : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className={variant === "compact" ? "sr-only" : "text-[12px] font-medium text-muted"}>{label}</label>
      <div className="relative flex flex-col">
        <textarea
          id={id}
          ref={input}
          className={INPUT_CLASS[variant]}
          rows={rows}
          placeholder={placeholder}
          value={value}
          readOnly={readOnly}
          aria-readonly={readOnly || undefined}
          autoFocus={autoFocus}
          aria-autocomplete="list"
          aria-controls={files?.length ? listId : undefined}
          aria-activedescendant={option ? optionId(active) : undefined}
          onChange={(e) => {
            onChange(e.currentTarget.value);
            updateMention(e.currentTarget);
          }}
          onFocus={(e) => updateMention(e.currentTarget)}
          onSelect={(e) => updateMention(e.currentTarget)}
          onBlur={() => setMention(null)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              onStart();
            } else if (e.key === "Escape" && mention) {
              e.preventDefault();
              e.stopPropagation();
              dismissed.current = { text: value, caret: e.currentTarget.selectionStart };
              setMention(null);
            } else if (files?.length && (e.key === "ArrowDown" || e.key === "ArrowUp") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              const step = e.key === "ArrowDown" ? 1 : -1;
              const index = (active + step + files.length) % files.length;
              setActiveFile(files[index]);
              document.getElementById(optionId(index))?.scrollIntoView({ block: "nearest" });
            } else if (option && e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              choose(option);
            } else if (enterSends && e.key === "Enter" && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              onStart();
            }
          }}
        />
        {files !== undefined && (
          <div className={`absolute inset-x-0 z-10 rounded-lg border border-line bg-panel p-1 shadow-lg ${opensAbove ? "bottom-full mb-1" : "top-full mt-1"}`}>
            {files?.length ? (
              <ul id={listId} role="listbox" aria-label="Project files" className="max-h-52 overflow-y-auto">
                {files.map((file, index) => (
                  <li
                    id={optionId(index)}
                    key={file}
                    role="option"
                    aria-selected={index === active}
                    className={"cursor-pointer whitespace-pre-wrap break-all rounded-md px-2 py-1 font-mono text-[12px] " + (index === active ? "bg-side-active" : "")}
                    onMouseEnter={() => setActiveFile(file)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(file)}
                  >
                    {file}
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status" className="px-2 py-1 text-[12px] text-muted">
                {files === null ? `Cannot search project files. ${result?.error ?? ""}`.trim()
                  : fresh ? "No matching files." : "Searching..."}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

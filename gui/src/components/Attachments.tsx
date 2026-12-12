import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileBraces,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Paperclip,
  X,
} from "lucide-react";
import type { PhysicalPosition } from "@tauri-apps/api/dpi";
import { call, desktop, openLocalFile } from "../lib/backend";
import { attachmentFolder, attachmentKind, attachmentName, withAttachments, type AttachmentKind, type StagedAttachment } from "../lib/attachments";
import { useStore } from "../store";

// The limit of `attachments.stage` for pasted data (mash/attachments.py).
const MAX_PASTE_BYTES = 25 * 1024 * 1024;

// Copy the files from outside the project into `.mash/attachments/` and get
// their workspace paths (PROTOCOL.md 4.9).
export async function stageAttachments(workspace: string, paths: readonly string[]): Promise<StagedAttachment[]> {
  if (!paths.length) return [];
  const result = await call<{ attachments: StagedAttachment[] }>("attachments.stage", {
    workspace,
    items: paths.map((path) => ({ path })),
  });
  return result.attachments;
}

// The text that mash sends for `text` with the attached files.
export async function composeWithAttachments(workspace: string, text: string, paths: readonly string[]): Promise<string> {
  return withAttachments(text, await stageAttachments(workspace, paths));
}

// For a composer: `compose(text, paths)` gives the text to send, or null when
// mash cannot attach the files (the toast tells why) or a compose is active.
// `staging` is true while mash copies the files.
export function useComposeMessage(workspace: string) {
  const setToast = useStore((s) => s.setToast);
  const [staging, setStaging] = useState(false);
  const active = useRef(false);
  const compose = useCallback(async (text: string, paths: readonly string[]): Promise<string | null> => {
    if (!paths.length) return text;
    if (active.current) return null;
    active.current = true;
    setStaging(true);
    try {
      return await composeWithAttachments(workspace, text, paths);
    } catch (e) {
      setToast(`Mash cannot attach the files. ${(e as Error).message}`);
      return null;
    } finally {
      active.current = false;
      setStaging(false);
    }
  }, [workspace, setToast]);
  return [compose, staging] as const;
}

function readAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Mash cannot read the pasted file."));
    reader.readAsDataURL(file);
  });
}

// Pasted files have no path. Write them into the project now, and return the
// absolute paths of the copies. At send time, these paths are in the project,
// so mash does not copy them again.
export async function stagePastedFiles(workspace: string, files: readonly { file: Blob; name: string }[]): Promise<string[]> {
  for (const { file, name } of files) {
    if (file.size > MAX_PASTE_BYTES) throw new Error(`The pasted file ${name} is too large. The limit is 25 MB. Drop the file or use the attach button.`);
  }
  const items = await Promise.all(files.map(async ({ file, name }) => ({ name, data: await readAsBase64(file) })));
  const result = await call<{ attachments: StagedAttachment[] }>("attachments.stage", { workspace, items });
  return result.attachments.map((a) => a.absolute);
}

// File drops (desktop app only). Tauri gives the paths of the dropped files
// to the window, not to an element. Each composer that accepts files
// registers here. A drop goes to the composer under the pointer, or else to
// the newest visible composer, so that the user can drop a file anywhere in
// the window. A composer behind an open dialog does not get it.

interface DropTarget {
  element: () => HTMLElement | null;
  accept: (paths: string[]) => void;
  setOver: (count: number) => void;
}

const dropTargets: DropTarget[] = [];
let dropListener: Promise<unknown> | null = null;
let activeTarget: DropTarget | null = null;
let dragCount = 0;

function usable(element: HTMLElement | null): element is HTMLElement {
  return !!element && element.isConnected && element.getClientRects().length > 0 && !element.closest("[aria-hidden='true'], [inert]");
}

function targetAt(position: PhysicalPosition): DropTarget | null {
  const { x, y } = position.toLogical(window.devicePixelRatio || 1);
  const live = dropTargets.filter((t) => usable(t.element()));
  const under = document.elementFromPoint(x, y);
  const hit = under ? live.findLast((t) => t.element()?.contains(under)) : undefined;
  return hit ?? live[live.length - 1] ?? null;
}

function setActive(target: DropTarget | null) {
  if (activeTarget && activeTarget !== target) activeTarget.setOver(0);
  activeTarget = target;
  target?.setOver(dragCount);
}

function ensureDropListener() {
  if (dropListener || !desktop) return;
  dropListener = import("@tauri-apps/api/webview")
    .then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (payload.type === "enter") {
          dragCount = payload.paths.length;
          setActive(dragCount ? targetAt(payload.position) : null);
        } else if (payload.type === "over") {
          if (dragCount) setActive(targetAt(payload.position));
        } else if (payload.type === "drop") {
          const target = payload.paths.length ? targetAt(payload.position) : null;
          dragCount = 0;
          setActive(null);
          target?.accept(payload.paths);
        } else {
          dragCount = 0;
          setActive(null);
        }
      }),
    )
    .catch(() => {
      dropListener = null;
    });
}

// Register `ref` as a drop target while `enabled`. Returns the number of
// files that the user drags over this target now (0 when none).
export function useFileDrop(ref: RefObject<HTMLElement | null>, enabled: boolean, onDrop: (paths: string[]) => void): number {
  const [over, setOver] = useState(0);
  const latest = useRef(onDrop);
  latest.current = onDrop;
  useEffect(() => {
    if (!enabled || !desktop) return;
    const target: DropTarget = { element: () => ref.current, accept: (paths) => latest.current(paths), setOver };
    dropTargets.push(target);
    ensureDropListener();
    return () => {
      const index = dropTargets.indexOf(target);
      if (index >= 0) dropTargets.splice(index, 1);
      if (activeTarget === target) activeTarget = null;
      setOver(0);
    };
  }, [enabled, ref]);
  return over;
}

const ICONS: Record<AttachmentKind, typeof FileIcon> = {
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  pdf: FileText,
  archive: FileArchive,
  data: FileSpreadsheet,
  code: FileCode,
  text: FileText,
  file: FileIcon,
};

function iconFor(name: string) {
  const kind = attachmentKind(name);
  if (kind === "data" && /\.(json|jsonl|ndjson)$/iu.test(name)) return FileBraces;
  return ICONS[kind];
}

function isPasted(path: string) {
  return /[\\/]\.mash[\\/]attachments[\\/]/u.test(path);
}

const CHIP = "inline-flex max-w-[280px] items-center gap-1.5 rounded-md border border-line bg-sunk py-0.5 text-[12px] text-ink";

// The attached files of one composer, as removable chips. `adding` is the
// number of pasted files that mash writes now.
export function AttachmentChips({ paths, onRemove, disabled, workspace, adding = 0 }: {
  paths: readonly string[];
  onRemove: (path: string) => void;
  disabled?: boolean;
  workspace?: string;
  adding?: number;
}) {
  const home = useStore((s) => s.home);
  return (
    <ul aria-label="Attached files" className="flex flex-wrap gap-1.5">
      {paths.map((path) => {
        const name = attachmentName(path);
        const inProject = !!workspace && path.startsWith(workspace + "/");
        const Icon = iconFor(name);
        const where = isPasted(path) ? "Copied into the project" : inProject ? `In the project: ${path.slice(workspace.length + 1)}` : attachmentFolder(path, home);
        return (
          <li
            key={path}
            title={`${name}\n${where}`}
            className={`${CHIP} pl-2 pr-0.5`}
          >
            <Icon size={13} className="shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 truncate">{name}</span>
            <button
              type="button"
              aria-label={`Remove ${name}`}
              title={`Remove ${name}`}
              disabled={disabled}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint hover:bg-side-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
              // Keep the focus in the text box when the user clicks a chip button.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onRemove(path)}
            >
              <X size={12} aria-hidden />
            </button>
          </li>
        );
      })}
      {adding > 0 && (
        <li className={`${CHIP} px-2 text-muted`} role="status">
          <span className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" aria-hidden />
          {adding === 1 ? "Adding the pasted file..." : `Adding ${adding} pasted files...`}
        </li>
      )}
    </ul>
  );
}

// The files of a sent message, in the timeline. `paths` are relative to the
// workspace. A click opens the file as a Markdown file link does.
export function SentAttachments({ paths, workspace, className = "" }: { paths: readonly string[]; workspace?: string; className?: string }) {
  const handler = useStore((s) => s.defaults?.file_link_handler ?? "finder");
  const setToast = useStore((s) => s.setToast);
  if (!paths.length) return null;
  const absolute = (path: string) => (workspace ? `${workspace.replace(/\/+$/u, "")}/${path}` : path);
  const open = (path: string) => {
    const full = absolute(path);
    if (!desktop || handler === "copy" || !workspace) {
      navigator.clipboard.writeText(full).then(
        () => setToast(`Copied path: ${path}`),
        () => setToast("Cannot copy to the clipboard."),
      );
      return;
    }
    openLocalFile(full, handler, null, null)
      .then((res) => {
        if (res.fallback) setToast(res.fallback);
      })
      .catch((e) => setToast((e as Error).message));
  };
  return (
    <ul aria-label="Attached files" className={`flex flex-wrap gap-1.5 ${className}`}>
      {paths.map((path) => {
        const name = attachmentName(path);
        const Icon = iconFor(name);
        return (
          <li key={path} className="min-w-0">
            <button
              type="button"
              title={path}
              className={`${CHIP} px-2 hover:bg-side-hover`}
              onClick={() => open(path)}
            >
              <Icon size={13} className="shrink-0 text-muted" aria-hidden />
              <span className="min-w-0 truncate">{name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// The overlay of a composer while the user drags files over it.
export function DropOverlay({ count }: { count: number }) {
  if (!count) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-[inherit] bg-impl-soft/90 text-[13px] font-medium text-impl">
      <Paperclip size={15} aria-hidden />
      {count === 1 ? "Drop to attach the file" : `Drop to attach ${count} files`}
    </div>
  );
}

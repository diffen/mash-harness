// Files that the user attaches to a task, to instructions, or to a chat
// message in the desktop app. A composer keeps the absolute paths of the
// files. When the user sends the text, `attachments.stage` (PROTOCOL.md 4.9)
// copies each file from outside the project into `.mash/attachments/` and
// returns workspace paths. The text that mash gets then ends with a list of
// `@path` references, which the agents already know (role prompt: file
// references). No runtime imports except other lib files, so `npm test` can
// run it in Node.

import { fileMentionText, readFileMentionText } from "./fileMentions.ts";

// One entry of the `attachments.stage` result.
export interface StagedAttachment {
  path: string; // Relative to the workspace, with "/" separators.
  absolute: string;
  name: string;
  copied: boolean;
  folder: boolean;
}

export const ATTACHMENTS_HEADING = "Attached files:";

// Add paths that the list does not have yet. Keep the order of the first time
// that the user attached each path.
export function mergeAttachments(current: readonly string[], added: readonly string[]): string[] {
  const out = [...current];
  for (const path of added) if (path && !out.includes(path)) out.push(path);
  return out;
}

export function removeAttachment(current: readonly string[], path: string): string[] {
  return current.filter((p) => p !== path);
}

// Read a saved list. Drop values that are not paths, and duplicates.
export function readAttachments(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return mergeAttachments([], value.filter((p): p is string => typeof p === "string" && p !== ""));
}

export function sameAttachments(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((p, i) => p === b[i]);
}

// The file name at the end of a path.
export function attachmentName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  return name || path;
}

// The folder part of a path, for a tooltip. Shorten the home folder to "~".
export function attachmentFolder(path: string, home?: string | null): string {
  const name = attachmentName(path);
  let folder = path.slice(0, Math.max(0, path.length - name.length)).replace(/[\\/]+$/u, "");
  if (home && (folder === home || folder.startsWith(home + "/"))) folder = "~" + folder.slice(home.length);
  return folder;
}

export type AttachmentKind = "image" | "video" | "audio" | "pdf" | "archive" | "data" | "code" | "text" | "file";

const KINDS: Record<string, AttachmentKind> = {};
function kind(type: AttachmentKind, extensions: string) {
  for (const ext of extensions.split(" ")) KINDS[ext] = type;
}
kind("image", "png jpg jpeg gif webp bmp tif tiff heic heif svg ico avif");
kind("video", "mp4 mov m4v webm mkv avi");
kind("audio", "mp3 wav m4a aac flac ogg opus");
kind("pdf", "pdf");
kind("archive", "zip tar gz tgz bz2 xz 7z rar");
kind("data", "json jsonl ndjson csv tsv xml yaml yml toml sql sqlite db parquet xlsx xls");
kind("code", "ts tsx js jsx mjs cjs py rb go rs java kt swift c h cc cpp hpp cs php sh zsh bash css scss html vue svelte lua dart scala r m mm");
kind("text", "txt md markdown rst log rtf doc docx odt pages ini cfg conf env");

// The kind of a file, from its extension, for the chip icon.
export function attachmentKind(name: string): AttachmentKind {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "file";
  return KINDS[name.slice(dot + 1).toLowerCase()] ?? "file";
}

// The text that mash sends: the user text, then the list of attached files.
export function withAttachments(text: string, staged: readonly Pick<StagedAttachment, "path">[]): string {
  if (!staged.length) return text;
  const list = staged.map((a) => `- ${fileMentionText(a.path)}`).join("\n");
  const body = text.trimEnd();
  return body ? `${body}\n\n${ATTACHMENTS_HEADING}\n${list}` : `${ATTACHMENTS_HEADING}\n${list}`;
}

// The reverse of withAttachments, for the timeline: the user text and the
// workspace paths of the attached files. Text without a valid list at its end
// is returned unchanged.
export function splitAttachments(text: string): { body: string; paths: string[] } {
  const none = { body: text, paths: [] };
  const trimmed = text.trimEnd();
  const marker = trimmed.lastIndexOf(ATTACHMENTS_HEADING + "\n");
  if (marker < 0 || (marker > 0 && trimmed[marker - 1] !== "\n")) return none;
  const paths: string[] = [];
  for (const line of trimmed.slice(marker + ATTACHMENTS_HEADING.length + 1).split("\n")) {
    const path = line.startsWith("- ") ? readFileMentionText(line.slice(2).trim()) : null;
    if (!path) return none;
    paths.push(path);
  }
  return { body: trimmed.slice(0, marker).trimEnd(), paths };
}

// The paths that can be unsent copies in a batch folder of the project:
// `.../.mash/attachments/<batch>/<name>`. The backend checks each path again
// and keeps a copy that a conversation uses (PROTOCOL.md 4.9).
const COPY_PATH = /[\\/]\.mash[\\/]attachments[\\/]\d{8}T\d{6}-[0-9a-f]{6}[\\/][^\\/]+$/u;

export function attachmentCopies(paths: readonly string[]): string[] {
  return paths.filter((path) => COPY_PATH.test(path));
}

// The names of the attached files, for a draft or a conversation without text.
export function attachmentsLabel(paths: readonly string[] | undefined): string {
  if (!paths?.length) return "";
  const first = attachmentName(paths[0]);
  return paths.length === 1 ? `Attached: ${first}` : `Attached: ${first} and ${paths.length - 1} more`;
}

// The original request for lists and dialogs includes the user text without the list of
// attached files, or the names of the files for a conversation without text.
export function taskLabel(task: string): string {
  const { body, paths } = splitAttachments(task);
  return body || attachmentsLabel(paths) || task;
}

// True when a paste has files and no text. A paste with text (for example,
// rich text with an image) stays a normal text paste.
export function isFilePaste(fileCount: number, plainText: string): boolean {
  return fileCount > 0 && plainText === "";
}

// A name for pasted data without a useful name. WebKit names each pasted
// screenshot "image.png".
export function pastedName(name: string, type: string, now: Date = new Date()): string {
  if (name && name !== "image.png" && name !== "image") return name;
  const ext = type.startsWith("image/") ? type.slice(6).replace("jpeg", "jpg").replace(/\+.*$/u, "") : "bin";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `pasted-${type.startsWith("image/") ? "image" : "file"}-${stamp}.${ext || "bin"}`;
}

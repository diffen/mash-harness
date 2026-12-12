// The unsent text and attached files of each chat composer and task action
// input, by conversation. They stay when the user opens another task. They do
// not stay after a reload. Mash removes them when the conversation changes mode
// or is deleted. No runtime imports except other lib files.

import { mergeAttachments } from "./attachments.ts";

const texts = new Map<string, string>();
const taskDrafts = new Map<string, string>();
const continueDrafts = new Map<string, string>();
// Absolute paths of the attached files, for the same three inputs.
const files = new Map<string, string[]>();
const taskDraftFileLists = new Map<string, string[]>();
const continueDraftFileLists = new Map<string, string[]>();
const composerListeners = new Map<string, Set<(text: string) => void>>();
type PendingChatDraft =
  | { kind: "move"; text: string; files: string[]; seenBusy: boolean; remainingCycles: number }
  | { kind: "send"; text: string; files: string[]; beforeChatTurns: number; seenBusy: boolean; remainingCycles: number };

function setList(map: Map<string, string[]>, id: string, paths: readonly string[]) {
  if (paths.length) map.set(id, [...paths]);
  else map.delete(id);
}
const pendingChatDrafts = new Map<string, PendingChatDraft>();

function notifyComposer(id: string) {
  const value = composerText(id);
  const subs = composerListeners.get(id);
  if (!subs) return;
  for (const fn of subs) fn(value);
}

export function subscribeComposerText(id: string, listener: (text: string) => void): () => void {
  let subs = composerListeners.get(id);
  if (!subs) {
    subs = new Set();
    composerListeners.set(id, subs);
  }
  subs.add(listener);
  return () => {
    subs.delete(listener);
    if (subs.size === 0) composerListeners.delete(id);
  };
}

export function composerText(id: string): string {
  return texts.get(id) ?? "";
}

export function setComposerText(id: string, text: string) {
  const prev = texts.get(id) ?? "";
  if (text) texts.set(id, text);
  else texts.delete(id);
  if (prev !== text) notifyComposer(id);
}

// The chat composer listeners also get file changes. They read the files with composerFiles.
export function composerFiles(id: string): string[] {
  return files.get(id) ?? [];
}

export function setComposerFiles(id: string, paths: readonly string[]) {
  const prev = composerFiles(id);
  setList(files, id, paths);
  if (prev.length !== paths.length || prev.some((p, i) => p !== paths[i])) notifyComposer(id);
}

export function forgetComposerText(id: string) {
  const hadText = texts.delete(id);
  const hadFiles = files.delete(id);
  if (hadText || hadFiles) notifyComposer(id);
}

export function taskDraftText(id: string): string {
  return taskDrafts.get(id) ?? "";
}

export function setTaskDraftText(id: string, text: string) {
  if (text) taskDrafts.set(id, text);
  else taskDrafts.delete(id);
}

export function taskDraftFiles(id: string): string[] {
  return taskDraftFileLists.get(id) ?? [];
}

export function setTaskDraftFiles(id: string, paths: readonly string[]) {
  setList(taskDraftFileLists, id, paths);
}

export function continueDraftText(id: string): string {
  return continueDrafts.get(id) ?? "";
}

export function setContinueDraftText(id: string, text: string) {
  if (text) continueDrafts.set(id, text);
  else continueDrafts.delete(id);
}

export function continueDraftFiles(id: string): string[] {
  return continueDraftFileLists.get(id) ?? [];
}

export function setContinueDraftFiles(id: string, paths: readonly string[]) {
  setList(continueDraftFileLists, id, paths);
}

function forgetTaskDraft(id: string) {
  taskDrafts.delete(id);
  taskDraftFileLists.delete(id);
}

function forgetContinueDraft(id: string) {
  continueDrafts.delete(id);
  continueDraftFileLists.delete(id);
}

// When no worker is alive yet, `mash serve` runs `open` (1st busy cycle) before
// `enter_chat` (2nd busy cycle). Keep the staged draft across `open`'s idle.
export function stageChatDraft(id: string, text: string, workerAlive = true, paths: readonly string[] = []) {
  if (text.trim() || paths.length) {
    pendingChatDrafts.set(id, { kind: "move", text, files: [...paths], seenBusy: false, remainingCycles: workerAlive ? 1 : 2 });
  } else {
    pendingChatDrafts.delete(id);
  }
}

// `text` and `paths` are the user text and files before mash adds the file list.
export function stageSentChatDraft(id: string, text: string, beforeChatTurns: number, workerAlive = false, paths: readonly string[] = []) {
  if (text.trim() || paths.length) {
    pendingChatDrafts.set(id, {
      kind: "send",
      text,
      files: [...paths],
      beforeChatTurns,
      seenBusy: false,
      remainingCycles: workerAlive ? 1 : 2,
    });
  } else {
    pendingChatDrafts.delete(id);
  }
}

export function clearPendingChatDraft(id: string) {
  pendingChatDrafts.delete(id);
}

export function hasPendingChatSend(id: string): boolean {
  return pendingChatDrafts.get(id)?.kind === "send";
}

function restoreComposerDraft(id: string, draft: string, paths: readonly string[]) {
  if (paths.length) setComposerFiles(id, mergeAttachments(paths, composerFiles(id)));
  if (!draft.trim()) return;
  const current = composerText(id);
  if (!current.trim()) {
    setComposerText(id, draft);
  } else if (current !== draft) {
    setComposerText(id, `${draft}\n\n${current}`);
  }
}

// Called when the worker emits an `error` event while a staged `enter_chat`
// draft is pending. If chat mode already started without saving the first
// message, move the text into the live chat composer (preserving any newer
// text already typed there); otherwise keep the task/continue draft for retry.
export function failPendingChatDraft(id: string, chat: boolean, chatTurnCount = 0) {
  const pending = pendingChatDrafts.get(id);
  if (!pending) return;
  if (chat && pending.kind === "send" && chatTurnCount <= pending.beforeChatTurns) {
    pendingChatDrafts.delete(id);
    forgetContinueDraft(id);
    restoreComposerDraft(id, pending.text, pending.files);
  } else if (!chat) {
    pendingChatDrafts.delete(id);
  }
}

// Reconcile composer and staged task-to-chat drafts with the observed mode,
// worker busy state, and saved chat turn count.
export function syncComposerMode(id: string, chat: boolean, busy: boolean, chatTurnCount = 0) {
  if (chat) {
    const pending = pendingChatDrafts.get(id);
    if (pending) {
      if (pending.kind === "move") {
        pendingChatDrafts.delete(id);
        forgetTaskDraft(id);
        restoreComposerDraft(id, pending.text, pending.files);
      } else if (chatTurnCount > pending.beforeChatTurns) {
        pendingChatDrafts.delete(id);
        forgetContinueDraft(id);
      } else if (busy) {
        pending.seenBusy = true;
      } else if (pending.seenBusy) {
        pendingChatDrafts.delete(id);
        forgetContinueDraft(id);
        restoreComposerDraft(id, pending.text, pending.files);
      }
    }
    return;
  }
  forgetComposerText(id);
  const pending = pendingChatDrafts.get(id);
  if (!pending) return;
  if (busy) {
    pending.seenBusy = true;
  } else if (pending.seenBusy) {
    pending.seenBusy = false;
    pending.remainingCycles -= 1;
    if (pending.remainingCycles <= 0) {
      pendingChatDrafts.delete(id);
    }
  }
}

// All unsent files of one conversation: the three inputs and a staged chat draft.
export function allDraftFiles(id: string): string[] {
  const pending = pendingChatDrafts.get(id);
  return mergeAttachments(
    mergeAttachments(composerFiles(id), taskDraftFiles(id)),
    mergeAttachments(continueDraftFiles(id), pending?.files ?? []),
  );
}

export function forgetAllDrafts(id: string) {
  const hadText = texts.delete(id);
  const hadFiles = files.delete(id);
  forgetTaskDraft(id);
  forgetContinueDraft(id);
  pendingChatDrafts.delete(id);
  if (hadText || hadFiles) notifyComposer(id);
}

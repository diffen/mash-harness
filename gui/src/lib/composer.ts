// The unsent text and attached files of each chat composer and task action
// input, by conversation. They stay when the user opens another task. They do
// not stay after a reload. Mash removes them when the conversation changes mode
// or is deleted. No runtime imports except other lib files.

import { mergeAttachments, sameAttachments, splitAttachments } from "./attachments.ts";
import type { WorkerStatus } from "./types";

type Draft = { text: string; files: string[] };
type SteerDraft = Draft & { id: string; staged?: string[] };
const sending = new Map<string, SteerDraft>();
const deliveredDrafts = new Map<string, Map<string, Draft>>();
const restored = new Map<string, Draft>();

export function steerTarget(worker: WorkerStatus) {
  return worker.alive && worker.busy && worker.can_steer && !worker.pending_request
    ? worker.steer_target ?? null : null;
}

export function sendingSteer(id: string) {
  return sending.get(id);
}

export function beginSteer(id: string, steerId: string): SteerDraft | null {
  if (sending.has(id)) return null;
  const draft = { id: steerId, text: composerText(id), files: composerFiles(id) };
  sending.set(id, draft);
  restored.delete(id);
  notifyComposer(id);
  return draft;
}

function unchanged(id: string, draft: Draft) {
  return composerText(id) === draft.text && sameAttachments(composerFiles(id), draft.files);
}

// Either the live event or the RPC reply can arrive first.
export function finishSteer(id: string, steerId: string, accepted: boolean) {
  const draft = sending.get(id);
  if (draft?.id !== steerId) return;
  sending.delete(id);
  if (accepted) {
    const drafts = deliveredDrafts.get(id) ?? new Map<string, Draft>();
    drafts.set(steerId, { text: draft.text, files: draft.staged ?? draft.files });
    deliveredDrafts.set(id, drafts);
    if (unchanged(id, draft)) forgetComposerText(id);
  }
  notifyComposer(id);
}

export function settleSteer(id: string, steerId: string, unsent: boolean) {
  const drafts = deliveredDrafts.get(id);
  const draft = drafts?.get(steerId);
  drafts?.delete(steerId);
  if (!drafts?.size) deliveredDrafts.delete(id);
  if (!unsent || !draft || sending.has(id)) return false;
  const previous = restored.get(id);
  if (composerText(id) || composerFiles(id).length) {
    if (!previous || !unchanged(id, previous)) return false;
  }
  const text = [composerText(id), draft.text].filter(Boolean).join("\n\n");
  const paths = mergeAttachments(composerFiles(id), draft.files);
  setComposerFiles(id, paths);
  setComposerText(id, text);
  restored.set(id, { text, files: paths });
  return true;
}

export function restoreSteer(id: string, workspace: string, message: string) {
  const { body, paths } = splitAttachments(message);
  if (paths.some((p) => p.startsWith("/") || p.split("/").includes(".."))) {
    restoreComposerDraft(id, message, []);
    return;
  }
  restoreComposerDraft(id, body, paths.map((p) => workspace.replace(/\/$/, "") + "/" + p));
}

function forgetSteers(id: string) {
  deliveredDrafts.delete(id);
  restored.delete(id);
  if (sending.delete(id)) notifyComposer(id);
}

const texts = new Map<string, string>();
// A task and a chat can share a conversation ID. Keep their drafts separate.
export function taskDraftKey(id: string) {
  return "task:" + id;
}
// A panel has its own draft. Chat cleanup on a non-chat update must
// never erase it. A send can finish while another conversation is open.
export const panelDraftKey = (id: string) => "panel:" + id;
const panelSends = new Map<string, Draft>();

export function panelDraft(id: string): Draft {
  const key = panelDraftKey(id);
  return { text: composerText(key), files: composerFiles(key) };
}

export function sendingPanel(id: string) {
  return panelSends.has(id);
}

export function beginPanelSend(id: string) {
  if (sendingPanel(id)) return false;
  panelSends.set(id, panelDraft(id));
  notifyComposer(panelDraftKey(id));
  return true;
}

export function finishPanelSend(id: string, accepted: boolean) {
  const pending = panelSends.get(id);
  if (!pending) return;
  panelSends.delete(id);
  const key = panelDraftKey(id);
  if (accepted && unchanged(key, pending)) forgetComposerText(key);
  notifyComposer(key);
}

const continueDrafts = new Map<string, string>();
// Absolute paths of the attached files, for the same three inputs.
const files = new Map<string, string[]>();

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
  return composerText(taskDraftKey(id));
}

export function setTaskDraftText(id: string, text: string) {
  setComposerText(taskDraftKey(id), text);
}

export function taskDraftFiles(id: string): string[] {
  return composerFiles(taskDraftKey(id));
}

export function setTaskDraftFiles(id: string, paths: readonly string[]) {
  setComposerFiles(taskDraftKey(id), paths);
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

export function clearTaskDraft(id: string) {
  forgetComposerText(taskDraftKey(id));
}

function forgetTaskDraft(id: string) {
  forgetSteers(taskDraftKey(id));
  forgetComposerText(taskDraftKey(id));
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
  forgetSteers(id);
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
    mergeAttachments(mergeAttachments(composerFiles(id), taskDraftFiles(id)), sending.get(id)?.staged ?? sending.get(taskDraftKey(id))?.staged ?? []),
    mergeAttachments(mergeAttachments(continueDraftFiles(id), pending?.files ?? []), composerFiles(panelDraftKey(id))),
  );
}

export function forgetAllDrafts(id: string) {
  panelSends.delete(id);
  forgetComposerText(panelDraftKey(id));
  forgetSteers(id);
  const hadText = texts.delete(id);
  const hadFiles = files.delete(id);
  forgetTaskDraft(id);
  forgetContinueDraft(id);
  pendingChatDrafts.delete(id);
  if (hadText || hadFiles) notifyComposer(id);
}

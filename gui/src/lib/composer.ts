// The unsent text of each chat composer and task action input, by conversation.
// It stays when the user opens another task. It does not stay after a reload.
// Mash removes it when the conversation changes mode or is deleted. No runtime imports.

const texts = new Map<string, string>();
const taskDrafts = new Map<string, string>();
const continueDrafts = new Map<string, string>();
const composerListeners = new Map<string, Set<(text: string) => void>>();
type PendingChatDraft =
  | { kind: "move"; text: string; seenBusy: boolean; remainingCycles: number }
  | { kind: "send"; text: string; beforeChatTurns: number; seenBusy: boolean; remainingCycles: number };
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

export function forgetComposerText(id: string) {
  if (texts.delete(id)) notifyComposer(id);
}

export function taskDraftText(id: string): string {
  return taskDrafts.get(id) ?? "";
}

export function setTaskDraftText(id: string, text: string) {
  if (text) taskDrafts.set(id, text);
  else taskDrafts.delete(id);
}

export function continueDraftText(id: string): string {
  return continueDrafts.get(id) ?? "";
}

export function setContinueDraftText(id: string, text: string) {
  if (text) continueDrafts.set(id, text);
  else continueDrafts.delete(id);
}

// When no worker is alive yet, `mash serve` runs `open` (1st busy cycle) before
// `enter_chat` (2nd busy cycle). Keep the staged draft across `open`'s idle.
export function stageChatDraft(id: string, text: string, workerAlive = true) {
  if (text.trim()) {
    pendingChatDrafts.set(id, { kind: "move", text, seenBusy: false, remainingCycles: workerAlive ? 1 : 2 });
  } else {
    pendingChatDrafts.delete(id);
  }
}

export function stageSentChatDraft(id: string, text: string, beforeChatTurns: number, workerAlive = false) {
  if (text.trim()) {
    pendingChatDrafts.set(id, {
      kind: "send",
      text,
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

function restoreComposerDraft(id: string, draft: string) {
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
    continueDrafts.delete(id);
    restoreComposerDraft(id, pending.text);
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
        taskDrafts.delete(id);
        restoreComposerDraft(id, pending.text);
      } else if (chatTurnCount > pending.beforeChatTurns) {
        pendingChatDrafts.delete(id);
        continueDrafts.delete(id);
      } else if (busy) {
        pending.seenBusy = true;
      } else if (pending.seenBusy) {
        pendingChatDrafts.delete(id);
        continueDrafts.delete(id);
        restoreComposerDraft(id, pending.text);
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

export function forgetAllDrafts(id: string) {
  const had = texts.delete(id);
  taskDrafts.delete(id);
  continueDrafts.delete(id);
  pendingChatDrafts.delete(id);
  if (had) notifyComposer(id);
}

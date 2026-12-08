// System notifications, the dock badge, and the dock bounce when a task needs
// the user. lib/attention.ts has the rules. In a browser (development), only
// web notifications appear, and only if the browser already permits them.

import { useStore, type State } from "./store";
import { desktop, logMessage, reportError } from "./lib/backend";
import { completionKey, detect, inputRequestKey, playsSystemSound, stillStopped, stoppedNotice, waitingCount, type Notice, type Snapshot } from "./lib/attention";
import { installChimeUnlock, playCompletionChime, playInputChime } from "./lib/chime";

// A stop is shown only if the task still waits after this time. The
// completion or a new prompt often arrives just after the turns stop.
const STOP_DELAY_MS = 1500;

const shown = new Set<string>();
const chimed = new Set<string>();
const inputChimed = new Set<string>();
// Notification id -> conversation, for clicks that do not return the extra data.
const conversationOf = new Map<number, string>();
// Conversation -> ids of its prompt notifications, removed after the answer.
const promptIds = new Map<string, number[]>();
let nextId = 1;
let stops = 0;
let badge = 0;
let pendingStops = new Set<string>();

function snapshot(state: State): Snapshot {
  const summaries: Snapshot["summaries"] = {};
  for (const list of Object.values(state.conversations)) for (const s of list) summaries[s.id] = s;
  for (const view of Object.values(state.views)) summaries[view.summary.id] ??= view.summary;
  return { summaries, workers: state.workers };
}

// The user sees the task now. No notification is necessary.
function visible(conversation: string) {
  return document.visibilityState === "visible" && document.hasFocus() && useStore.getState().selection?.conversation === conversation;
}

async function currentWindow() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

async function show(notice: Notice, inputChimePlayed?: Promise<boolean>) {
  if (shown.has(notice.key)) return;
  shown.add(notice.key);
  if (visible(notice.conversation)) return;
  if (!desktop) {
    // Development in a browser: use web notifications if the user allowed them.
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const n = new Notification(notice.title, { body: notice.body, tag: notice.key });
      n.onclick = () => {
        window.focus();
        void openTask(notice.conversation);
      };
    }
    return;
  }
  try {
    const plugin = await import("@tauri-apps/plugin-notification");
    if (!(await plugin.isPermissionGranted()) && (await plugin.requestPermission()) !== "granted") return;
    const played = inputChimePlayed ? await inputChimePlayed : false;
    const id = nextId++;
    conversationOf.set(id, notice.conversation);
    if (notice.key.startsWith("request:")) promptIds.set(notice.conversation, [...(promptIds.get(notice.conversation) ?? []), id]);
    // A prompt uses the app input chime instead of the system sound when the
    // chime played, so that the two sounds do not play together. If the chime
    // is off or cannot play, the background prompt keeps its system sound.
    const playSystemSound = playsSystemSound(notice, played);
    plugin.sendNotification({
      id,
      title: notice.title,
      body: notice.body,
      extra: { conversation: notice.conversation },
      ...(playSystemSound ? { sound: "Ping" } : {}),
    });
    logMessage("info", `Notification: ${notice.title} (${notice.conversation})`);
    if (notice.urgent && !document.hasFocus()) {
      const { UserAttentionType } = await import("@tauri-apps/api/window");
      await (await currentWindow()).requestUserAttention(UserAttentionType.Informational);
    }
  } catch (e) {
    reportError(e, "Cannot show a notification.");
  }
}

// A prompt notification is out of date after the answer or the stop.
async function removePrompts(conversation: string) {
  const ids = promptIds.get(conversation);
  if (!ids || !desktop) return;
  promptIds.delete(conversation);
  try {
    const plugin = await import("@tauri-apps/plugin-notification");
    await plugin.removeActive(ids.map((id) => ({ id })));
  } catch {
    // The user can have removed them already.
  }
}

async function setBadge(count: number) {
  if (count === badge || !desktop) return;
  badge = count;
  try {
    await (await currentWindow()).setBadgeCount(count > 0 ? count : undefined);
  } catch (e) {
    reportError(e, "Cannot set the dock badge.");
  }
}

// Show the task of a clicked notification.
async function openTask(conversation: string | undefined) {
  if (!conversation) return;
  const summary = snapshot(useStore.getState()).summaries[conversation];
  if (summary) useStore.getState().select({ project: summary.workspace, conversation });
  if (!desktop) return;
  try {
    const window = await currentWindow();
    await window.unminimize();
    await window.show();
    await window.setFocus();
  } catch (e) {
    reportError(e, "Cannot show the window for a notification.");
  }
}

function update(state: State, prev: State) {
  if (state.workers === prev.workers && state.conversations === prev.conversations && state.views === prev.views) return;
  const before = snapshot(prev);
  const after = snapshot(state);
  const { notices, stopped, completed, inputRequests, pendingStops: nextPending } = detect(before, after, pendingStops);
  pendingStops = nextPending;
  let shouldCompletionChime = false;
  for (const summary of completed) {
    const key = completionKey(summary);
    if (chimed.has(key)) continue;
    chimed.add(key);
    shouldCompletionChime = true;
  }
  if (shouldCompletionChime && (state.defaults?.completion_chime ?? true)) {
    void playCompletionChime();
  }
  let shouldInputChime = false;
  for (const item of inputRequests) {
    const key = inputRequestKey(item.conversation, item.request);
    if (inputChimed.has(key)) continue;
    inputChimed.add(key);
    shouldInputChime = true;
  }
  const inputChimePlayed = shouldInputChime && (state.defaults?.input_chime ?? true) ? playInputChime() : undefined;
  for (const notice of notices) void show(notice, notice.key.startsWith("request:") ? inputChimePlayed : undefined);
  for (const id of stopped) {
    setTimeout(() => {
      const now = snapshot(useStore.getState());
      if (stillStopped(now, id)) void show(stoppedNotice(id, now.summaries[id], ++stops));
    }, STOP_DELAY_MS);
  }
  for (const id of promptIds.keys()) {
    if (!after.workers[id]?.pending_request) void removePrompts(id);
  }
  void setBadge(waitingCount(state.workers));
}

export function installNotifications() {
  installChimeUnlock();
  useStore.subscribe(update);
  if (!desktop) return;
  import("@tauri-apps/plugin-notification")
    .then((plugin) =>
      plugin.onAction((event) => {
        if (event.actionId !== "tap") return;
        const extra = event.notification?.extra?.conversation;
        const id = event.notification?.id;
        void openTask(typeof extra === "string" ? extra : id !== undefined ? conversationOf.get(id) : undefined);
      }),
    )
    .catch((e) => reportError(e, "Cannot receive notification clicks."));
}

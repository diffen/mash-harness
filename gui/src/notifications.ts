// System notifications, the dock badge, and the dock bounce when a conversation needs
// the user. lib/attention.ts has the rules. In a browser (development), only
// web notifications appear, and only if the browser already permits them.

import { PromptAlerts } from "./lib/promptAlerts";
import { useStore, type State } from "./store";
import { desktop, logMessage, reportError } from "./lib/backend";
import { completionKey, detect, playsSystemSound, stillStopped, stoppedNotice, waitingCount, type Notice, type Snapshot } from "./lib/attention";
import { installChimeUnlock, playCompletionChime, playInputChime } from "./lib/chime";

// A stop is shown only if the conversation still waits after this time. The
// completion or a new prompt often arrives just after the turns stop.
const STOP_DELAY_MS = 1500;
const mac = desktop && /Mac/.test(navigator.userAgent);

const shown = new Set<string>();
const chimed = new Set<string>();

// Notification id -> conversation, for clicks that do not return the extra data.
const conversationOf = new Map<number, string>();
const prompts = new PromptAlerts();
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

// The user sees the conversation now. No notification is necessary.
function visible(conversation: string) {
  return document.visibilityState === "visible" && document.hasFocus() && useStore.getState().selection?.conversation === conversation;
}

async function currentWindow() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

async function show(notice: Notice, inputChimePlayed?: Promise<boolean>) {
  const prompt = notice.key.startsWith("request:");
  // Request numbers can start again when a worker restarts. detect() already
  // reports only a transition to a new request.
  if (!prompt) {
    if (shown.has(notice.key)) return;
    shown.add(notice.key);
  }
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
  const id = nextId++;
  if (prompt) prompts.track(notice.conversation, notice.key, id);
  const current = () => !prompt || prompts.current(notice.conversation, id);
  try {
    const played = inputChimePlayed ? await inputChimePlayed : false;
    if (!current()) return;
    const sound = playsSystemSound(notice, played);
    const { conversation, title, body } = notice;
    if (mac) {
      const { invoke } = await import("@tauri-apps/api/core");
      if (!current()) return;
      await invoke("show_notification", { id, conversation, title, body, sound, prompt });
      // The request may have closed while the command crossed the bridge.
      if (!current()) return removePrompt(id);
    } else {
      const plugin = await import("@tauri-apps/plugin-notification");
      if (!(await plugin.isPermissionGranted()) && (await plugin.requestPermission()) !== "granted") return;
      if (!current()) return;
      conversationOf.set(id, conversation);
      plugin.sendNotification({ id, title, body, extra: { conversation }, ...(sound ? { sound: "Ping" } : {}) });
    }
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
async function removePrompt(id: number) {
  conversationOf.delete(id);
  try {
    if (mac) await (await import("@tauri-apps/api/core")).invoke("remove_prompt", { id });
    else await (await import("@tauri-apps/plugin-notification")).removeActive([{ id }]);
  } catch (e) {
    reportError(e, "Cannot remove a prompt notification.");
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

// Open the conversation when the user clicks a notification.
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
  prompts.closeObsolete(after.workers, removePrompt);
  const shouldInputChime = inputRequests.length > 0;
  const inputChimePlayed = shouldInputChime && (state.defaults?.input_chime ?? true) ? playInputChime() : undefined;
  for (const notice of notices) void show(notice, notice.key.startsWith("request:") ? inputChimePlayed : undefined);
  for (const id of stopped) {
    setTimeout(() => {
      const now = snapshot(useStore.getState());
      if (stillStopped(now, id)) void show(stoppedNotice(id, now.summaries[id], ++stops));
    }, STOP_DELAY_MS);
  }
  void setBadge(waitingCount(state.workers));
}

export function installNotifications() {
  installChimeUnlock();
  useStore.subscribe(update);
  if (!desktop || mac) return;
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

// A click can start the Mac app. Wait for init() to load the conversations
// before the native delegate sends its saved click.
export async function listenForMacClicks() {
  if (!mac) return;
  try {
    const { Channel, invoke } = await import("@tauri-apps/api/core");
    const listener = new Channel<string>((id) => void openTask(id));
    await invoke("listen_for_clicks", { listener });
  } catch (e) {
    reportError(e, "Cannot receive notification clicks.");
  }
}

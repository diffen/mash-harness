// One JSON-RPC connection to `mash serve`.
// In the desktop app, the Tauri shell relays the lines. In a browser (development),
// the Vite dev server relays them.

import { DesktopTransport, type DesktopMessage, type ExitInfo } from "./desktop";
import { PendingCalls } from "./pending";
import { serialQueue } from "./serial";
import { Reporter, describeError, type Level } from "./logging";
import type { FileLinkHandler, SpeechStreamStartResult, SpeechTranscribeResult } from "./types";

export type { ExitInfo };

type Listener = (method: string, params: any) => void;

interface Transport {
  // Both reject if the line cannot reach the backend or the restart fails.
  // The desktop shell returns the generation of the backend (see pending.ts).
  // The development bridge has no generations: it gives each call to a
  // replaced backend an error response itself.
  send(line: string): Promise<number | undefined>;
  restart(): Promise<number | undefined>;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// One connection attempt at a time. A failed attempt is forgotten, so that a
// later call can try again. The event listeners are registered only once.
let connecting: Promise<Transport> | null = null;
let listening: Promise<void> | null = null;
let nextId = 1;
const pending = new PendingCalls();
const listeners = new Set<Listener>();
const exitListeners = new Set<(info: ExitInfo) => void>();
// Another backend replaced the one that the client knew: a restart in another
// browser tab (development bridge), or a new desktop backend generation.
const startListeners = new Set<() => void>();
let desktopTransport: DesktopTransport | null = null;

function replaced() {
  for (const l of startListeners) l();
}

function receive(line: string) {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id != null) {
    const error = msg.error ? String(msg.error.message) : undefined;
    // The development bridge writes an error with `no_reply` when the backend
    // stopped before it replied. Then the result of the request is unknown.
    const handled = msg.error?.data?.no_reply === true ? pending.fail(msg.id, new Error(error)) : pending.settle(msg.id, error, msg.result);
    if (handled) return;
  }
  if (msg.method) {
    for (const l of listeners) l(msg.method, msg.params);
  }
}

function notifyExit(info: ExitInfo) {
  for (const l of exitListeners) l(info);
}

// Development bridge: it has no generations.
function exited(info: ExitInfo) {
  pending.rejectAll("The mash backend stopped.");
  notifyExit(info);
}

function failure(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

async function open(): Promise<Transport> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    const desktop = (desktopTransport ??= new DesktopTransport(invoke, pending, { receive, exited: notifyExit, replaced }));
    if (!listening) {
      const { listen } = await import("@tauri-apps/api/event");
      listening = Promise.all([
        listen<DesktopMessage>("backend://message", (e) => desktop.message(e.payload)),
        listen<ExitInfo>("backend://exit", (e) => desktop.exit(e.payload)),
      ]).then(() => undefined);
      listening.catch(() => (listening = null));
    }
    await listening;
    await desktop.start();
    return {
      send: (line) => desktop.send(line),
      restart: () => desktop.restart(),
    };
  }
  if (import.meta.hot) {
    const hot = import.meta.hot;
    if (!listening) {
      hot.on("mash:message", (data: { line: string }) => receive(data.line));
      hot.on("mash:exit", (data: ExitInfo) => exited(data));
      hot.on("mash:started", replaced);
      listening = Promise.resolve();
    }
    return {
      send: async (line) => {
        hot.send("mash:send", { line });
        return undefined;
      },
      restart: async () => {
        hot.send("mash:restart", {});
        return undefined;
      },
    };
  }
  throw new Error("No mash backend is available. Start the desktop app or the development server.");
}

// Tauri rejects a failed command with a string, not an Error. Callers read
// `.message`, so give them an Error.
function connect(): Promise<Transport> {
  if (!connecting) {
    connecting = open().catch((e) => {
      throw failure(e);
    });
    connecting.catch(() => (connecting = null));
  }
  return connecting;
}

export async function call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const t = await connect();
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.add(id, resolve, reject);
    t.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })).then(
      (generation) => pending.sent(id, generation),
      // No response can arrive for a line that did not reach the backend.
      (e) => pending.fail(id, failure(e)),
    );
  });
}

export function onNotification(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function onBackendStarted(listener: () => void) {
  startListeners.add(listener);
  return () => startListeners.delete(listener);
}

export function onExit(listener: (info: ExitInfo) => void) {
  exitListeners.add(listener);
  return () => exitListeners.delete(listener);
}

export async function restartBackend() {
  const t = await connect();
  await t.restart().catch((e) => {
    throw failure(e);
  });
}

export async function pickFolder(): Promise<string | null> {
  if (!isTauri) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({ directory: true, multiple: false, title: "Add a project folder" });
  return typeof result === "string" ? result : null;
}

// The native file dialog, with multiple selection. Returns [] when the user
// cancels or in a browser (development), which has no file paths.
export async function pickFiles(title = "Attach files"): Promise<string[]> {
  if (!isTauri) return [];
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({ directory: false, multiple: true, title });
  if (Array.isArray(result)) return result.filter((p): p is string => typeof p === "string");
  return typeof result === "string" ? [result] : [];
}

export const desktop = isTauri;

// A desktop menu item, for example "preferences" (Edit > Preferences). The
// shell sends `menu://<name>`. A browser has no app menu. Returns a function
// that removes the listener.
export async function onMenu(name: string, listener: () => void): Promise<() => void> {
  if (!isTauri) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen(`menu://${name}`, () => listener());
}

// Keep the final menu state correct when the user changes views quickly.
const updateFindMenu = serialQueue();
export function setFindEnabled(enabled: boolean) {
  if (!isTauri) return;
  void updateFindMenu(() => tauriInvoke("set_find_enabled", { enabled }))
    .catch((e) => reportError(e, "Cannot update the Find menu item."));
}

// The app log (~/.mash/logs/mash.log). Only the desktop app has one. In a
// browser, the backend output goes to the terminal that runs `npm run dev`,
// and window errors go to the browser console.

export interface LogTail {
  path: string;
  text: string;
}

async function tauriInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

const reporter = new Reporter((level, text) => (isTauri ? tauriInvoke("log_write", { level, text }) : undefined));

export function logMessage(level: Level, text: string) {
  reporter.report(level, text);
}

export function reportError(error: unknown, context?: string) {
  const text = describeError(error);
  reporter.report("error", context ? `${context}\n${text}` : text);
}

// Send errors that no code catches to the log.
export function installErrorHandlers() {
  window.addEventListener("error", (e) => {
    const where = e.filename ? ` at ${e.filename}:${e.lineno}:${e.colno}` : "";
    reportError(e.error ?? e.message, `Uncaught error${where}.`);
  });
  window.addEventListener("unhandledrejection", (e) => reportError(e.reason, "Unhandled promise rejection."));
}

export async function readLogs(lines = 1000): Promise<LogTail | null> {
  return isTauri ? tauriInvoke<LogTail>("logs_read", { lines }) : null;
}

export async function revealLogs() {
  if (isTauri) await tauriInvoke("logs_reveal");
}

export interface OpenLocalResult {
  action: "editor" | "finder";
  path: string;
  fallback: string | null;
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauri) return;
  await tauriInvoke("open_external_url", { url }).catch((e) => {
    throw failure(e);
  });
}

export async function openLocalFile(
  path: string,
  handler: FileLinkHandler,
  line: number | null,
  column: number | null,
): Promise<OpenLocalResult> {
  if (!isTauri) throw new Error("Local file opening requires the desktop app.");
  return tauriInvoke<OpenLocalResult>("open_local_file", { path, handler, line, column }).catch((e) => {
    throw failure(e);
  });
}

export interface AppleSpeechStreamStart {
  on_device: boolean;
}

export interface SpeechPartialEvent {
  session_id: number;
  text: string;
  is_final: boolean;
}

export interface SpeechErrorEvent {
  session_id: number;
  error: string;
}

export async function startAppleSpeechStream(sessionId: number): Promise<AppleSpeechStreamStart> {
  if (!isTauri) throw new Error("Apple Speech requires the macOS desktop app.");
  return tauriInvoke<AppleSpeechStreamStart>("start_apple_speech_stream", { sessionId }).catch((e) => {
    throw failure(e);
  });
}

export async function stopAppleSpeechStream(sessionId: number): Promise<SpeechTranscribeResult> {
  if (!isTauri) throw new Error("Apple Speech requires the macOS desktop app.");
  return tauriInvoke<SpeechTranscribeResult>("stop_apple_speech_stream", { sessionId }).catch((e) => {
    throw failure(e);
  });
}

export async function cancelAppleSpeechStream(sessionId: number): Promise<void> {
  if (!isTauri) return;
  await tauriInvoke("cancel_apple_speech_stream", { sessionId }).catch(() => undefined);
}

export async function onSpeechPartial(listener: (event: SpeechPartialEvent) => void): Promise<() => void> {
  if (!isTauri) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<SpeechPartialEvent>("speech://partial", (e) => listener(e.payload));
}

export async function onSpeechError(listener: (event: SpeechErrorEvent) => void): Promise<() => void> {
  if (!isTauri) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<SpeechErrorEvent>("speech://error", (e) => listener(e.payload));
}

export type BackendSpeechEvent =
  | { kind: "partial"; stream_id: string; text: string; is_final: boolean }
  | { kind: "error"; stream_id: string; error: string };

export function onBackendSpeech(listener: (event: BackendSpeechEvent) => void): () => void {
  return onNotification((method, params) => {
    if (method !== "speech" || !params || typeof params !== "object") return;
    const p = params as Record<string, unknown>;
    if (p.kind === "partial" && typeof p.stream_id === "string" && typeof p.text === "string") {
      listener({ kind: "partial", stream_id: p.stream_id, text: p.text, is_final: Boolean(p.is_final) });
    } else if (p.kind === "error" && typeof p.stream_id === "string" && typeof p.error === "string") {
      listener({ kind: "error", stream_id: p.stream_id, error: p.error });
    }
  });
}

export function startBackendSpeechStream(): Promise<SpeechStreamStartResult> {
  return call<SpeechStreamStartResult>("speech.stream.start");
}

export function appendBackendSpeechStream(streamId: string, audioBase64: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("speech.stream.append", { stream_id: streamId, audio: audioBase64 });
}

export function stopBackendSpeechStream(streamId: string): Promise<SpeechTranscribeResult> {
  return call<SpeechTranscribeResult>("speech.stream.stop", { stream_id: streamId });
}

export function cancelBackendSpeechStream(streamId?: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("speech.stream.cancel", streamId ? { stream_id: streamId } : {}).catch(() => ({ ok: false }));
}

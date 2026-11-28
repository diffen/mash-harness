// The desktop (Tauri) transport. No runtime imports: backend.ts gives it the
// Tauri `invoke` function, so `npm test` can test it with a mock.
//
// The shell gives each `mash serve` process a generation number. Each message,
// exit notice, and command result includes it. Output of an earlier
// generation is stale: a replaced backend can still write a last worker
// status after the client loaded the new backend. The transport drops it.

import type { PendingCalls } from "./pending";

export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface ExitInfo {
  code: number | null;
  stderr?: string[];
  // Desktop shell only: the backend that stopped.
  generation?: number;
}

export interface DesktopMessage {
  generation: number;
  line: string;
}

export interface DesktopHandlers {
  receive(line: string): void;
  exited(info: ExitInfo): void;
  // A newer backend replaced the one that the client knew.
  replaced(): void;
}

export class DesktopTransport {
  // The newest generation that the client knows. 0: none yet.
  generation = 0;

  private invoke: Invoke;
  private pending: PendingCalls;
  private handlers: DesktopHandlers;

  // No parameter properties: Node type stripping does not support them.
  constructor(invoke: Invoke, pending: PendingCalls, handlers: DesktopHandlers) {
    this.invoke = invoke;
    this.pending = pending;
    this.handlers = handlers;
  }

  // Return false for a stale generation.
  private observe(generation: number): boolean {
    if (generation < this.generation) return false;
    if (generation > this.generation) {
      const known = this.generation > 0;
      this.generation = generation;
      // Calls to earlier backends can get no response.
      this.pending.retireBelow(generation, "The mash backend restarted.");
      if (known) this.handlers.replaced();
    }
    return true;
  }

  message(message: DesktopMessage) {
    if (this.observe(message.generation)) this.handlers.receive(message.line);
  }

  exit(info: ExitInfo) {
    if (info.generation !== undefined && !this.observe(info.generation)) return;
    if (info.generation === undefined) this.pending.rejectAll("The mash backend stopped.");
    else this.pending.retireBelow(info.generation + 1, "The mash backend stopped.");
    this.handlers.exited(info);
  }

  async start() {
    this.observe(await this.invoke<number>("backend_start"));
  }

  async send(line: string): Promise<number> {
    const generation = await this.invoke<number>("backend_send", { line });
    this.observe(generation);
    return generation;
  }

  async restart(): Promise<number> {
    let generation: number;
    try {
      generation = await this.invoke<number>("backend_restart");
    } catch (e) {
      // The shell stopped the old backend before it tried to start the new
      // one. No backend runs, so no call can get a response.
      this.pending.rejectAll("The mash backend did not start.");
      throw e;
    }
    this.observe(generation);
    return generation;
  }
}

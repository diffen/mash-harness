// Reports from the window to the app log (~/.mash/logs/mash.log).
// No runtime imports: backend.ts gives the reporter its sink, so `npm test`
// can test it.

export type Level = "error" | "warning" | "info";
export type Sink = (level: Level, text: string) => unknown;

// Return the message and the stack of an error. WebKit stacks do not include
// the message, Chromium stacks do.
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const head = `${error.name}: ${error.message}`;
    const stack = (error.stack ?? "").trim();
    if (!stack) return head;
    return stack.includes(error.message) ? stack : `${head}\n${stack}`;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

export interface ReporterOptions {
  // An identical report in this time is not written again.
  repeatMs?: number;
  // At most this number of reports in one minute. A render loop must not fill the log.
  perMinute?: number;
}

export class Reporter {
  private sink: Sink;
  private now: () => number;
  private repeatMs: number;
  private perMinute: number;
  private recent = new Map<string, number>();
  private written: number[] = [];
  private dropped = 0;

  constructor(sink: Sink, now: () => number = Date.now, options: ReporterOptions = {}) {
    this.sink = sink;
    this.now = now;
    this.repeatMs = options.repeatMs ?? 10_000;
    this.perMinute = options.perMinute ?? 30;
  }

  // Return true if the report goes to the sink.
  report(level: Level, text: string): boolean {
    const t = this.now();
    const last = this.recent.get(text);
    if (last !== undefined && t - last < this.repeatMs) return false;
    this.recent.set(text, t);
    if (this.recent.size > 200) {
      for (const [key, time] of this.recent) if (t - time >= this.repeatMs) this.recent.delete(key);
    }
    this.written = this.written.filter((time) => t - time < 60_000);
    if (this.written.length >= this.perMinute) {
      this.dropped++;
      return false;
    }
    if (this.dropped) {
      this.emit("warning", `The window did not log ${this.dropped} more reports, because it sent too many in one minute.`);
      this.dropped = 0;
    }
    this.written.push(t);
    this.emit(level, text);
    return true;
  }

  private emit(level: Level, text: string) {
    try {
      // A log failure must not cause a new report.
      Promise.resolve(this.sink(level, text)).catch(() => undefined);
    } catch {
      // Ignore.
    }
  }
}

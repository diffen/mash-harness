// Calls that wait for a JSON-RPC response. No runtime imports, so `npm test`
// can run it in Node.
//
// The desktop shell gives each `mash serve` process a generation number. Each
// accepted send returns the generation that got the line. When a backend stops
// or a restart replaces it, the calls that went to it can get no response, so
// they are rejected.

/**
 * The backend replied with an error. The request is complete: for example, a
 * start that gets this error did not create a conversation. A plain `Error`
 * means that no reply came, so the result of the request is unknown.
 */
export class BackendReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendReplyError";
  }
}

interface Call {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  // Unknown until the send completes.
  generation?: number;
}

export class PendingCalls {
  private calls = new Map<number, Call>();
  // Calls to a generation lower than this get no response.
  private floor = 0;

  add(id: number, resolve: (value: any) => void, reject: (error: Error) => void) {
    this.calls.set(id, { resolve, reject });
  }

  get size() {
    return this.calls.size;
  }

  /** The send of a call completed. `generation` is undefined if the transport has none. */
  sent(id: number, generation: number | undefined) {
    const call = this.calls.get(id);
    if (!call || generation === undefined) return;
    if (generation < this.floor) this.fail(id, new Error("The mash backend stopped."));
    else call.generation = generation;
  }

  /**
   * No response can come for a call: its send failed, or its backend stopped.
   * Return false if no call waits for this ID.
   */
  fail(id: number, error: Error): boolean {
    const call = this.calls.get(id);
    if (!call) return false;
    this.calls.delete(id);
    call.reject(error);
    return true;
  }

  /** Give a response to its call. Return false if no call waits for this ID. */
  settle(id: number, error: string | undefined, result: unknown): boolean {
    const call = this.calls.get(id);
    if (!call) return false;
    this.calls.delete(id);
    if (error !== undefined) call.reject(new BackendReplyError(error));
    else call.resolve(result);
    return true;
  }

  /**
   * Reject the calls that went to a generation lower than `generation`. Calls
   * whose send has not completed are checked when it completes.
   */
  retireBelow(generation: number, message: string) {
    this.floor = Math.max(this.floor, generation);
    for (const [id, call] of [...this.calls]) {
      if (call.generation !== undefined && call.generation < this.floor) this.fail(id, new Error(message));
    }
  }

  /** Reject all calls. For a transport without generations. */
  rejectAll(message: string) {
    for (const id of [...this.calls.keys()]) this.fail(id, new Error(message));
  }
}

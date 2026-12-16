import { inputRequestKey } from "./attention.ts";
import type { WorkerStatus } from "./types";

// Each worker has at most one pending request. Track its alert before waiting
// for the chime, so a prompt that closes during that wait cannot appear later.
export class PromptAlerts {
  private active = new Map<string, { key: string; id: number }>();

  track(conversation: string, key: string, id: number) {
    this.active.set(conversation, { key, id });
  }

  current(conversation: string, id: number) {
    return this.active.get(conversation)?.id === id;
  }

  closeObsolete(workers: Record<string, WorkerStatus>, remove: (id: number) => void) {
    for (const [conversation, alert] of this.active) {
      const request = workers[conversation]?.pending_request;
      if (request && inputRequestKey(conversation, request) === alert.key) continue;
      this.active.delete(conversation);
      remove(alert.id);
    }
  }
}

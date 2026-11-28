// Decide when a task needs the user. Pure functions: notifications.ts shows
// the notices, and `npm test` tests these rules.

import type { RequestEvent, Role, Summary, WorkerStatus } from "./types";

export interface Notice {
  conversation: string;
  // Each key is shown one time.
  key: string;
  title: string;
  body: string;
  // A prompt or a stop needs an action. A completed task does not.
  urgent: boolean;
}

export interface Snapshot {
  summaries: Record<string, Summary>;
  workers: Record<string, WorkerStatus>;
}

export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

const roleName = (role: Role | undefined) => (role === "reviewer" ? "Reviewer" : "Implementer");

function taskLine(summary: Summary | undefined) {
  return summary ? `Task: ${clip(summary.task, 90)}` : "";
}

function join(...lines: string[]) {
  return lines.filter(Boolean).join("\n");
}

// The value after "Name: " in the first permission line, for example the action.
function field(lines: string[], name: string): string {
  for (const line of (lines[0] ?? "").split("\n")) {
    if (line.startsWith(`${name}: `)) return line.slice(name.length + 2);
  }
  return "";
}

export function requestNotice(conversation: string, summary: Summary | undefined, request: RequestEvent): Notice {
  const key = `request:${conversation}:${request.id}`;
  const base = { conversation, key, urgent: true };
  switch (request.kind) {
    case "permission": {
      const tool = field(request.lines, "Tool");
      const action = field(request.lines, "Action");
      const what = clip([tool, action].filter(Boolean).join(": "), 120);
      return { ...base, title: `${roleName(request.role)} asks for permission`, body: join(what, taskLine(summary)) };
    }
    case "questions": {
      const count = request.items.length;
      const title = count > 1 ? `${roleName(request.role)} asks ${count} questions` : `${roleName(request.role)} asks a question`;
      const first = request.items[0]?.text || request.message;
      return { ...base, title, body: join(clip(first ?? "", 120), taskLine(summary)) };
    }
    default:
      return { ...base, title: "Mash needs a decision", body: join(clip(request.prompt, 120), taskLine(summary)) };
  }
}

export function completedNotice(conversation: string, summary: Summary): Notice {
  const withBlockers = summary.completion_reason === "user_accepted_with_blockers";
  return {
    conversation,
    key: `complete:${conversation}`,
    title: withBlockers ? "Task ended with blockers" : "Task complete",
    body: join(withBlockers ? "You accepted the result with blockers." : "The reviewer reported no blockers.", taskLine(summary)),
    urgent: false,
  };
}

export function stoppedNotice(conversation: string, summary: Summary, stop: number): Notice {
  if (summary.chat) {
    // A chat turn ends after each reply. The chat waits for the next message.
    const replied = summary.last_chat_outcome === "replied";
    return {
      conversation,
      key: `stopped:${conversation}:${stop}`,
      title: replied ? "Reply ready" : "The chat turn stopped",
      body: join(replied ? "The implementer replied." : "The reply is not complete.", `Chat: ${clip(summary.task, 90)}`),
      urgent: !replied,
    };
  }
  const reason = summary.pending_review_limit_decision
    ? "The review limit is reached. Select how to continue."
    : "The turns stopped. Open the task to continue.";
  return { conversation, key: `stopped:${conversation}:${stop}`, title: "A task waits for you", body: join(reason, taskLine(summary)), urgent: true };
}

export interface InputRequest {
  conversation: string;
  request: RequestEvent;
}

export function completionKey(summary: Summary): string {
  return `${summary.id}:${summary.turn_number}:${summary.review_count}:${summary.updated_at}`;
}

export function inputRequestKey(conversation: string, request: RequestEvent): string {
  return `request:${conversation}:${request.id}`;
}

// True when a desktop notification should include the system alert sound.
// Prompt notices omit it when the app input chime played, so that the two
// sounds do not play together.
export function playsSystemSound(notice: Notice, inputChimePlayed: boolean): boolean {
  return notice.urgent && !(notice.key.startsWith("request:") && inputChimePlayed);
}

// Compare two states. Return the notices to show now, the tasks whose turns
// stopped, the tasks that just became complete, and the new user-input
// requests. A stop is only a candidate: the completion or a new prompt can
// arrive a moment later, so the caller checks it again after a delay.
export function detect(prev: Snapshot, next: Snapshot): { notices: Notice[]; stopped: string[]; completed: Summary[]; inputRequests: InputRequest[] } {
  const notices: Notice[] = [];
  const stopped: string[] = [];
  const completed: Summary[] = [];
  const inputRequests: InputRequest[] = [];
  for (const [id, worker] of Object.entries(next.workers)) {
    const before = prev.workers[id];
    const request = worker.pending_request;
    if (request && request.id !== before?.pending_request?.id) {
      notices.push(requestNotice(id, next.summaries[id], request));
      inputRequests.push({ conversation: id, request });
    }
    if (before?.busy && !worker.busy && !request) stopped.push(id);
  }
  for (const [id, summary] of Object.entries(next.summaries)) {
    const before = prev.summaries[id];
    // Only a change in this window. Tasks that were complete before do not notify.
    if (before && before.status !== "completed" && summary.status === "completed") {
      notices.push(completedNotice(id, summary));
      completed.push(summary);
    }
  }
  return { notices, stopped, completed, inputRequests };
}

// True if the task still waits for the user after its turns stopped.
export function stillStopped(snapshot: Snapshot, id: string): boolean {
  const worker = snapshot.workers[id];
  const summary = snapshot.summaries[id];
  return !!summary && summary.incomplete && !worker?.busy && !worker?.pending_request;
}

export function waitingCount(workers: Record<string, WorkerStatus>): number {
  return Object.values(workers).filter((w) => w.pending_request).length;
}

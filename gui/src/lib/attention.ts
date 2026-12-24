// Decide when a conversation needs the user. Pure functions: notifications.ts shows
// the notices, and `npm test` tests these rules.

import { taskLabel } from "./attachments.ts";
import { panelName } from "./providers.ts";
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
  if (line.length <= max) return line;
  // Leave room for the ellipsis without splitting a character in the native notification.
  const end = new Intl.Segmenter().segment(line).containing(max - 1)?.index ?? 0;
  return `${line.slice(0, end).trimEnd()}…`;
}

const roleName = (role: Role | undefined) => role && /^Agent[0-9]+$/.test(role) ? role : (role === "reviewer" ? "Reviewer" : "Implementer");

function conversationLine(summary: Summary | undefined) {
  return summary ? `${summary.mode === "brainstorm" ? "Brainstorm" : summary.chat ? "Chat" : "Task"}: ${clip(summary.name || taskLabel(summary.task), 90)}` : "";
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
  const speaker = "role" in request && summary?.panel ? panelName(summary.panel, request.role) : undefined;
  switch (request.kind) {
    case "permission": {
      const tool = field(request.lines, "Tool");
      const action = field(request.lines, "Action");
      const what = clip([tool, action].filter(Boolean).join(": "), 120);
      return { ...base, title: `${speaker ?? roleName(request.role)} asks for permission`, body: join(what, conversationLine(summary)) };
    }
    case "questions": {
      const count = request.items.length;
      const title = `${speaker ?? roleName(request.role)} asks ${count > 1 ? count + " questions" : "a question"}`;
      const first = request.items[0]?.text || request.message;
      return { ...base, title, body: join(clip(first ?? "", 120), conversationLine(summary)) };
    }
    default:
      return { ...base, title: "Mash needs a decision", body: join(clip(request.prompt, 120), conversationLine(summary)) };
  }
}

export function completedNotice(conversation: string, summary: Summary): Notice {
  const withBlockers = summary.completion_reason === "user_accepted_with_blockers";
  return {
    conversation,
    key: `complete:${conversation}`,
    title: withBlockers ? "Task ended with blockers" : "Task complete",
    body: join(withBlockers ? "You accepted the result with blockers." : "The reviewer reported no blockers.", conversationLine(summary)),
    urgent: false,
  };
}

export function stoppedNotice(conversation: string, summary: Summary, stop: number): Notice {
  if (summary.chat) {
    // A chat turn ends after each reply. The chat waits for the next message.
    const replied = !summary.chat_running && summary.last_chat_outcome === "replied";
    return {
      conversation,
      key: `stopped:${conversation}:${stop}`,
      title: replied ? "Reply ready" : "The chat turn stopped",
      body: join(replied ? "The implementer replied." : "The reply is not complete.", conversationLine(summary)),
      urgent: !replied,
    };
  }
  const reason = summary.pending_review_limit_decision
    ? "The review limit is reached. Select how to continue."
    : "The turns stopped. Open the task to continue.";
  return { conversation, key: `stopped:${conversation}:${stop}`, title: "A task waits for you", body: join(reason, conversationLine(summary)), urgent: true };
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

function taskTurnStopped(before: Summary | undefined, after: Summary | undefined): boolean {
  if (!before || !after || after.chat || !after.incomplete) return false;
  if (before.status !== "interrupted" && after.status === "interrupted") return true;
  if (!before.pending_review_limit_decision && after.pending_review_limit_decision) return true;
  if (before.turn_phase === "finalizing" && after.turn_phase === "accepted") return true;
  return (
    (!before.resume_error?.implementer && !!after.resume_error?.implementer) ||
    (!before.resume_error?.reviewer && !!after.resume_error?.reviewer)
  );
}

function chatTurnEnded(before: Summary | undefined, after: Summary | undefined): boolean {
  if (!after?.chat || after.chat_running || after.last_chat_outcome === null) return false;
  if (before?.chat_running) return true;
  return before !== undefined && after.chat_turn_count > before.chat_turn_count;
}

function pendingStopCancelled(before: Summary | undefined, after: Summary | undefined, worker: WorkerStatus | undefined): boolean {
  if (!after || !after.incomplete || worker?.pending_request) return true;
  if (before && before.chat !== after.chat) return true;
  if (after.chat) {
    return !before?.chat_running && after.chat_running;
  }
  if (after.status === "interrupted") return false;
  return (
    (before?.status === "interrupted" && after.status === "in_progress") ||
    (!!before?.pending_review_limit_decision && !after.pending_review_limit_decision) ||
    (before?.turn_phase === "accepted" && after.turn_phase === "running")
  );
}

// Compare two states. Return the notices to show now, the conversations whose turns
// stopped, the tasks that just became complete, the new user-input requests,
// and stop events that still wait for a busy worker to finish cleanup. A stop
// is only a candidate: the completion or a new prompt can arrive a moment
// later, so the caller checks it again after a delay.
export function detect(
  prev: Snapshot,
  next: Snapshot,
  prevPending: ReadonlySet<string> = new Set(),
): { notices: Notice[]; stopped: string[]; completed: Summary[]; inputRequests: InputRequest[]; pendingStops: Set<string> } {
  const notices: Notice[] = [];
  const stopped: string[] = [];
  const completed: Summary[] = [];
  const inputRequests: InputRequest[] = [];
  const pendingStops = new Set<string>();
  for (const id of prevPending) {
    const summary = next.summaries[id];
    const before = prev.summaries[id];
    const worker = next.workers[id];
    if (pendingStopCancelled(before, summary, worker)) {
      continue;
    }
    if (!worker?.busy) {
      if (stillStopped(next, id) && !stopped.includes(id)) {
        stopped.push(id);
      }
    } else {
      pendingStops.add(id);
    }
  }
  for (const [id, worker] of Object.entries(next.workers)) {
    const before = prev.workers[id];
    const request = worker.pending_request;
    if (request && request.id !== before?.pending_request?.id) {
      notices.push(requestNotice(id, next.summaries[id], request));
      inputRequests.push({ conversation: id, request });
    }
    const nextSummary = next.summaries[id];
    if (
      before?.busy &&
      !worker.busy &&
      !request &&
      nextSummary &&
      nextSummary.incomplete &&
      ((!nextSummary.chat && nextSummary.status === "in_progress" && nextSummary.turn_phase === "running") ||
        (nextSummary.chat && nextSummary.chat_running))
    ) {
      pendingStops.delete(id);
      if (!stopped.includes(id)) stopped.push(id);
    }
  }
  for (const [id, summary] of Object.entries(next.summaries)) {
    const before = prev.summaries[id];
    const panel = summary.panel_status ?? summary.panel;
    if (panel) {
      const previousPanel = before?.panel_status ?? before?.panel;
      const failed = panel.reason.endsWith("needs attention");
      if (
        previousPanel?.phase === "running" &&
        !next.workers[id]?.pending_request &&
        ((panel.phase === "idle" &&
          ["Everyone passed", "Round limit reached", "Request served"].includes(panel.reason)) ||
          failed)
      ) {
        notices.push({
          conversation: id,
          key: `panel:${id}:${panel.run}:${failed ? panel.revision : "end"}`,
          title: failed ? panel.reason : "Brainstorm finished",
          body: join(panel.reason, conversationLine(summary)),
          urgent: failed,
        });
      }
      continue;
    }
    // Only a change in this window. Tasks that were complete before do not notify.
    if (before && before.status !== "completed" && summary.status === "completed") {
      notices.push(completedNotice(id, summary));
      completed.push(summary);
      pendingStops.delete(id);
    }
    if ((chatTurnEnded(before, summary) || taskTurnStopped(before, summary)) && !next.workers[id]?.pending_request && !stopped.includes(id)) {
      if (next.workers[id]?.busy) {
        pendingStops.add(id);
      } else {
        pendingStops.delete(id);
        stopped.push(id);
      }
    }
  }
  return { notices, stopped, completed, inputRequests, pendingStops };
}

// True if the conversation still waits for the user after its turns stopped.
export function stillStopped(snapshot: Snapshot, id: string): boolean {
  const worker = snapshot.workers[id];
  const summary = snapshot.summaries[id];
  if (!summary || !summary.incomplete || worker?.busy || worker?.pending_request) return false;
  if (summary.chat) {
    if (summary.chat_running) return true;
    return summary.chat_turn_count > 0 && summary.last_chat_outcome !== null;
  }
  return true;
}

export function waitingCount(workers: Record<string, WorkerStatus>): number {
  return Object.values(workers).filter((w) => w.pending_request).length;
}

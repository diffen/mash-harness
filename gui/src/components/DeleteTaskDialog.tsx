import { useState } from "react";
import { call } from "../lib/backend";
import type { Summary } from "../lib/types";
import { useStore } from "../store";
import { forgetAllDrafts } from "../lib/composer";
import { Button, Modal } from "./ui";

// Wait until the worker of a conversation stops, at most `ms` milliseconds.
async function workerStopped(id: string, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!useStore.getState().workers[id]?.alive) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

export function DeleteTaskDialog({ summary, onClose }: { summary: Summary; onClose: () => void }) {
  // An idle worker stops before the deletion. A chat keeps its worker after each reply.
  const busy = useStore((s) => s.workers[summary.id]?.busy);
  const [deleting, setDeleting] = useState(false);
  const what = summary.chat ? "chat" : "task";

  const deleteTask = async () => {
    setDeleting(true);
    const { id, workspace } = summary;
    const { forgetConversationOutputMode, refreshConversations, select, setToast } = useStore.getState();
    try {
      if (useStore.getState().workers[id]?.alive) {
        await call("conversation.close", { id });
        if (!(await workerStopped(id))) throw new Error("The conversation worker did not stop. Try again.");
      }
      await call("conversation.delete", { id });
      forgetAllDrafts(id);
      forgetConversationOutputMode(id);
      if (useStore.getState().selection?.conversation === id) {
        select({ project: workspace, conversation: null });
      }
      onClose();
      await refreshConversations(workspace);
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal open onOpenChange={(open) => { if (!open && !deleting) onClose(); }} title={`Delete this ${what}?`}>
      <p className="mb-2 text-[13px] text-muted">Mash deletes the saved conversation and its logs in the project. Project files that the agents changed stay.</p>
      <p className="mb-2 line-clamp-4 break-words text-[13px]" title={summary.task}>{summary.task}</p>
      <p className="mb-4 break-all font-mono text-[11px] text-faint">{summary.directory}</p>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={deleting}>Keep {what}</Button>
        <Button variant="danger" onClick={deleteTask} disabled={deleting || busy} title={busy ? "Stop the turn first." : undefined}>
          Delete {what}
        </Button>
      </div>
    </Modal>
  );
}

import { useContext } from "react";
import { MessageCircleQuestion } from "lucide-react";
import type { ReferenceQaHistory, ReferenceQaItem } from "../lib/timelineView";
import { Button, Modal, RoleMark, TurnNumbers } from "./ui";

function statusLabel(item: ReferenceQaItem): string | null {
  if (item.status === "answered") return null;
  if (item.status === "declined") return "Declined";
  if (item.status === "pending") {
    return item.statusDetail === "waiting_confirmation" ? "Waiting for confirmation" : "Waiting for your answer";
  }
  if (item.statusDetail === "stopped_confirmation") return "Stopped before confirmation";
  if (item.statusDetail === "stopped_answer") return "Stopped before answer";
  return "Cancelled";
}

function useTurnBadge(item: ReferenceQaItem): string | null {
  const numbers = useContext(TurnNumbers);
  if (item.chatTurnNumber != null) return `Turn ${numbers.chat(item.chatTurnNumber)}`;
  if (item.turnNumber != null) return `Turn ${numbers.task(item.turnNumber)}`;
  return null;
}

function QaDialogCard({ item, onJump }: { item: ReferenceQaItem; onJump?: (anchor: string) => void }) {
  const status = statusLabel(item);
  const turn = useTurnBadge(item);
  return (
    <div className="rounded-lg border border-line bg-panel px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
        {item.role ? (
          <RoleMark role={item.role} className="text-[12px]" />
        ) : (
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <MessageCircleQuestion size={13} className="text-muted" aria-hidden />
            Mash decision
          </span>
        )}
        {turn && <span className="font-mono text-faint">· {turn}</span>}
        {item.source === "terminal" && <span className="text-faint">· Recorded in terminal</span>}
        {status && <span className="rounded-full bg-wait-soft px-2 py-0.5 text-[11px] font-medium text-wait">{status}</span>}
        {item.anchor && onJump && (
          <button
            type="button"
            className="ml-auto text-[12px] font-medium text-impl hover:underline"
            onClick={() => onJump(item.anchor!)}
          >
            Jump to turn
          </button>
        )}
      </div>

      {item.message && <p className="mb-2 whitespace-pre-wrap text-[13px] text-muted">{item.message}</p>}

      <div className="divide-y divide-line">
        {item.items.map((pair, idx) => (
          <div key={idx} className={idx === 0 ? "pb-2 last:pb-0" : "py-2 last:pb-0"}>
            {pair.header && <p className="mb-0.5 text-[11px] font-medium text-muted">{pair.header}</p>}
            <p className="whitespace-pre-wrap break-words text-[13px] text-ink">{pair.question}</p>
            {pair.answer !== null && (
              <div className="mt-1.5 flex items-start gap-2 text-[13px]">
                <span className="shrink-0 rounded bg-user-soft px-1.5 py-0.5 text-[11px] font-medium text-user">Your answer</span>
                <span className="min-w-0 whitespace-pre-wrap break-words font-medium text-ink">{pair.answer || "(empty)"}</span>
              </div>
            )}
          </div>
        ))}
      </div>

      {item.combinedAnswer !== null && (
        <div className="mt-2 flex items-start gap-2 border-t border-line pt-2 text-[13px]">
          <span className="shrink-0 rounded bg-user-soft px-1.5 py-0.5 text-[11px] font-medium text-user">Your answer</span>
          <span className="min-w-0 whitespace-pre-wrap break-words font-medium text-ink">{item.combinedAnswer || "(empty)"}</span>
        </div>
      )}
    </div>
  );
}

export function QaHistoryDialog({
  open,
  onOpenChange,
  history,
  onJump,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  history: ReferenceQaHistory;
  onJump: (anchor: string) => void;
}) {
  const handleJump = (anchor: string) => {
    onOpenChange(false);
    onJump(anchor);
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Questions and answers" wide>
      <p className="mb-3 text-[13px] text-muted">
        {history.totalCount === 1
          ? "1 recorded exchange in this conversation."
          : `${history.totalCount} recorded exchanges in this conversation.`}
      </p>

      <div className="flex flex-col gap-3">
        {history.ordered.map((item) => (
          <QaDialogCard key={item.id} item={item} onJump={handleJump} />
        ))}

        {history.decisionsSeparate.length > 0 && (
          <div className="mt-2 flex flex-col gap-3 border-t border-line pt-3">
            <h3 className="text-[13px] font-bold text-ink">Mash decisions</h3>
            {history.decisionsSeparate.map((item) => (
              <QaDialogCard key={item.id} item={item} onJump={handleJump} />
            ))}
          </div>
        )}
      </div>

      <div className="mt-4 flex justify-end">
        <Button onClick={() => onOpenChange(false)}>Close</Button>
      </div>
    </Modal>
  );
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copy, FolderOpen, RefreshCw } from "lucide-react";
import { desktop, readLogs, revealLogs, type LogTail } from "../lib/backend";
import { Button, Modal } from "./ui";

// Lines that show a problem: errors, tracebacks, panics, and abnormal stops.
const PROBLEM = /\] error: |Traceback|Error:|Panic:|Fatal Python error|with signal|with exit code [1-9]|did not quit normally|did not stop|Cannot /;

export function LogsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [tail, setTail] = useState<LogTail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const pre = useRef<HTMLPreElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setTail(await readLogs(1000));
    } catch (e) {
      setError((e as Error).message ?? String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && desktop) load();
    if (!open) setCopied(false);
  }, [open, load]);

  // Show the newest lines first.
  useLayoutEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [tail]);

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Logs" wide>
      {!desktop ? (
        <p className="text-[13px] text-muted">
          Only the desktop app keeps a log file. In a browser, the backend output goes to the terminal that runs{" "}
          <code className="font-mono text-[12px]">npm run dev</code>, and window errors go to the browser console.
        </p>
      ) : (
        <>
          <p className="mb-3 text-[13px] text-muted">
            The app writes app starts and quits, backend and worker output, and errors to{" "}
            <code className="break-all font-mono text-[12px] text-ink">{tail?.path ?? "~/.mash/logs/mash.log"}</code>. The newest
            lines are at the bottom.
          </p>
          {error && <p className="mb-3 text-[13px] text-block">{error}</p>}
          <pre
            ref={pre}
            tabIndex={0}
            aria-label="Log lines"
            className="mb-4 h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-sunk p-3 font-mono text-[11px] leading-normal"
          >
            {tail === null
              ? loading
                ? "Reading the log..."
                : ""
              : tail.text
                ? tail.text.split("\n").map((line, i) => (
                    <span key={i} className={PROBLEM.test(line) ? "text-block" : undefined}>
                      {line}
                      {"\n"}
                    </span>
                  ))
                : "The log is empty."}
          </pre>
          <div className="flex flex-wrap gap-2">
            <Button disabled={loading} onClick={load}>
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} /> Refresh
            </Button>
            <Button
              disabled={!tail?.text}
              onClick={() =>
                navigator.clipboard.writeText(tail?.text ?? "").then(
                  () => setCopied(true),
                  () => setError("Cannot copy to the clipboard."),
                )
              }
            >
              <Copy size={14} /> {copied ? "Copied" : "Copy"}
            </Button>
            <Button onClick={() => revealLogs().catch((e) => setError((e as Error).message ?? String(e)))}>
              <FolderOpen size={14} /> Show in Finder
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}

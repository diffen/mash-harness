import { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { providerReady, sortProvidersForDisplay } from "../lib/providers";
import { useStore } from "../store";
import { Button, Modal } from "./ui";
import { UsageSummary } from "./UsageSummary";

export function ProvidersDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const connected = useStore((s) => s.connected);
  const providers = useStore((s) => s.providers);
  const byProvider = useStore((s) => s.providerUsage.byProvider);
  const loadingByProvider = useStore((s) => s.providerUsage.loading);
  const allLoading = useStore((s) => s.providerUsage.allLoading);
  const usageError = useStore((s) => s.providerUsage.allError);
  const probe = useStore((s) => s.probeProviders);
  const fetchUsage = useStore((s) => s.fetchProviderUsage);
  const [checking, setChecking] = useState(false);

  // Read provider usage only when the dialog opens, not at app startup.
  useEffect(() => {
    if (!open || !connected) return;
    fetchUsage().catch(() => undefined);
  }, [open, connected, fetchUsage]);

  const sortedProviders = useMemo(() => sortProvidersForDisplay(providers ?? []), [providers]);
  const busy = checking || allLoading;
  const hasAnyUsage = Object.keys(byProvider).length > 0;

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Providers" wide>
      <p className="mb-3 text-[13px] text-muted">
        Mash uses the provider command-line tools that are installed and signed in on this computer.
      </p>
      {usageError && (
        <p className="mb-3 rounded-md border border-line bg-wait-soft px-3 py-2 text-[12px] text-wait">
          Cannot read provider usage: {usageError}
        </p>
      )}
      <ul className="mb-4 divide-y divide-line rounded-lg border border-line">
        {sortedProviders.map((p) => {
          const usage = byProvider[p.provider];
          const providerLoading = allLoading || !!loadingByProvider[p.provider];
          const ready = providerReady(p);
          return (
            <li key={p.provider} className="flex items-start gap-3 px-3 py-2.5">
              <span
                className={`mt-[6px] h-2 w-2 shrink-0 rounded-full ${ready ? "bg-pass" : p.available ? "bg-wait" : "bg-line"}`}
                aria-hidden
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-bold">{p.provider}</span>
                  <span className="text-[12px] text-muted">{ready ? "Available" : p.available ? "Update required" : "Not installed"}</span>
                  {p.available && usage?.plan && (
                    <span className="rounded-full bg-sunk px-2 py-0.5 text-[11px] font-medium text-muted">
                      {usage.plan}
                    </span>
                  )}
                </div>
                <p className="break-words font-mono text-[11px] text-faint">{p.command}</p>
                <p className="break-words text-[12px] text-muted">{p.detail}</p>
                {p.available && <UsageSummary provider={p.provider} usage={usage} loading={providerLoading} />}
              </div>
            </li>
          );
        })}
        {!providers && <li className="px-3 py-3 text-muted">Checking providers...</li>}
      </ul>
      <div className="flex items-center gap-3">
        <Button
          disabled={busy}
          onClick={async () => {
            setChecking(true);
            try {
              await Promise.all([probe().catch(() => undefined), fetchUsage().catch(() => undefined)]);
            } finally {
              setChecking(false);
            }
          }}
        >
          <RefreshCw size={14} className={busy ? "animate-spin" : ""} /> Check again
        </Button>
        {allLoading && hasAnyUsage && <span className="text-[12px] text-faint">Refreshing usage...</span>}
      </div>
    </Modal>
  );
}

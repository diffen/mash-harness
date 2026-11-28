import { RefreshCw } from "lucide-react";
import { clampPercent, formatPercent, formatReset, usageFallbackText, usageTone } from "../lib/providers";
import type { ProviderUsage } from "../lib/types";

function RefreshUsageButton({ provider, loading, onRefresh }: { provider: string; loading: boolean; onRefresh: () => void }) {
  return (
    <button
      type="button"
      onClick={onRefresh}
      disabled={loading}
      aria-label={`Refresh ${provider} usage`}
      title="Refresh usage"
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint hover:bg-sunk hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
    >
      <RefreshCw size={12} className={loading ? "animate-spin" : ""} aria-hidden />
    </button>
  );
}

export function UsageSummary({
  provider,
  usage,
  loading,
  error,
  compact = false,
  showPlan = false,
  onRefresh,
}: {
  provider: string;
  usage: ProviderUsage | undefined;
  loading: boolean;
  error?: string;
  compact?: boolean;
  showPlan?: boolean;
  onRefresh?: () => void;
}) {
  if (!usage) {
    if (error) {
      return (
        <div className={`${compact ? "" : "mt-1.5"} flex items-center justify-between gap-2 text-[12px] text-wait`}>
          <span className="min-w-0 break-words">Cannot read usage: {error}</span>
          {onRefresh && <RefreshUsageButton provider={provider} loading={loading} onRefresh={onRefresh} />}
        </div>
      );
    }
    if (!loading) return null;
    if (compact) {
      return (
        <div className="flex items-center gap-1.5 text-[12px] text-faint">
          <RefreshCw size={12} className="animate-spin" aria-hidden />
          <span>Checking usage...</span>
        </div>
      );
    }
    return <p className="mt-1.5 text-[12px] text-faint">Checking usage...</p>;
  }

  if (usage.status === "ok" && usage.windows.length > 0) {
    const limitReached = !!usage.detail && /limit reached/i.test(usage.detail);
    const showHeader = compact || (showPlan && !!usage.plan) || !!onRefresh;
    const gridClass = compact && usage.windows.length > 1 ? "grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2" : "space-y-1.5";
    return (
      <div className={`${compact ? "" : "mt-2"} space-y-1.5 rounded-md bg-sunk/70 px-2.5 py-2`}>
        {showHeader && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-muted">Usage</span>
              {showPlan && usage.plan && (
                <span className="rounded-full bg-panel px-2 py-0.5 text-[11px] font-medium text-muted">
                  {usage.plan}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {loading && <span className="text-[11px] text-faint">Refreshing...</span>}
              {onRefresh && <RefreshUsageButton provider={provider} loading={loading} onRefresh={onRefresh} />}
            </div>
          </div>
        )}
        <div className={gridClass}>
          {usage.windows.map((w, i) => {
            const tone = usageTone(w.used_percent);
            const pct = clampPercent(w.used_percent);
            const pctText = formatPercent(w.used_percent);
            const reset = formatReset(w);
            const barColor = tone === "high" ? "bg-block" : tone === "warn" ? "bg-wait" : "bg-pass";
            const pctColor = tone === "high" ? "text-block" : tone === "warn" ? "text-wait" : "text-ink";
            return (
              <div key={`${w.label}-${i}`} className="space-y-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[12px]">
                  <span className="text-ink">{w.label}</span>
                  <span className="flex flex-wrap items-baseline gap-1.5">
                    <span className={`font-mono font-medium ${pctColor}`}>{pctText} used</span>
                    {reset && <span className="text-[11px] text-faint">· {reset}</span>}
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-line"
                  role="progressbar"
                  aria-label={`${w.label} usage`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(pct)}
                >
                  <div className={`h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
        {usage.detail && (
          <p className={`pt-0.5 text-[11px] ${limitReached ? "font-medium text-block" : "text-muted"}`}>
            {usage.detail}
          </p>
        )}
        {error && <p className="pt-0.5 text-[11px] text-wait">Cannot refresh usage: {error}</p>}
      </div>
    );
  }

  const text = usageFallbackText(usage);
  const limitReached = usage.status === "ok" && /limit reached/i.test(text);
  const toneClass = limitReached
    ? "font-medium text-block"
    : usage.status === "error"
      ? "text-wait"
      : usage.status === "unsupported"
        ? "text-faint"
        : "text-muted";

  if (!compact) {
    return <p className={`mt-1.5 text-[12px] ${toneClass}`}>{text}</p>;
  }

  return (
    <div className="space-y-0.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[12px]">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {showPlan && usage.plan && (
            <span className="rounded-full bg-sunk px-2 py-0.5 text-[11px] font-medium text-muted">
              {usage.plan}
            </span>
          )}
          <span className={`min-w-0 break-words ${toneClass}`}>{text}</span>
        </div>
        {(loading || (onRefresh && usage.status !== "unsupported")) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {loading && <span className="text-[11px] text-faint">Refreshing...</span>}
            {onRefresh && usage.status !== "unsupported" && (
              <RefreshUsageButton provider={provider} loading={loading} onRefresh={onRefresh} />
            )}
          </div>
        )}
      </div>
      {error && <p className="text-[11px] text-wait">Cannot refresh usage: {error}</p>}
    </div>
  );
}

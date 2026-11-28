// Asynchronous, non-blocking per-provider usage tracking.
// No runtime imports, so `npm test` can run it in Node.

import type { ProviderUsage } from "./types";

export interface UsageSnapshot {
  byProvider: Record<string, ProviderUsage>;
  loading: Record<string, boolean>;
  errors: Record<string, string>;
  allLoading: boolean;
  allError: string | null;
}

export const EMPTY_USAGE: UsageSnapshot = {
  byProvider: {},
  loading: {},
  errors: {},
  allLoading: false,
  allError: null,
};

export interface FetchUsageOptions {
  // Start a new request even if one for the same provider is already in-flight.
  force?: boolean;
}

// Coordinates single-provider and all-provider usage fetches so that:
// - Providers load independently and never block each other.
// - Concurrent fetches for the same provider deduplicate while in-flight.
// - Stale responses from older requests or a previous backend never overwrite newer data.
export class UsageController {
  private nextSeq = 0;
  private resetSeq = 0;
  private allSeq = 0;
  private latestSeq: Record<string, number> = {};
  private inFlight = new Map<string, { seq: number; promise: Promise<ProviderUsage | null> }>();
  private write: (update: (current: UsageSnapshot) => UsageSnapshot) => void;
  private callUsage: (providers?: string[]) => Promise<ProviderUsage[]>;

  constructor(
    write: (update: (current: UsageSnapshot) => UsageSnapshot) => void,
    callUsage: (providers?: string[]) => Promise<ProviderUsage[]>,
  ) {
    this.write = write;
    this.callUsage = callUsage;
  }

  reset(): void {
    this.resetSeq = ++this.nextSeq;
    this.allSeq = this.resetSeq;
    this.latestSeq = {};
    this.inFlight.clear();
    this.write(() => EMPTY_USAGE);
  }

  fetchOne(provider: string, options?: FetchUsageOptions): Promise<ProviderUsage | null> {
    if (!options?.force) {
      const active = this.inFlight.get(provider);
      if (active && active.seq > this.resetSeq) return active.promise;
    }
    const seq = ++this.nextSeq;
    this.latestSeq[provider] = seq;
    this.write((s) => {
      const { [provider]: _err, ...errors } = s.errors;
      return {
        ...s,
        loading: { ...s.loading, [provider]: true },
        errors,
      };
    });

    const promise = (async (): Promise<ProviderUsage | null> => {
      try {
        const list = await this.callUsage([provider]);
        if (seq <= this.resetSeq || seq < (this.latestSeq[provider] ?? 0)) return null;
        const item = list.find((u) => u.provider === provider) ?? list[0] ?? null;
        this.write((s) => {
          const { [provider]: _err, ...errors } = s.errors;
          const { [provider]: _load, ...loading } = s.loading;
          return {
            ...s,
            byProvider: item ? { ...s.byProvider, [provider]: item } : s.byProvider,
            loading,
            errors,
          };
        });
        return item;
      } catch (e) {
        if (seq <= this.resetSeq || seq < (this.latestSeq[provider] ?? 0)) return null;
        const message = e instanceof Error ? e.message : String(e);
        this.write((s) => {
          const { [provider]: _load, ...loading } = s.loading;
          return {
            ...s,
            loading,
            errors: { ...s.errors, [provider]: message },
          };
        });
        return null;
      } finally {
        if (this.inFlight.get(provider)?.seq === seq) this.inFlight.delete(provider);
      }
    })();

    this.inFlight.set(provider, { seq, promise });
    return promise;
  }

  fetchAll(): Promise<ProviderUsage[] | null> {
    const seq = ++this.nextSeq;
    this.allSeq = seq;
    this.write((s) => ({ ...s, allLoading: true, allError: null }));

    return (async (): Promise<ProviderUsage[] | null> => {
      try {
        const list = await this.callUsage();
        if (seq <= this.resetSeq) return null;
        const isLatestAll = seq === this.allSeq;
        const accepted: ProviderUsage[] = [];
        for (const item of list) {
          if (seq < (this.latestSeq[item.provider] ?? 0)) continue;
          this.latestSeq[item.provider] = seq;
          accepted.push(item);
          const active = this.inFlight.get(item.provider);
          if (active && active.seq <= seq) this.inFlight.delete(item.provider);
        }
        if (!isLatestAll && accepted.length === 0) return null;
        this.write((s) => {
          const byProvider = { ...s.byProvider };
          const loading = { ...s.loading };
          const errors = { ...s.errors };
          for (const item of accepted) {
            byProvider[item.provider] = item;
            delete errors[item.provider];
            delete loading[item.provider];
          }
          return {
            ...s,
            byProvider,
            loading,
            errors,
            allLoading: isLatestAll ? false : s.allLoading,
            allError: isLatestAll ? null : s.allError,
          };
        });
        return isLatestAll ? list : null;
      } catch (e) {
        if (seq <= this.resetSeq || seq !== this.allSeq) return null;
        const message = e instanceof Error ? e.message : String(e);
        this.write((s) => ({ ...s, allLoading: false, allError: message }));
        return null;
      }
    })();
  }
}

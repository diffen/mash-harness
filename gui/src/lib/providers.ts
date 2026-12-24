// Provider picker options. No runtime imports, so `npm test` can run it in Node.
//
// Installed providers stay selectable even when permission relay requires an
// update (FR-2.4c, AC-40b, GUI-4). Task startup still blocks work until support
// is available.

import type { PanelState, ProbeResult, ProviderUsage, RoleChoice, UsageWindow } from "./types";

const providerNames = new Map([
  ["antigravity", "Antigravity"], ["claude", "Claude"], ["codex", "Codex"],
  ["grok", "Grok"], ["muse", "Muse"], ["opencode", "OpenCode"],
]);

export function providerLabel(choice: RoleChoice): string {
  if (!choice.provider) return "";
  const provider = providerNames.get(choice.provider) ?? choice.provider;
  return choice.model ? provider + " · " + choice.model : provider;
}

// Keep routing IDs and the shared transcript independent of the user's display labels.
export function panelModel(panel: PanelState, name: string, turnModel?: string) {
  const member = panel.members[name];
  return member?.choice.model || turnModel || member?.resolved_model;
}

export function panelName(panel: PanelState, name: string, turnModel?: string): string {
  const choice = panel.members[name]?.choice;
  if (!choice?.provider) return name === "User" ? "You" : name;
  return name + " · " + providerLabel({ ...choice, model: panelModel(panel, name, turnModel) || null });
}

export interface ProviderOption {
  value: string;
  label: string;
  disabled: boolean;
}

export function providerOption(p: ProbeResult): ProviderOption {
  const suffix = !p.available
    ? " (not installed)"
    : !p.relay
      ? p.update_required === false
        ? " (cannot start)"
        : " (update required)"
      : "";
  return {
    value: p.provider,
    label: `${p.provider}${suffix}`,
    disabled: !p.available,
  };
}

// True when the Providers dialog shows the provider as "Available".
export function providerReady(p: ProbeResult): boolean {
  return p.available && p.relay;
}

// Order for the Providers dialog: available providers first, then the others.
// Each group is in alphabetical order. Returns a new array.
export function sortProvidersForDisplay(providers: readonly ProbeResult[]): ProbeResult[] {
  return [...providers].sort(
    (a, b) => Number(providerReady(b)) - Number(providerReady(a)) || a.provider.localeCompare(b.provider, "en"),
  );
}

export function providerHint(providers: readonly ProbeResult[], selected: string | null): string | undefined {
  if (!selected) return undefined;
  const match = providers.find((p) => p.provider === selected);
  if (match && match.available && !match.relay) return match.detail;
  return undefined;
}

export type UsageTone = "normal" | "warn" | "high";

export function clampPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.max(0, Math.min(100, usedPercent));
}

export function formatPercent(usedPercent: number): string {
  if (!Number.isFinite(usedPercent)) return "0%";
  const rounded = Math.round(usedPercent * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export function usageTone(usedPercent: number): UsageTone {
  if (!Number.isFinite(usedPercent) || usedPercent < 75) return "normal";
  if (usedPercent < 90) return "warn";
  return "high";
}

export function formatReset(window: UsageWindow, nowMs: number = Date.now()): string | null {
  if (typeof window.resets_at === "number" && Number.isFinite(window.resets_at)) {
    const diffMs = window.resets_at * 1000 - nowMs;
    if (diffMs <= 0) return "resets soon";
    const totalMins = Math.ceil(diffMs / 60_000);
    if (totalMins < 60) return `resets in ${totalMins}m`;
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    if (hours < 24) return mins > 0 ? `resets in ${hours}h ${mins}m` : `resets in ${hours}h`;
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `resets in ${days}d ${remHours}h` : `resets in ${days}d`;
  }
  const text = window.resets_text?.trim();
  return text ? text : null;
}

export function usageFallbackText(usage: ProviderUsage): string {
  if (usage.detail?.trim()) return usage.detail.trim();
  switch (usage.status) {
    case "empty":
      return "No usage data yet for this window.";
    case "unsupported":
      return "Usage is not available through the CLI.";
    case "unavailable":
      return "Command not found.";
    case "error":
      return "Cannot read usage.";
    default:
      return "No usage data returned.";
  }
}

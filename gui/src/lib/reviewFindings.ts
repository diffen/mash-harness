import { followUps, type Entry } from "./merge.ts";
import { parseFindingLog, type ClosureText, type LogExcerpt, type ParsedLog, type ParsedReview, type ReplyText, type ReportText, type Severity } from "./reviewLog.ts";
import type { AcceptedLog, Reopening, Summary } from "./types";

type AcceptedTurn = Summary["accepted_turns"][number];
export type FindingFilter = "All" | "Blockers" | "Non-blocking" | "Repeated in task" | "Open";

export interface FindingSource extends AcceptedTurn {
  available: boolean;
  provider?: string;
  model?: string | null;
}

export interface FindingsWarning {
  source: FindingSource;
  message: string;
  line?: number;
  excerpt?: LogExcerpt;
}

export interface Review {
  number: number;
  source: FindingSource;
  log: ParsedReview | null;
  reports: Map<string, ReportText>;
  conflicts: Set<string>;
  openCountKnown: boolean;
}

type Report = ReportText & { kind: "report"; review: Review };
type Reply = ReplyText & { kind: "reply"; source: FindingSource; precedingReview: Review };
type Closure = ClosureText & { kind: "closure"; review: Review };
type Omission = { kind: "omission"; review: Review };
export type FindingEvent = Report | Reply | Closure | Omission;
type FindingState = "Open" | "Unknown" | "No longer listed" | NonNullable<ClosureText["disposition"]>;

export interface Finding {
  key: string;
  conversation: string;
  id: string;
  first: Report;
  latest: Report;
  initialSeverity: Severity;
  state: FindingState;
  hasPendingReply: boolean;
  reports: Report[];
  events: FindingEvent[];
}

export interface FindingsHistory {
  findings: Finding[];
  reviews: Review[];
  warnings: FindingsWarning[];
  followUps: ReturnType<typeof followUps>;
  counts: {
    findings: number;
    blockers: number;
    notes: number;
    repeated: number;
    reports: number;
    open: number | null;
    verified: number;
  };
}

export function findingLogKey({ turn_number, role }: AcceptedTurn) {
  return turn_number + ":" + role;
}

export function acceptedFindingTurnsKey(turns: AcceptedTurn[]) {
  return turns.map(findingLogKey).join(",");
}

export function findingsRelevantEntriesKey(entries: Entry[]) {
  return JSON.stringify(entries.flatMap((entry): unknown[] => {
    if (entry.type === "turn" && !entry.chat && !entry.restored && entry.provider) {
      return [[entry.number, entry.role, entry.provider, entry.model]];
    }
    if (entry.type === "reopen") return [[entry.number, entry.turn_number, entry.text]];
    return [];
  }));
}

function turnAttribution(entries: Entry[]) {
  const names = new Map<string, { provider: string; model: string | null } | null>();
  for (const entry of entries) {
    if (entry.type !== "turn" || entry.chat || entry.restored || !entry.provider) continue;
    const key = findingLogKey({ turn_number: entry.number, role: entry.role });
    const saved = names.get(key);
    if (saved === undefined) names.set(key, { provider: entry.provider, model: entry.model });
    else if (saved && (saved.provider !== entry.provider || saved.model !== entry.model)) names.set(key, null);
  }
  return names;
}

// The conversation view keeps this cache in memory while the store retains the view.
export function createFindingLogCache() {
  const parsedLogs = new Map<string, { text: string; parsed: ParsedLog }>();
  return (log: AcceptedLog) => {
    const key = findingLogKey(log);
    const saved = parsedLogs.get(key);
    if (saved?.text === log.text) return saved.parsed;
    const parsed = parseFindingLog(log.role, log.text);
    parsedLogs.set(key, { text: log.text, parsed });
    return parsed;
  };
}

function byId<T extends { id: string }>(entries: T[]) {
  const index = new Map<string, T[]>();
  for (const entry of entries) {
    const bucket = index.get(entry.id);
    if (bucket) bucket.push(entry);
    else index.set(entry.id, [entry]);
  }
  return index;
}

export function buildFindingsHistory(
  conversation: string,
  acceptedTurns: AcceptedTurn[],
  logs: AcceptedLog[],
  entries: Entry[] = [],
  reopenings: Reopening[] = [],
  parse = (log: AcceptedLog) => parseFindingLog(log.role, log.text),
): FindingsHistory {
  const logMap = new Map(logs.map((log) => [findingLogKey(log), log]));
  const keys = new Map(acceptedTurns.map((turn) => [findingLogKey(turn), turn]));
  for (const [key, log] of logMap) keys.set(key, log);
  const ordered = [...keys.values()].sort((a, b) => a.turn_number - b.turn_number || a.role.localeCompare(b.role));
  const attribution = turnAttribution(entries);
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const reviews: Review[] = [];
  const warnings: FindingsWarning[] = [];
  let open = new Map<string, Finding>();
  let priorReview: Review | undefined;

  for (const turn of ordered) {
    const key = findingLogKey(turn);
    const log = logMap.get(key);
    const source: FindingSource = { turn_number: turn.turn_number, role: turn.role, available: !!log?.text.trim(), ...attribution.get(key) };
    const warn = (message: string, excerpt?: LogExcerpt) => warnings.push({ source, message, line: excerpt?.line, excerpt });
    const parsed = source.available && log ? parse(log) : null;
    if (!parsed) warn("Accepted log text unavailable");
    else for (const warning of parsed.warnings) warnings.push({ source, ...warning });

    if (source.role === "implementer") {
      if (parsed?.role !== "implementer") continue;
      const replies = byId(parsed.replies);
      for (const [id, items] of replies) {
        const finding = open.get(id);
        if (items.length > 1) {
          for (const item of items) warn("Ambiguous replies for " + id, item);
        } else if (!finding || !priorReview) {
          warn("Unmatched reply for " + id, items[0]);
        } else {
          finding.events.push({ ...items[0], kind: "reply", source, precedingReview: priorReview });
          if (items[0].valid) finding.hasPendingReply = true;
        }
      }
      if (parsed.structured || (parsed.explicitNone && priorReview?.log?.hasClosureSection)) {
        for (const id of open.keys()) {
          if (!replies.has(id)) warn("Missing reply for " + id);
        }
      }
      continue;
    }

    const reviewLog = parsed?.role === "reviewer" ? parsed : null;
    const reportGroups = byId(reviewLog?.reports ?? []);
    const closureGroups = byId(reviewLog?.closures ?? []);
    const review: Review = {
      number: reviews.length + 1, source, log: reviewLog,
      reports: new Map(), conflicts: new Set(), openCountKnown: false,
    };
    reviews.push(review);
    for (const [id, reports] of reportGroups) {
      if (reports.length > 1 || closureGroups.has(id)) review.conflicts.add(id);
      else review.reports.set(id, reports[0]);
    }
    for (const [id, closures] of closureGroups) {
      if (closures.length > 1 || !open.has(id)) review.conflicts.add(id);
    }
    for (const id of review.conflicts) {
      for (const entry of [...(reportGroups.get(id) ?? []), ...(closureGroups.get(id) ?? [])]) {
        warn("Conflicting review entries for " + id, entry);
      }
    }
    review.openCountKnown = !!reviewLog?.openReadable.every(Boolean) &&
      [...reportGroups.keys()].every((id) => !review.conflicts.has(id));
    const canEstablishAbsence = !!reviewLog?.openReadable.every(Boolean);

    for (const [id, finding] of open) {
      if (review.reports.has(id)) continue;
      const claim = closureGroups.get(id)?.[0];
      finding.hasPendingReply = false;
      if (review.conflicts.has(id) || !canEstablishAbsence || (claim && !claim.disposition)) {
        finding.state = "Unknown";
        if (!canEstablishAbsence && claim && !review.conflicts.has(id)) {
          warn("Cannot confirm closure for " + id + " because an open list is unreadable", claim);
        }
      } else if (claim?.disposition) {
        finding.state = claim.disposition;
        finding.events.push({ ...claim, kind: "closure", review });
      } else if (reviewLog?.closureReadable) {
        finding.state = "No longer listed";
        finding.events.push({ kind: "omission", review });
        if (reviewLog.hasClosureSection) warn("Missing closure record for " + id);
      } else {
        finding.state = "Unknown";
      }
    }

    const nextOpen = new Map<string, Finding>();
    for (const [id, text] of review.reports) {
      const report: Report = { ...text, kind: "report", review };
      const previous = open.get(id);
      if (previous) {
        previous.latest = report;
        previous.hasPendingReply = false;
        previous.reports.push(report);
        previous.events.push(report);
        nextOpen.set(id, previous);
        continue;
      }
      if (seen.has(id)) warn("Possible ID reuse or gap for " + id + ". This report starts a separate history.", report);
      const finding: Finding = {
        key: id + ":" + source.turn_number, conversation, id, first: report, latest: report,
        initialSeverity: report.severity,
        state: "Open", hasPendingReply: false, reports: [report], events: [report],
      };
      findings.push(finding);
      nextOpen.set(id, finding);
    }
    for (const id of reportGroups.keys()) seen.add(id);
    for (const id of closureGroups.keys()) seen.add(id);
    open = nextOpen;
    priorReview = review;
  }

  const counts = {
    findings: findings.length,
    blockers: findings.filter((finding) => finding.initialSeverity === "Blocker").length,
    notes: findings.filter((finding) => finding.initialSeverity === "Non-blocking").length,
    repeated: findings.filter((finding) => finding.reports.length > 1).length,
    reports: findings.reduce((count, finding) => count + finding.reports.length, 0),
    open: priorReview?.log?.openReadable.some(Boolean) ? open.size : null,
    verified: findings.filter((finding) => finding.state === "Verified").length,
  };
  return { findings, reviews, warnings, followUps: followUps(entries, reopenings), counts };
}

export function findingStatus(finding: Finding, summary: Pick<Summary, "status" | "chat">) {
  if (!finding.hasPendingReply || finding.state !== "Open") return finding.state;
  return summary.status === "in_progress" && !summary.chat ? "Awaiting review" : "Open · Reply unreviewed";
}

export function filterFindings(findings: Finding[], review: Review | undefined, filter: FindingFilter) {
  return findings.filter((finding) => {
    const report = review && finding.reports.find((entry) => entry.review.number === review.number);
    if (review && !report) return false;
    const severity = report?.severity ?? finding.initialSeverity;
    switch (filter) {
      case "All": return true;
      case "Blockers": return severity === "Blocker";
      case "Non-blocking": return severity === "Non-blocking";
      case "Repeated in task": return finding.reports.length > 1;
      case "Open": return finding.state === "Open";
    }
  });
}

export function findingsSummary(history: FindingsHistory, loading: boolean) {
  if (loading) return "Loading accepted logs";
  const latest = history.reviews.at(-1);
  const count = history.counts;
  if (!count.findings && latest?.log && !latest.log.explicitNone) return "Could not identify findings";
  const partial = history.warnings.length > 0;
  if (partial && !count.findings) return "Incomplete history · Findings unknown";
  const open = count.open === null ? "Open unknown" : count.open + (latest?.openCountKnown ? " open" : " identified open");
  return [
    count.findings + (partial ? " identified findings" : " findings"),
    count.repeated + (partial ? " identified repeated" : " repeated"),
    open,
    partial ? "Incomplete history" : "",
  ].filter(Boolean).join(" · ");
}

export function logCardId(source: AcceptedTurn) {
  return "log-turn-" + source.turn_number + "-" + source.role;
}

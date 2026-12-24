import { Fragment, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChevronDown, ChevronRight, CornerDownRight, FileText } from "lucide-react";
import { filterFindings, findingStatus, findingsSummary, type Finding, type FindingEvent, type FindingFilter, type FindingsHistory, type FindingSource, type FindingsWarning, type Review } from "../lib/reviewFindings";
import type { Summary } from "../lib/types";
import { Button, Md, Select, TurnNumbers, roleName } from "./ui";

export interface FindingsSelection {
  filter: FindingFilter;
  reviewTurn: number | null;
  finding: string | null;
  expanded: ReadonlySet<string>;
}

type OpenSource = (source: FindingSource, opener: HTMLButtonElement) => void;

function sourceOf(event: FindingEvent) {
  return event.kind === "reply" ? event.source : event.review.source;
}

function eventKey(finding: Finding, event: FindingEvent) {
  return [finding.key, event.kind, sourceOf(event).turn_number].join(":");
}

function severityClass(severity: string) {
  return severity === "Blocker" ? "text-block" : "text-muted";
}

function preview(text: string, length = 155) {
  const flat = text.slice(0, length * 3).replace(/\s+/g, " ").trim();
  return flat.length > length ? flat.slice(0, length - 1) + "…" : flat;
}

function SourceButton({ source, onOpen, label = "Open source log" }: { source: FindingSource; onOpen: OpenSource; label?: string }) {
  const { task } = useContext(TurnNumbers);
  if (!source.available) return <span className="text-[12px] text-muted">Source log unavailable</span>;
  return (
    <Button
      aria-label={label + " for " + roleName(source.role).toLowerCase() + " turn " + task(source.turn_number)}
      className="px-2 py-0.5 text-[12px]"
      onClick={(event) => onOpen(source, event.currentTarget)}
    >
      <FileText size={12} aria-hidden /> {label}
    </Button>
  );
}

function turnLabel(source: FindingSource, number: number, review?: number) {
  return [
    roleName(source.role),
    "Turn " + number,
    review == null ? null : "Review " + review,
    [source.provider, source.model].filter(Boolean).join(" / "),
  ].filter(Boolean).join(" · ");
}

function TextDisclosure({ title, text, expanded, onToggle, workspace }: {
  title: string;
  text: string;
  expanded: boolean;
  onToggle: () => void;
  workspace: string;
}) {
  return (
    <>
      <Button className="px-2 py-0.5 text-[12px]" aria-expanded={expanded} onClick={onToggle}>
        {expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />} {title}
      </Button>
      {expanded && <div className="mt-2 min-w-0 rounded-md bg-sunk p-3"><Md text={text} workspace={workspace} hideImages /></div>}
    </>
  );
}

function ReviewNotes({ review, expanded, onToggle, workspace }: {
  review: Review;
  expanded: boolean;
  onToggle: () => void;
  workspace: string;
}) {
  const text = review.log?.notes;
  return (
    <div className="min-w-0 text-[13px]">
      <p className="font-medium">Notes for the whole review</p>
      {text && text !== "None" ? (
        <div className="mt-1 min-w-0">
          {!expanded && <p className="mb-2 break-words text-muted">{preview(text)}</p>}
          <TextDisclosure title="Read review notes" text={text} expanded={expanded} onToggle={onToggle} workspace={workspace} />
        </div>
      ) : <p className="text-muted">{review.log ? "No general notes supplied" : "Review notes unavailable"}</p>}
    </div>
  );
}

function FindingsWarnings({ history, loading, workspace, onOpen }: {
  history: FindingsHistory;
  loading: boolean;
  workspace: string;
  onOpen: OpenSource;
}) {
  const [expanded, setExpanded] = useState(false);
  const { task } = useContext(TurnNumbers);
  if (!history.warnings.length) return null;
  const turns = [...new Set(history.warnings.map((warning) => task(warning.source.turn_number)))];
  return (
    <details className="rounded-lg border border-line bg-sunk p-3 text-[13px]" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">
        {loading ? "Loading accepted logs" : "Incomplete history"} · {turns.length === 1 ? "Turn " : "Turns "}{turns.join(", ")}
      </summary>
      {expanded && <ul className="mt-2 space-y-2">
        {history.warnings.map((warning, index) => (
          <li key={index} className="min-w-0 rounded-md border border-line bg-panel p-2">
            <p className="mb-1 break-words">
              <strong>Turn {task(warning.source.turn_number)}</strong> · {warning.message}
              {warning.line && <span className="text-muted"> · Line {warning.line}</span>}
            </p>
            {warning.excerpt && <WarningExcerpt warning={warning} workspace={workspace} />}
            <SourceButton source={warning.source} onOpen={onOpen} />
          </li>
        ))}
      </ul>}
    </details>
  );
}

function WarningExcerpt({ warning, workspace }: { warning: FindingsWarning; workspace: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="mb-2" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer break-words text-muted">{preview(warning.excerpt?.heading ?? "")}</summary>
      {expanded && <Md text={warning.excerpt?.body || warning.excerpt?.heading || ""} workspace={workspace} hideImages />}
    </details>
  );
}

function ReviewSummary({ review, selection, onToggle, summary, onOpen, loading }: {
  review: Review;
  selection: FindingsSelection;
  onToggle: (key: string) => void;
  summary: Summary;
  onOpen: OpenSource;
  loading: boolean;
}) {
  const { task } = useContext(TurnNumbers);
  const notesKey = "notes:" + review.source.turn_number;
  const couldNotIdentify = review.log && !review.reports.size && !review.log.explicitNone;
  return (
    <section aria-label={"Review " + review.number + " summary"} className="space-y-2 rounded-lg border border-line bg-panel p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold">Review {review.number} · Turn {task(review.source.turn_number)}</p>
        <SourceButton source={review.source} onOpen={onOpen} label="Open review log" />
      </div>
      <p className="text-[13px] text-muted">
        {review.log?.decision ? "Blockers: " + review.log.decision : "First-line decision unavailable"}
        {review.log?.explicitNone ? " · No open findings in this review" : null}
      </p>
      {couldNotIdentify && <p className="font-medium">Could not identify findings</p>}
      {!review.log && <p>{loading ? "Loading accepted review text" : "Accepted review text unavailable. The timeline shows available activity."}</p>}
      {review.log && !review.log.hasClosureSection && <p className="text-[13px] text-muted">Closure records unavailable</p>}
      <ReviewNotes review={review} workspace={summary.workspace} expanded={selection.expanded.has(notesKey)} onToggle={() => onToggle(notesKey)} />
    </section>
  );
}

function detailsKeys(finding: Finding) {
  return finding.events.flatMap((event) => (
    event.kind === "report" || event.kind === "reply" || (event.review.log?.notes && event.review.log.notes !== "None")
  ) ? [eventKey(finding, event)] : []);
}

function FindingHistory({ finding, review, selection, summary, onSelect, onOpen }: {
  finding: Finding;
  review: Review | undefined;
  selection: FindingsSelection;
  summary: Summary;
  onSelect: (selection: FindingsSelection) => void;
  onOpen: OpenSource;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const { task } = useContext(TurnNumbers);
  const keys = detailsKeys(finding);
  const allExpanded = keys.every((key) => selection.expanded.has(key));
  const anyExpanded = keys.some((key) => selection.expanded.has(key));
  const expand = (targets: string[], open: boolean) => {
    const expanded = new Set(selection.expanded);
    for (const key of targets) {
      if (open) expanded.add(key);
      else expanded.delete(key);
    }
    onSelect({ ...selection, expanded });
  };
  // The same panel stays mounted while the user opens a source log.
  useLayoutEffect(() => {
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView({ block: "nearest" });
  }, [finding.key]);

  return (
    <section id="finding-history" aria-labelledby="finding-history-title" className="min-w-0 rounded-lg border border-line bg-panel p-4">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <h3 id="finding-history-title" ref={title} tabIndex={-1} className="min-w-0 break-words text-[16px] font-semibold">
          {finding.id} · {finding.first.title}
        </h3>
        <Button onClick={() => onSelect({ ...selection, finding: null })}>Close history</Button>
      </div>
      <p className="text-[13px] text-muted">
        {findingStatus(finding, summary)} · Latest severity: {finding.latest.severity}
        {review && " · Selected review " + review.number}
      </p>
      {finding.first.title !== finding.latest.title && <p className="mt-1 break-words text-[13px]">Latest title: {finding.latest.title}</p>}
      <div className="my-3 flex flex-wrap gap-2">
        <Button disabled={allExpanded} onClick={() => expand(keys, true)}>Expand all</Button>
        <Button disabled={!anyExpanded} onClick={() => expand(keys, false)}>Collapse all</Button>
      </div>
      <ol className="space-y-3">
        {finding.events.map((event) => {
          const key = eventKey(finding, event);
          const eventReview = event.kind === "reply" ? undefined : event.review;
          const source = sourceOf(event);
          const expanded = selection.expanded.has(key);
          const selected = eventReview !== undefined && eventReview.number === review?.number;
          return (
            <li key={key} className={"min-w-0 rounded-lg border p-3 " + (selected ? "border-ink" : "border-line")}>
              <p className="mb-1 text-[12px] font-medium text-muted">{turnLabel(source, task(source.turn_number), eventReview?.number)}{selected && " · Selected review"}</p>
              {event.kind === "report" || event.kind === "reply" ? (
                <>
                  <p className="break-words font-semibold">
                    {event.kind === "report" ? event.title : event.response || event.originalValue || "Reply excerpt"}
                  </p>
                  <p className="mb-2 break-words text-[13px] text-muted">
                    {event.kind === "report" ? event.severity : "Reply to review " + event.precedingReview.number + " (turn " + task(event.precedingReview.source.turn_number) + ")"}
                    {!expanded && event.body && " · Excerpt: " + preview(event.body)}
                  </p>
                  <div className="space-y-2">
                    <TextDisclosure
                      title={event.kind === "report" ? "Read finding" : "Read reply"}
                      text={event.heading + (event.body ? "\n\n" + event.body : "")}
                      expanded={expanded}
                      onToggle={() => expand([key], !expanded)}
                      workspace={summary.workspace}
                    />
                  </div>
                </>
              ) : (
                <>
                  <p className="font-semibold">{event.kind === "closure" ? event.disposition : "No longer listed"}</p>
                  <p className="mb-2 break-words text-[13px] text-muted">{event.kind === "closure" && event.reason || "No individual reason supplied"}</p>
                  {event.kind === "omission" && !event.review.log?.hasClosureSection && (
                    <p className="mb-2 text-[13px] text-muted">Closure records unavailable</p>
                  )}
                  <ReviewNotes review={event.review} workspace={summary.workspace} expanded={expanded} onToggle={() => expand([key], !expanded)} />
                </>
              )}
              <div className="mt-2"><SourceButton source={source} onOpen={onOpen} /></div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const FILTERS: FindingFilter[] = ["All", "Blockers", "Non-blocking", "Repeated in task", "Open"];

export const ReviewFindings = memo(function ReviewFindings({ history, summary, selection, onSelect, onOpen, onClose, loading }: {
  history: FindingsHistory;
  summary: Summary;
  selection: FindingsSelection;
  onSelect: (selection: FindingsSelection) => void;
  onOpen: OpenSource;
  onClose: () => void;
  loading: boolean;
}) {
  const { task } = useContext(TurnNumbers);
  const activeRow = useRef<HTMLButtonElement>(null);
  const selectedReview = history.reviews.find((review) => review.source.turn_number === selection.reviewTurn);
  const rows = useMemo(() => filterFindings(history.findings, selectedReview, selection.filter), [history.findings, selectedReview, selection.filter]);
  const filterCounts = useMemo(() => new Map(FILTERS.map((filter) => [filter, filterFindings(history.findings, selectedReview, filter).length])), [history.findings, selectedReview]);
  const current = rows.find((finding) => finding.key === selection.finding);
  const latest = history.reviews.at(-1);
  const lastReadable = history.reviews.findLast((review) => review.log?.openReadable.some(Boolean));
  const partial = history.warnings.length > 0;
  const boundaries = new Map<number, number[]>();
  for (const followUp of history.followUps) {
    const next = history.reviews.find((review) => review.source.turn_number > followUp.turn_number);
    if (next) boundaries.set(next.number, [...(boundaries.get(next.number) ?? []), followUp.number]);
  }
  const select = (next: FindingsSelection) => {
    if (current && next.finding === null && next.filter === selection.filter && next.reviewTurn === selection.reviewTurn) {
      activeRow.current?.focus();
    }
    onSelect(next);
  };
  const selectReview = (turn: number | null) => select({ ...selection, reviewTurn: turn, filter: "All" });
  const toggle = (key: string) => {
    const expanded = new Set(selection.expanded);
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    select({ ...selection, expanded });
  };
  useLayoutEffect(() => {
    if (selection.finding && !current) onSelect({ ...selection, finding: null });
  }, [current, selection, onSelect]);

  return (
    <section
      aria-labelledby="review-findings-title"
      className="findings-dashboard mx-auto max-w-[1480px] space-y-4 px-4 py-5 sm:px-8"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.stopPropagation();
        event.preventDefault();
        if (current) select({ ...selection, finding: null });
        else onClose();
      }}
    >
      <div>
        <h2 id="review-findings-title" tabIndex={-1} className="text-[20px] font-bold">Review findings</h2>
        <p className="text-[13px] text-muted">{findingsSummary(history, loading)}</p>
        <p className="text-[13px] text-muted">
          {history.reviews.length} reviews · {history.followUps.length} follow-ups
          {history.counts.findings > 0 || !partial ? (
            <> · {history.counts.reports} {partial ? "identified reports" : "reports"} · {history.counts.verified} {partial ? "identified verified" : "verified"}</>
          ) : null}
        </p>
      </div>
      {history.reviews.length > summary.review_count && <p role="status" className="text-muted">The task summary is updating.</p>}
      <FindingsWarnings history={history} loading={loading} workspace={summary.workspace} onOpen={onOpen} />
      {history.counts.open === null && latest && (
        <p className="text-[13px] text-muted">
          Open in review {latest.number}: Unknown{lastReadable ? " · Last readable review: " + lastReadable.number : ""}
        </p>
      )}
      {history.followUps.length > 0 && (
        <ul aria-label="Task follow-ups" className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted">
          {history.followUps.map((followUp) => <li key={followUp.number}>Follow-up {followUp.number} · After turn {task(followUp.turn_number)}</li>)}
        </ul>
      )}
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div role="group" aria-label={selectedReview ? "Filter review findings" : "Filter task findings"} className="flex flex-wrap gap-1.5">
          {FILTERS.filter((filter) => !selectedReview || filter !== "Open").map((filter) => (
            <Button
              key={filter}
              variant={selection.filter === filter ? "primary" : "quiet"}
              aria-pressed={selection.filter === filter}
              onClick={() => select({ ...selection, filter })}
            >
              {filter}{(filterCounts.get(filter) || !partial) ? " (" + filterCounts.get(filter) + ")" : ""}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            className="w-auto"
            aria-label="Review scope"
            value={selectedReview?.source.turn_number ?? ""}
            onChange={(event) => selectReview(event.target.value ? Number(event.target.value) : null)}
          >
            <option value="">Whole conversation</option>
            {history.reviews.map((review) => (
              <option key={review.source.turn_number} value={review.source.turn_number}>
                Review {review.number} · Turn {task(review.source.turn_number)}{boundaries.has(review.number) && " · After follow-up"}
              </option>
            ))}
          </Select>
          {(selectedReview || selection.filter !== "All") && <Button onClick={() => selectReview(null)}>Clear filter</Button>}
        </div>
      </div>
      {selectedReview ? (
        <ReviewSummary review={selectedReview} loading={loading} selection={selection} onToggle={toggle} onOpen={onOpen} summary={summary} />
      ) : latest?.log?.explicitNone || (latest?.log && !latest.reports.size) ? (
        <p className="flex flex-wrap items-center gap-2 text-[13px]">
          {latest.log.explicitNone ? "No open findings in review " + latest.number : "Could not identify findings in review " + latest.number}
          <SourceButton source={latest.source} onOpen={onOpen} label="Open review log" />
        </p>
      ) : null}
      <div className={"findings-layout" + (current ? " has-history" : "")}>
        <section aria-label="Findings list" className="findings-list min-w-0">
          <div className="overflow-x-auto rounded-lg border border-line bg-panel">
            <div className="findings-grid" style={{ "--reviews": history.reviews.length } as CSSProperties}>
              <div className="findings-label col-start-1 row-start-1 border-b border-line bg-sunk px-3 py-2 text-[12px] font-semibold">
                {selectedReview ? "Review " + selectedReview.number + " findings" : "Task findings"}
                {partial && " · Identified"}
              </div>
              {history.reviews.map((review) => (
                <button
                  key={review.number}
                  type="button"
                  aria-pressed={selectedReview?.number === review.number}
                  aria-label={"Review " + review.number + ", turn " + task(review.source.turn_number) +
                    (boundaries.has(review.number) ? ", after follow-up " + boundaries.get(review.number)?.join(", ") : "")}
                  onClick={() => selectReview(review.source.turn_number)}
                  style={{ gridRow: 1, gridColumn: review.number + 1 }}
                  title={"Review " + review.number + " · Turn " + task(review.source.turn_number)}
                  className={"findings-review-cell flex items-center justify-center gap-0.5 border-b border-l border-line py-2 text-[12px] font-semibold hover:bg-panel " +
                    (selectedReview?.number === review.number ? "bg-ink text-panel hover:bg-ink" : "bg-sunk")}
                >
                  {boundaries.has(review.number) && <CornerDownRight size={11} aria-hidden />}
                  {review.number}
                </button>
              ))}
              {!rows.length && (
                <p className="findings-label col-start-1 row-start-2 bg-panel px-3 py-4 text-[13px] text-muted" role="status">
                  {loading ? "Loading findings" : partial ? "No identified findings in this selection" : "No findings match this selection"}
                </p>
              )}
              {rows.map((finding, index) => {
                const gridRow = index + 2;
                const active = current?.key === finding.key;
                const scoped = selectedReview && selectedReview.reports.get(finding.id)?.severity;
                return (
                  <Fragment key={finding.key}>
                    <button
                      type="button"
                      ref={active ? activeRow : undefined}
                      aria-expanded={active}
                      aria-controls={active ? "finding-history" : undefined}
                      onClick={() => select({ ...selection, finding: active ? null : finding.key })}
                      style={{ gridRow }}
                      className={"findings-label col-start-1 grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 border-t border-line px-3 py-2 text-left hover:bg-sunk " +
                        (active ? "bg-sunk" : "bg-panel")}
                    >
                      <span className="max-w-24 break-all font-mono text-[12px] font-semibold">{finding.id}</span>
                      <span className="wrap-anywhere font-medium">{finding.first.titleIsExcerpt && "Excerpt: "}{finding.first.title}</span>
                      {active ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                      <span className="col-start-2 text-[12px] text-muted">
                        <span className={severityClass(finding.latest.severity)}>Latest: {finding.latest.severity}</span>
                        {scoped && scoped !== finding.latest.severity && " · In review " + selectedReview.number + ": " + scoped}
                        {" · " + findingStatus(finding, summary)}
                      </span>
                      <span className="findings-narrow-markers col-start-2 text-[12px] text-muted">
                        {finding.reports.map((report) => (
                          <span className="mr-2 inline-block" key={report.review.number} title={report.severity}>
                            <span className="sr-only">Review {report.review.number}, {report.severity}. </span>
                            <span aria-hidden>{report.review.number} {report.severity === "Blocker" ? "B" : "N"}</span>
                          </span>
                        ))}
                      </span>
                    </button>
                    <span aria-hidden style={{ gridRow }} className={"findings-review-cell findings-row-fill border-t border-line " + (active ? "bg-sunk" : "")} />
                    {finding.reports.map(({ review, severity }) => (
                      <span
                        key={review.number}
                        style={{ gridRow, gridColumn: review.number + 1 }}
                        className={"findings-review-cell place-items-center text-[11px] font-semibold " + severityClass(severity)}
                        title={"Review " + review.number + " · " + severity}
                      >
                        <span className="sr-only">Review {review.number}, {severity}</span>
                        <span aria-hidden>{severity === "Blocker" ? "B" : "N"}</span>
                      </span>
                    ))}
                  </Fragment>
                );
              })}
            </div>
          </div>
        </section>
        {current && <FindingHistory finding={current} review={selectedReview} selection={selection} summary={summary} onSelect={select} onOpen={onOpen} />}
      </div>
    </section>
  );
});

import type { Role } from "./types";

export type Severity = "Blocker" | "Non-blocking";
export type ReplyValue = "Fixed" | "Partial" | "Declined" | "User decision";
export type Disposition = "Verified" | "Withdrawn" | "User decision";

export interface LogExcerpt {
  line: number;
  heading: string;
  body: string;
}

interface Entry extends LogExcerpt {
  id: string;
}

export interface ReportText extends Entry {
  title: string;
  titleIsExcerpt: boolean;
  severity: Severity;
}

export interface ReplyText extends Entry {
  response: ReplyValue | null;
  originalValue: string;
  valid: boolean;
}

export interface ClosureText extends Entry {
  disposition: Disposition | null;
  reason: string;
}

export interface LogWarning {
  message: string;
  line?: number;
}

export interface ParsedReview {
  role: "reviewer";
  decision: "Yes" | "No" | null;
  reports: ReportText[];
  closures: ClosureText[];
  notes: string;
  openReadable: [boolean, boolean];
  closureReadable: boolean;
  hasClosureSection: boolean;
  explicitNone: boolean;
  warnings: LogWarning[];
}

export interface ParsedImplementation {
  role: "implementer";
  replies: ReplyText[];
  structured: boolean;
  explicitNone: boolean;
  warnings: LogWarning[];
}

export type ParsedLog = ParsedReview | ParsedImplementation;

const BLOCKERS = "List of blockers";
const NOTES = "Non-blocking feedback";
const CLOSED = "Closed findings";
const REVIEW_MESSAGE = "Message to implementer";
const REPLIES = "Message to reviewer";
const REVIEW_SECTIONS = [BLOCKERS, NOTES, CLOSED, REVIEW_MESSAGE];
const IMPLEMENTATION_SECTIONS = ["Files added", "Files updated", "Files deleted", "Explanations", REPLIES];
const structured = /^([BN][1-9][0-9]*) \| (\S.*)$/;
const leadingId = /^(?:\*\*)?([BN][1-9][0-9]*)(?:\*\*)?(?=$|[ \t:|.\-–—])/;
const oldSeparator = /^\s*(?::|--?|[.–—])\s*/;
const bareId = /^[BN][1-9][0-9]*$/;
const dispositionPattern = /^(Verified|Withdrawn|User decision)(?:\s*\|\s*(\S.*)|[ \t]+(?:--?|[–—])[ \t]+(\S.*))?$/;
const responseValues: readonly string[] = ["Fixed", "Partial", "Declined", "User decision"];
const headingPattern = /^(#{1,6})(?:[ \t]+(.*)|$)/;
const bulletPattern = /^([-*+]|[0-9]+[.)])([ \t]+|$)(.*)$/;
const supportedBullet = /^(?:[-*]|[0-9]+\.)[ \t]+/;
const fencePattern = /^(\x60{3,}(?!\x60)(?![^\x60]*\x60)|~{3,})/;

type BlockKind = number | "text" | "bullet" | "other bullet" | "broken fence";
interface Block {
  kind: BlockKind;
  title: string;
  index: number;
  indent: number;
}

function indentation(line: string) {
  let width = 0;
  for (const char of line) {
    if (char !== " " && char !== "\t") break;
    width += char === " " ? 1 : 4 - width % 4;
  }
  return width;
}

// Keep this block scan and the shared cases in sync with mash/review_ids.py.
function* blocks(lines: string[]): Generator<Block> {
  let fence: { delimiter: string; base: number; index: number } | undefined;
  const lists: number[] = [];
  for (const [index, raw] of lines.entries()) {
    const content = raw.replace(/^[ \t]*/, "");
    const indent = indentation(raw);
    if (fence) {
      if (!content || indent >= fence.base) {
        const run = content.match(/^(\x60+|~+)[ \t]*$/)?.[1];
        if (indent <= fence.base + 3 && run?.[0] === fence.delimiter[0] && run.length >= fence.delimiter.length) {
          fence = undefined;
        }
        continue;
      }
      fence = undefined;
    }
    if (!content) continue;
    while (lists.length && indent < lists[lists.length - 1]) lists.pop();
    const base = lists[lists.length - 1] ?? 0;
    if (content.startsWith(">") || indent >= base + 4) continue;
    const delimiter = content.match(fencePattern)?.[1];
    if (delimiter) {
      fence = { delimiter, base, index };
      continue;
    }
    const bullet = content.match(bulletPattern);
    if (bullet) {
      const offset = indent + bullet[1].length;
      const padding = indentation(" ".repeat(offset) + bullet[2]) - offset;
      const listIndent = offset + (padding >= 1 && padding <= 4 ? padding : 1);
      lists.push(listIndent);
      const inlineFence = padding <= 4 ? bullet[3].match(fencePattern)?.[1] : undefined;
      if (inlineFence) fence = { delimiter: inlineFence, base: listIndent, index };
      if (!base && padding <= 4 && !inlineFence && !bullet[3].startsWith(">")) {
        const kind = supportedBullet.test(content) ? "bullet" : "other bullet";
        yield { kind, title: bullet[3].trim(), index, indent };
      }
      continue;
    }
    if (base) continue;
    const heading = content.match(headingPattern);
    if (heading) {
      const title = (heading[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
      yield { kind: heading[1].length, title, index, indent };
    } else {
      yield { kind: "text", title: content.trim(), index, indent };
    }
  }
  if (fence) yield { kind: "broken fence", title: "", index: fence.index, indent: 0 };
}

interface Section {
  heading: Block;
  end: number;
  uncertainEnd: boolean;
  blocks: Block[];
}

function sections(lines: string[], names: readonly string[]) {
  const found = new Map<string, Section[]>();
  let current: Section | undefined;
  for (const block of blocks(lines)) {
    if (block.kind === 1 || block.kind === 2) {
      if (current) {
        current.end = block.index;
        current.uncertainEnd = block.kind !== 2 || !names.includes(block.title);
      }
      current = undefined;
      if (block.kind === 2 && names.includes(block.title)) {
        current = { heading: block, end: lines.length, uncertainEnd: false, blocks: [] };
        found.set(block.title, [...(found.get(block.title) ?? []), current]);
      }
    } else {
      current?.blocks.push(block);
    }
  }
  return found;
}

function none(section: Section) {
  return section.blocks.length === 1 && section.blocks[0].kind === "text" && section.blocks[0].title === "None";
}

interface EntryHeading {
  id: string;
  value: string;
  inlineBody: string;
  structured: boolean;
  titleIsExcerpt: boolean;
}

function entryHeading(block: Block): EntryHeading | undefined {
  const exact = block.kind === 3 && block.indent === 0 ? block.title.match(structured) : null;
  if (exact) return { id: exact[1], value: exact[2], inlineBody: "", structured: true, titleIsExcerpt: false };
  const match = block.title.match(leadingId);
  if (!match) return;
  const tail = block.title.slice(match[0].length).trim();
  if (tail && !oldSeparator.test(tail)) return;
  const content = tail.replace(oldSeparator, "");
  // In a bold list item, the text after the closing bold mark is body text.
  const boldEnd = block.title.startsWith("**") && !match[0].endsWith("**") ? content.indexOf("**") : -1;
  const value = boldEnd >= 0 ? content.slice(0, boldEnd).trim() : content;
  return {
    id: match[1],
    value,
    inlineBody: boldEnd >= 0 ? content.slice(boldEnd + 2).trim() : "",
    structured: false,
    titleIsExcerpt: !value,
  };
}

function excerpt(lines: string[], block: Block, end: number, inlineBody = ""): LogExcerpt {
  const below = lines.slice(block.index + 1, end).join("\n").trimEnd().replace(/^(?:[ \t]*\n)+/, "");
  return {
    line: block.index + 1,
    heading: lines[block.index].trim(),
    body: inlineBody && below ? inlineBody + "\n\n" + below : inlineBody || below,
  };
}

function entrySections(
  lines: string[],
  copies: Section[],
  name: string,
  warnings: LogWarning[],
  onEntry: (entry: EntryHeading, text: LogExcerpt) => void,
  allowGeneralNotes = false,
) {
  const startCount = warnings.length;
  let structured = false;
  if (!copies.length) warnings.push({ message: "Missing section: " + name });
  if (copies.length > 1) warnings.push({ message: "Duplicate section: " + name, line: copies[1].heading.index + 1 });
  for (const section of copies) {
    if (section.uncertainEnd) warnings.push({ message: "Unclear section boundary: " + name, line: section.end + 1 });
    if (none(section)) continue;
    let start: Block | undefined;
    let heading: EntryHeading | undefined;
    const finish = (end: number) => {
      if (start && heading) onEntry(heading, excerpt(lines, start, end, heading.inlineBody));
    };
    if (!section.blocks.length && (!allowGeneralNotes || !lines.slice(section.heading.index + 1, section.end).some((line) => line.trim()))) {
      warnings.push({ message: "Empty section: " + name, line: section.heading.index + 1 });
    }
    for (const block of section.blocks) {
      const headingBlock = block.kind === 3;
      const bullet = block.kind === "bullet" || block.kind === "other bullet";
      const brokenFence = block.kind === "broken fence";
      if (start?.kind === 3 && heading && !headingBlock && !brokenFence) continue;
      if (heading && !headingBlock && !bullet && !brokenFence && block.title !== "None") continue;
      if (!headingBlock && !bullet && !brokenFence && allowGeneralNotes && !start && block.title !== "None") continue;
      const entry = headingBlock || block.kind === "bullet" ? entryHeading(block) : undefined;
      if (!entry && allowGeneralNotes && bullet && !start && !/^(?:\*\*)?[BN][0-9]/.test(block.title)) continue;
      if (headingBlock && block.title.includes("|")) structured = true;
      if (entry || headingBlock || bullet || block.title === "None") {
        finish(block.index);
        start = block;
        heading = entry;
      }
      if (brokenFence) {
        warnings.push({ message: "Unclosed code fence in " + name, line: block.index + 1 });
      } else if (!entry) {
        warnings.push({ message: "Could not identify an entry in " + name, line: block.index + 1 });
      }
    }
    finish(section.end);
  }
  return {
    readable: warnings.length === startCount,
    explicitNone: copies.length === 1 && none(copies[0]) && !copies[0].uncertainEnd,
    structured,
  };
}

export function reviewDecision(text: string): ParsedReview["decision"] {
  const end = text.indexOf("\n");
  const first = (end < 0 ? text : text.slice(0, end)).replace(/\r$/, "");
  return first === "Blockers: Yes" ? "Yes" : first === "Blockers: No" ? "No" : null;
}

export function parseReviewLog(text: string): ParsedReview {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const decision = reviewDecision(text);
  const found = sections(lines, REVIEW_SECTIONS);
  const warnings: LogWarning[] = [];
  const reports: ReportText[] = [];
  const closures: ClosureText[] = [];
  const openLists = ([BLOCKERS, NOTES] as const).map((name) => entrySections(
    lines, found.get(name) ?? [], name, warnings, (entry, source) => {
      reports.push({
        ...source,
        id: entry.id,
        title: entry.value || source.body.replace(/\s+/g, " ").trim().slice(0, 140) || entry.id,
        titleIsExcerpt: entry.titleIsExcerpt,
        severity: name === BLOCKERS ? "Blocker" : "Non-blocking",
      });
    },
  ));
  const closedSections = found.get(CLOSED) ?? [];
  const initialWarnings = warnings.length;
  if (closedSections.length > 1) warnings.push({ message: "Duplicate section: " + CLOSED, line: closedSections[1].heading.index + 1 });
  for (const section of closedSections) {
    if (section.uncertainEnd) warnings.push({ message: "Unclear section boundary: " + CLOSED, line: section.end + 1 });
    if (none(section)) continue;
    if (!section.blocks.length) warnings.push({ message: "Empty section: " + CLOSED, line: section.heading.index + 1 });
    for (const block of section.blocks) {
      const pipe = block.title.indexOf("|");
      const key = pipe >= 0 ? block.title.slice(0, pipe).trim() : "";
      if (block.kind !== "bullet" || !bareId.test(key)) {
        warnings.push({ message: "Could not identify a closure in " + CLOSED, line: block.index + 1 });
        continue;
      }
      const value = block.title.slice(pipe + 1).trim();
      const match = value.match(dispositionPattern);
      if (!match) warnings.push({ message: "Unknown closure value for " + key, line: block.index + 1 });
      closures.push({
        ...excerpt(lines, block, block.index + 1),
        id: key,
        disposition: (match?.[1] as Disposition | undefined) ?? null,
        reason: match?.[2] ?? match?.[3] ?? "",
      });
    }
  }
  const closureReadable = warnings.length === initialWarnings;
  const notesSections = found.get(REVIEW_MESSAGE) ?? [];
  const notes = notesSections.map((s) => lines.slice(s.heading.index + 1, s.end).join("\n").trim()).join("\n\n");
  if (!decision) warnings.push({ message: "First-line decision unavailable", line: 1 });
  const hasBlocker = reports.some((report) => report.severity === "Blocker");
  if ((decision === "Yes" && openLists[0].readable && !hasBlocker) || (decision === "No" && hasBlocker)) {
    warnings.push({ message: "The blocker list disagrees with the first-line decision", line: 1 });
  }
  return {
    role: "reviewer", decision, reports: reports.sort((a, b) => a.line - b.line), closures, notes,
    openReadable: [openLists[0].readable, openLists[1].readable], closureReadable,
    hasClosureSection: closedSections.length > 0,
    explicitNone: decision === "No" && openLists.every((list) => list.explicitNone),
    warnings,
  };
}

export function parseImplementationLog(text: string): ParsedImplementation {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const found = sections(lines, IMPLEMENTATION_SECTIONS);
  const replies: ReplyText[] = [];
  const warnings: LogWarning[] = [];
  const { structured, explicitNone } = entrySections(lines, found.get(REPLIES) ?? [], REPLIES, warnings, (entry, source) => {
    const response = entry.structured && responseValues.includes(entry.value) ? entry.value as ReplyValue : null;
    if (entry.structured && !response) warnings.push({ message: "Unknown reply value for " + entry.id, line: source.line });
    replies.push({ ...source, id: entry.id, response, originalValue: entry.value, valid: !entry.structured || response !== null });
  }, true);
  return { role: "implementer", replies, structured, explicitNone, warnings };
}

export function parseFindingLog(role: Role, text: string): ParsedLog {
  return role === "reviewer" ? parseReviewLog(text) : parseImplementationLog(text);
}

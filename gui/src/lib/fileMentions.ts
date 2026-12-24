const MENTION = /(?:^|[\s([{])@("(?:[^"\\\r\n]|\\[^\r\n]?)*(")?|[^\s"'`@()[\]{},;:!?\\]*)/gu;
const SIMPLE_PATH = /^[^\s"'`@()[\]{},;:!?\\]+$/u;

export interface FileMention {
  start: number;
  end: number;
  query: string;
}

export function fileMentionAt(text: string, caret: number): FileMention | null {
  for (const match of text.matchAll(MENTION)) {
    const end = match.index + match[0].length;
    const start = end - match[1].length - 1;
    if (caret <= start) break;
    if (caret > end || (caret === end && match[2])) continue;
    const query = text.slice(start + 1, caret);
    return { start, end, query: query.startsWith('"') ? unescapeQuoted(query.slice(1)) : query };
  }
  return null;
}

function asciiLower(text: string) {
  return text.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

// The temporary list shows only files that the backend also accepts. The backend compares
// with Python casefold(), which folds each character separately. Characters that are equal,
// or that differ only in ASCII letter case, have the same casefold() result. So a match here
// is also a backend match. Some backend matches, for example "Straße" for "strass", are
// not found here. Those files appear when the backend result arrives.
export function fileMatchesQuery(file: string, query: string) {
  return asciiLower(file).includes(asciiLower(query.replace(/^\.\//u, "")));
}

const ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

// Decode the JSON string escapes that insertFileMention writes. An incomplete escape stays as typed.
function unescapeQuoted(text: string) {
  return text.replace(/\\(u[0-9a-fA-F]{4}|.)/gu, (escape, code: string) =>
    code.length === 5 ? String.fromCharCode(parseInt(code.slice(1), 16))
      : code === "u" ? escape
      : ESCAPES[code] ?? code);
}

// The text of a file reference: `@path`, or `@"path"` with JSON string escapes
// when the path has a space or another character that ends a simple reference.
export function fileMentionText(path: string) {
  return "@" + (SIMPLE_PATH.test(path) ? path : JSON.stringify(path));
}

// The path of a complete reference that fileMentionText wrote, or null.
export function readFileMentionText(text: string): string | null {
  if (!text.startsWith("@")) return null;
  const body = text.slice(1);
  if (SIMPLE_PATH.test(body)) return body;
  if (!body.startsWith('"')) return null;
  try {
    const path: unknown = JSON.parse(body);
    return typeof path === "string" && path ? path : null;
  } catch {
    return null;
  }
}

export interface AgentMention {
  name: string;
  label: string;
  provider?: string | null;
}

export function mentionOptions(agents: readonly AgentMention[], query: string, files: readonly string[], quoted: boolean) {
  const matches = quoted ? [] : agents.filter(a => fileMatchesQuery(a.name + " " + a.label, query));
  return [
    ...matches.map(a => ({ key: "agent:" + a.name, path: a.name, agent: a })),
    ...files.map(path => ({ key: "file:" + path, path, agent: null })),
  ];
}

export function insertFileMention(text: string, mention: FileMention, path: string, quote = false) {
  const suffix = text.slice(mention.end);
  const space = !suffix || !/^[\s)\]}.,;:!?]/u.test(suffix) ? " " : "";
  const prefix = text.slice(0, mention.start) + (quote ? "@" + JSON.stringify(path) : fileMentionText(path)) + space;
  return { text: prefix + suffix, caret: prefix.length };
}

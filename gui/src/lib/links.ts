// Classification and formatting for Markdown hyperlinks. No DOM or Tauri
// runtime imports, so `npm test` can test this module directly in Node.

import type { FileLinkHandler } from "./types.ts";

export const FILE_LINK_HANDLERS: readonly FileLinkHandler[] = [
  "finder",
  "vscode",
  "cursor",
  "zed",
  "windsurf",
  "sublime",
  "copy",
];

export function isFileLinkHandler(value: unknown): value is FileLinkHandler {
  return typeof value === "string" && (FILE_LINK_HANDLERS as readonly string[]).includes(value);
}

export function fileLinkHandlerLabel(handler: FileLinkHandler, isMac: boolean): string {
  switch (handler) {
    case "finder":
      return isMac ? "Show in Finder" : "Show in file manager";
    case "vscode":
      return "Visual Studio Code";
    case "cursor":
      return "Cursor";
    case "zed":
      return "Zed";
    case "windsurf":
      return "Windsurf";
    case "sublime":
      return "Sublime Text";
    case "copy":
      return "Copy path";
  }
}

export interface ExternalLink {
  kind: "external";
  url: string;
  protocol: "http" | "https" | "mailto";
}

export interface LocalFileLink {
  kind: "local";
  raw: string;
  path: string;
  displayPath: string;
  line: number | null;
  column: number | null;
}

export interface UnsupportedLink {
  kind: "unsupported";
  raw: string;
  reason: string;
}

export type ClassifiedLink = ExternalLink | LocalFileLink | UnsupportedLink;

export interface LinkContext {
  workspace?: string | null;
  home?: string | null;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EXPLICIT_BLOCKED_SCHEME =
  /^(javascript|vbscript|data|blob|about|tel|sms|urn|geo|irc|ircs|xmpp|ftp|ftps|ssh|sftp|git|ws|wss|chrome|tauri|vscode|cursor|zed|windsurf|sublime|obsidian|slack|zoommtg|conversation):/i;
const GENERIC_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
// Bare filename without a path prefix that ends in :line, :line:col, or :line-end.
// Requires a dot extension (such as `a.ts:42` or `README.md:10`) so ambiguous
// extensionless URI schemes with numeric values (such as `custom:42`) are rejected.
const BARE_DOTTED_FILE_WITH_LINE = /^([^/:]+\.[a-zA-Z0-9_-]+):(\d+)(?::(\d+)|-\d+)?$/;
const LOCAL_FILE_URL_PREFIX = /^file:\/\/(?:localhost)?\//i;
const FOOTNOTE_FRAGMENT = /^#user-content-fn(?:ref)?-[^\s\u0000-\u001f\u007f]+$/;

// Collapse repeated slashes without resolving `..` segments, so the OS resolves
// `..` across symbolic links using real filesystem semantics.
function cleanSlashes(input: string): string {
  const collapsed = input.replace(/\/{2,}/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

function joinPosix(base: string, rel: string): string {
  const cleanBase = cleanSlashes(base);
  let cleanRel = rel.replace(/\/{2,}/g, "/");
  while (cleanRel.startsWith("./")) cleanRel = cleanRel.slice(2);
  if (!cleanRel || cleanRel === ".") return cleanBase;
  return cleanBase === "/" ? `/${cleanRel}` : `${cleanBase}/${cleanRel}`;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function parsePositiveInt(text: string | undefined): number | null {
  if (!text) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff ? n : null;
}

function parseLineFragment(hash: string): { line: number | null; column: number | null } {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!value) return { line: null, column: null };
  // GitHub/editor style: #L10, #L10-L20, #L10C5, #L10C5-L20C8, #L10:5
  const lMatch = /^L(\d+)(?:(?:C|:)(\d+))?(?:-L?\d+(?:(?:C|:)\d+)?)?$/i.exec(value);
  if (lMatch) {
    return { line: parsePositiveInt(lMatch[1]), column: parsePositiveInt(lMatch[2]) };
  }
  // Numeric style: #10, #10-20, #10:5
  const numMatch = /^(\d+)(?::(\d+)|-\d+)?$/.exec(value);
  if (numMatch) {
    return { line: parsePositiveInt(numMatch[1]), column: parsePositiveInt(numMatch[2]) };
  }
  // Query-like fragment: #line=10
  const eqMatch = /^line=(\d+)$/i.exec(value);
  if (eqMatch) {
    return { line: parsePositiveInt(eqMatch[1]), column: null };
  }
  return { line: null, column: null };
}

function splitTrailingLine(pathText: string): { path: string; line: number | null; column: number | null } {
  // Match :line, :line:col, or :line-endLine at the end of a file path.
  const match = /^(.+?):(\d+)(?::(\d+)|-\d+)?$/.exec(pathText);
  if (!match) return { path: pathText, line: null, column: null };
  return {
    path: match[1],
    line: parsePositiveInt(match[2]),
    column: parsePositiveInt(match[3]),
  };
}

function displayForWorkspace(resolvedPath: string, workspace?: string | null): string {
  if (!workspace) return resolvedPath;
  const base = cleanSlashes(workspace);
  if (resolvedPath === base) return ".";
  const prefix = base === "/" ? "/" : `${base}/`;
  if (resolvedPath.startsWith(prefix)) return resolvedPath.slice(prefix.length);
  return resolvedPath;
}

// Return the target element ID for remark-gfm footnote reference and return links,
// or null for all other anchors.
export function footnoteTargetId(
  href: string | undefined | null,
  props: { "data-footnote-ref"?: unknown; "data-footnote-backref"?: unknown },
): string | null {
  if (props["data-footnote-ref"] === undefined && props["data-footnote-backref"] === undefined) {
    return null;
  }
  const trimmed = (href ?? "").trim();
  if (!FOOTNOTE_FRAGMENT.test(trimmed)) return null;
  return trimmed.slice(1);
}

export function classifyMarkdownLink(rawHref: string | undefined | null, context: LinkContext = {}): ClassifiedLink {
  const raw = rawHref ?? "";
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "unsupported", raw, reason: "Empty link." };
  if (CONTROL_CHARS.test(trimmed)) return { kind: "unsupported", raw, reason: "Invalid characters in link." };
  if (trimmed.startsWith("#")) return { kind: "unsupported", raw, reason: "In-page anchors are not supported." };
  if (trimmed.startsWith("//")) return { kind: "unsupported", raw, reason: "Scheme-relative links are not supported." };
  if (EXPLICIT_BLOCKED_SCHEME.test(trimmed)) return { kind: "unsupported", raw, reason: "Unsupported link scheme." };

  // External HTTP(S) links.
  if (/^https?:/i.test(trimmed)) {
    if (!/^https?:\/\//i.test(trimmed)) return { kind: "unsupported", raw, reason: "Invalid web link." };
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
        return { kind: "external", url: trimmed, protocol: parsed.protocol === "https:" ? "https" : "http" };
      }
    } catch {
      // Fall through to unsupported.
    }
    return { kind: "unsupported", raw, reason: "Invalid web link." };
  }

  // External mailto links.
  if (/^mailto:/i.test(trimmed)) {
    if (/^mailto:[^\s]+$/i.test(trimmed)) {
      return { kind: "external", url: trimmed, protocol: "mailto" };
    }
    return { kind: "unsupported", raw, reason: "Invalid mailto link." };
  }

  // Local absolute file:// URLs only. Reject relative file:note.md and remote file://host/path.
  if (/^file:/i.test(trimmed)) {
    if (!LOCAL_FILE_URL_PREFIX.test(trimmed)) {
      const reason = /^file:\/\/[^/]/i.test(trimmed)
        ? "Remote file links are not supported."
        : "Relative file links must use a local path or file:/// URL.";
      return { kind: "unsupported", raw, reason };
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { kind: "unsupported", raw, reason: "Invalid file link." };
    }
    if (parsed.protocol !== "file:") return { kind: "unsupported", raw, reason: "Invalid file link." };
    const host = parsed.hostname.toLowerCase();
    if (host !== "" && host !== "localhost") {
      return { kind: "unsupported", raw, reason: "Remote file links are not supported." };
    }
    // Extract raw path from the original string (before URL normalization collapses `..`)
    // and split trailing :line[:col] before decoding percent-encoded colons (%3A).
    const afterPrefix = trimmed.replace(LOCAL_FILE_URL_PREFIX, "/");
    const hashPos = afterPrefix.indexOf("#");
    const queryPos = afterPrefix.indexOf("?");
    const cutPos = hashPos === -1 ? queryPos : queryPos === -1 ? hashPos : Math.min(hashPos, queryPos);
    const rawPathname = cutPos === -1 ? afterPrefix : afterPrefix.slice(0, cutPos);

    const fromHash = parseLineFragment(parsed.hash);
    let encodedPath = rawPathname;
    let line = fromHash.line;
    let column = fromHash.column;
    if (line === null) {
      const trailing = splitTrailingLine(rawPathname);
      if (trailing.line !== null) {
        encodedPath = trailing.path;
        line = trailing.line;
        column = trailing.column;
      }
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(encodedPath);
    } catch {
      return { kind: "unsupported", raw, reason: "Invalid encoding in file link." };
    }
    if (!decoded || !decoded.startsWith("/") || CONTROL_CHARS.test(decoded)) {
      return { kind: "unsupported", raw, reason: "Invalid file path." };
    }
    const cleaned = cleanSlashes(decoded);
    return {
      kind: "local",
      raw: trimmed,
      path: cleaned,
      displayPath: displayForWorkspace(cleaned, context.workspace),
      line,
      column,
    };
  }

  // Reject any other scheme with `://` (for example custom app schemes).
  if (trimmed.includes("://")) {
    return { kind: "unsupported", raw, reason: "Unsupported link scheme." };
  }

  // Local path: absolute (/...), home (~/...), or workspace-relative (src/app.ts).
  const hashIndex = trimmed.indexOf("#");
  const beforeHash = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : trimmed.slice(hashIndex);
  const fromHash = parseLineFragment(hash);

  let basePath = beforeHash;
  let line = fromHash.line;
  let column = fromHash.column;

  const firstSlash = beforeHash.indexOf("/");
  const schemeMatch = GENERIC_SCHEME.exec(beforeHash);
  if (schemeMatch && (firstSlash === -1 || schemeMatch[1].length < firstSlash)) {
    // A colon appears before any slash. Only allow a bare dotted filename with
    // a trailing numeric line target (such as `a.ts:42` or `README.md:10:2`).
    const bareMatch = firstSlash === -1 && line === null ? BARE_DOTTED_FILE_WITH_LINE.exec(beforeHash) : null;
    if (!bareMatch) {
      return { kind: "unsupported", raw, reason: "Unsupported link scheme." };
    }
    basePath = bareMatch[1];
    line = parsePositiveInt(bareMatch[2]);
    column = parsePositiveInt(bareMatch[3]);
  } else if (line === null) {
    // Explicit path prefix or no leading scheme: split literal :line[:col] before decoding %3A.
    const trailing = splitTrailingLine(beforeHash);
    if (trailing.line !== null) {
      basePath = trailing.path;
      line = trailing.line;
      column = trailing.column;
    }
  }

  const decoded = safeDecode(basePath);
  if (!decoded || CONTROL_CHARS.test(decoded)) {
    return { kind: "unsupported", raw, reason: "Invalid file path." };
  }

  let resolved: string;
  if (decoded.startsWith("/")) {
    resolved = cleanSlashes(decoded);
  } else if (decoded === "~" || decoded.startsWith("~/")) {
    if (!context.home) {
      return { kind: "unsupported", raw, reason: "Cannot resolve home path." };
    }
    const rest = decoded === "~" ? "" : decoded.slice(2);
    resolved = joinPosix(context.home, rest);
  } else {
    if (!context.workspace) {
      return { kind: "unsupported", raw, reason: "Cannot resolve relative file path without a workspace." };
    }
    resolved = joinPosix(context.workspace, decoded);
  }

  return {
    kind: "local",
    raw: trimmed,
    path: resolved,
    displayPath: displayForWorkspace(resolved, context.workspace),
    line,
    column,
  };
}

export function formatLocalTarget(link: Pick<LocalFileLink, "path" | "line" | "column">): string {
  if (link.line === null) return link.path;
  if (link.column !== null) return `${link.path}:${link.line}:${link.column}`;
  return `${link.path}:${link.line}`;
}

export function linkTooltip(classified: ClassifiedLink, handler: FileLinkHandler, desktop: boolean, isMac: boolean): string {
  if (classified.kind === "unsupported") return classified.reason;
  if (classified.kind === "external") return classified.url;
  const target = formatLocalTarget({ path: classified.displayPath, line: classified.line, column: classified.column });
  if (!desktop || handler === "copy") return `Copy path: ${target}`;
  if (handler === "finder") return `${isMac ? "Show in Finder" : "Show in file manager"}: ${target}`;
  return `Open in ${fileLinkHandlerLabel(handler, isMac)}: ${target}`;
}

// Keep react-markdown's default URL sanitization for images and all other elements.
// Preserve raw `href` on `<a>` only so our custom link renderer can classify it
// before deciding whether and how to render an interactive element.
export function markdownUrlTransform(
  url: string,
  key: string,
  node: { tagName?: string } | undefined,
  fallback: (value: string) => string,
): string {
  if (node?.tagName === "a" && key === "href") {
    return url;
  }
  return fallback(url);
}

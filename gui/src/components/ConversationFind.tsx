import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search } from "lucide-react";
import { desktop, onMenu, reportError, setFindEnabled } from "../lib/backend";
import { findBarOffset, findRanges, revealMatch } from "../lib/conversationFind";
import { isFindShortcut } from "../lib/taskSearch";
import { IS_MAC } from "./PreferencesDialog";
import { IconButton } from "./ui";

interface FindProps {
  title: RefObject<HTMLHeadingElement | null>;
  pane: RefObject<HTMLDivElement | null>;
}

const arrowStyle = "enabled:hover:bg-impl/15 disabled:opacity-45 disabled:hover:bg-transparent";

// Older webviews have no CSS highlights. Drawing the current match keeps
// the selection in the input so that typing and pasting still work.
function MatchOverlay({ range, root }: { range: Range; root: RefObject<HTMLElement | null> }) {
  const [rects, setRects] = useState<DOMRect[]>([]);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const box = el.getBoundingClientRect();
      setRects(Array.from(range.getClientRects(), (rect) => {
        const x = Math.max(rect.left, box.left);
        const y = Math.max(rect.top, box.top);
        return new DOMRect(x, y, Math.min(rect.right, box.right) - x, Math.min(rect.bottom, box.bottom) - y);
      }).filter((rect) => rect.width > 0 && rect.height > 0));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("scroll", measure, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", measure, true);
    };
  }, [range, root]);
  return rects.map(({ x, y, width, height }, i) => (
    <span key={i} aria-hidden className="pointer-events-none fixed bg-orange-400/50" style={{ left: x, top: y, width, height }} />
  ));
}

export function ConversationFind({ title, pane }: FindProps) {
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [{ matches, titleCount }, setResults] = useState({ matches: [] as Range[], titleCount: 0 });
  const [index, setIndex] = useState(0);
  const count = matches.length;

  useEffect(() => {
    const inDialog = () => !!document.querySelector('[role="dialog"]');
    const show = () => {
      if (inDialog()) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && !bar.current?.contains(active)) previousFocus.current = active;
      setOpen(true);
      input.current?.focus();
      input.current?.select();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (isFindShortcut(e, IS_MAC)) {
        e.preventDefault();
        show();
      } else if (input.current && e.key === "Escape" && !inDialog()) {
        e.preventDefault();
        setOpen(false);
        if (bar.current?.contains(document.activeElement)) previousFocus.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKey);
    let live = true;
    let unlisten: (() => void) | undefined;
    // Radix mounts modal dialogs directly under the document body.
    const dialogs = new MutationObserver(() => setFindEnabled(!inDialog()));
    if (desktop) {
      onMenu("find", () => live && show()).then((remove) => {
        if (!live) return remove();
        unlisten = remove;
        setFindEnabled(!inDialog());
        dialogs.observe(document.body, { childList: true });
      }, (e) => reportError(e, "Cannot listen for the Find menu item."));
    }
    return () => {
      live = false;
      window.removeEventListener("keydown", onKey);
      dialogs.disconnect();
      unlisten?.();
      setFindEnabled(false);
    };
  }, []);

  useLayoutEffect(() => {
    if (open) input.current?.select();
  }, [open]);

  const revealInPane = useCallback((range: Range) => {
    if (pane.current?.contains(range.startContainer)) revealMatch(range, pane.current);
  }, [pane]);

  useLayoutEffect(() => {
    const heading = title.current;
    const body = pane.current;
    setIndex(0);
    if (!open || !query || !heading || !body) {
      setResults({ matches: [], titleCount: 0 });
      return;
    }
    let timer = 0;
    let hadMatches = false;
    const refresh = () => {
      timer = 0;
      const inTitle = findRanges(heading, query);
      const ranges = [...inTitle, ...findRanges(body, query)];
      if (CSS.highlights) {
        const all = new Highlight();
        for (const range of ranges) all.add(range);
        CSS.highlights.set("mash-find", all);
      }
      setResults({ matches: ranges, titleCount: inTitle.length });
      setIndex((current) => Math.min(current, Math.max(0, ranges.length - 1)));
      if (!hadMatches && ranges.length) revealInPane(ranges[0]);
      hadMatches = ranges.length > 0;
    };
    refresh();
    // Group updates from a streaming reply. Also include newly opened logs.
    const observer = new MutationObserver(() => {
      if (!timer) timer = window.setTimeout(refresh, 100);
    });
    for (const root of [heading, body]) observer.observe(root, { subtree: true, characterData: true, childList: true });
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      CSS.highlights?.delete("mash-find");
    };
  }, [open, query, title, pane, revealInPane]);

  // Wait until the title can scroll to the match.
  const titleMatch = index < titleCount ? matches[index] : null;
  useLayoutEffect(() => {
    const heading = title.current;
    if (!heading || !titleMatch) return;
    revealMatch(titleMatch, heading);
    return () => {
      if (heading.classList.contains("line-clamp-3")) heading.scrollTop = 0;
    };
  }, [title, titleMatch]);

  const active = matches[index];
  useLayoutEffect(() => {
    const overlay = bar.current;
    const body = pane.current;
    if (!overlay || !body || !active || titleMatch) return;
    const position = () => {
      overlay.style.top = "";
      const box = overlay.getBoundingClientRect();
      const match = active.getBoundingClientRect();
      // For a long selection, keep the first line visible.
      const offset = findBarOffset(box, match.height > box.height ? active.getClientRects()[0] ?? match : match);
      if (offset) overlay.style.top = `calc(100% + ${offset}px)`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(body);
    body.addEventListener("scroll", position, { capture: true, passive: true });
    return () => {
      observer.disconnect();
      body.removeEventListener("scroll", position, true);
      overlay.style.top = "";
    };
  }, [active, titleMatch, pane]);

  useLayoutEffect(() => {
    if (!active || !CSS.highlights) return;
    CSS.highlights.set("mash-find-active", new Highlight(active));
    return () => { CSS.highlights.delete("mash-find-active"); };
  }, [active]);

  if (!open) return null;
  function move(step: -1 | 1) {
    if (!count) return;
    const next = (index + step + count) % count;
    setIndex(next);
    revealInPane(matches[next]);
  }

  return (
    <div
      ref={bar}
      role="search"
      aria-label="Find in conversation"
      data-title-match={!!titleMatch}
      className="conversation-find absolute right-3 top-full z-10 mt-2 flex w-88 items-center gap-2 rounded-lg border border-impl/70 bg-impl-soft px-3 py-1.5 text-ink shadow-lg focus-within:border-impl focus-within:ring-2 focus-within:ring-impl/20"
    >
      <Search size={16} className="text-impl" aria-hidden />
      <input
        ref={input}
        autoFocus
        aria-label="Find in conversation"
        placeholder="Find in conversation"
        spellCheck={false}
        className="min-w-0 flex-1 bg-transparent text-[14px] placeholder:text-muted"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          move(e.shiftKey ? -1 : 1);
        }}
      />
      <span role="status" className="text-[13px] font-medium tabular-nums">
        {query && (count ? `${index + 1} of ${count}` : "No matches")}
      </span>
      <div
        className="flex gap-1"
        onMouseDown={(e) => {
          // Keep Enter and Shift-Enter available after a click.
          e.preventDefault();
          input.current?.focus();
        }}
      >
        <IconButton type="button" label="Previous match (Shift-Enter)" disabled={!count} className={arrowStyle} onClick={() => move(-1)}>
          <ChevronUp size={18} className="text-impl" aria-hidden />
        </IconButton>
        <IconButton type="button" label="Next match (Enter)" disabled={!count} className={arrowStyle} onClick={() => move(1)}>
          <ChevronDown size={18} className="text-impl" aria-hidden />
        </IconButton>
      </div>
      <kbd className="border-l border-impl/50 pl-2 font-sans text-[12px] font-bold text-impl">Esc</kbd>
      {!CSS.highlights && active && <MatchOverlay range={active} root={titleMatch ? title : pane} />}
    </div>
  );
}

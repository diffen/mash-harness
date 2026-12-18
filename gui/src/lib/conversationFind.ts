// Preserve the original UTF-16 offsets for DOM ranges, including when a
// phrase spans several inline Markdown elements.
export function* textMatches(parts: string[], query: string) {
  if (!query) return;
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let part = 0;
  let base = 0;
  for (const match of parts.join("").matchAll(new RegExp(literal, "giu"))) {
    const start = match.index;
    const end = start + match[0].length;
    while (base + parts[part].length <= start) base += parts[part++].length;
    const startPart = part;
    const startOffset = start - base;
    while (base + parts[part].length < end) base += parts[part++].length;
    yield { startPart, startOffset, endPart: part, endOffset: end - base };
  }
}

// Search one block at a time. Do not join the end of one message to the
// start of another. Leave React's text nodes and the user's selection intact.
export function findRanges(root: HTMLElement, query: string): Range[] {
  const ranges: Range[] = [];
  let nodes: Text[] = [];
  function flush() {
    if (!nodes.length) return;
    for (const match of textMatches(nodes.map((node) => node.data), query)) {
      const range = document.createRange();
      range.setStart(nodes[match.startPart], match.startOffset);
      range.setEnd(nodes[match.endPart], match.endOffset);
      ranges.push(range);
    }
    nodes = [];
  }
  function visit(node: Node) {
    if (node instanceof Text) {
      nodes.push(node);
      return;
    }
    if (!(node instanceof HTMLElement) || node.hidden || node.matches("textarea, select, .sr-only")) return;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return;
    const block = node.tagName === "BR" || (style.display !== "inline" && style.display !== "contents");
    if (block) flush();
    node.childNodes.forEach(visit);
    if (block) flush();
  }
  visit(root);
  flush();
  return ranges;
}

// The first chat message can be under the bar even at scrollTop = 0.
type Bounds = Pick<DOMRect, "top" | "bottom" | "left" | "right">;

export function findBarOffset(bar: Bounds, match: Bounds): number {
  if (match.right <= bar.left || match.left >= bar.right || match.bottom <= bar.top || match.top >= bar.bottom) return 0;
  return match.bottom - bar.top + 8;
}

// A code block can scroll inside the timeline. Reveal the match in each
// scroll container, from the innermost container to the conversation pane.
export function revealMatch(range: Range, root: HTMLElement) {
  for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
    const rect = range.getBoundingClientRect();
    if (!rect.height) return;
    const box = el.getBoundingClientRect();
    if (el.scrollHeight > el.clientHeight && (rect.top < box.top || rect.bottom > box.bottom)) {
      el.scrollTop += rect.top - box.top - Math.max(0, (el.clientHeight - rect.height) / 2);
    }
    if (el.scrollWidth > el.clientWidth && (rect.left < box.left || rect.right > box.right)) {
      el.scrollLeft += rect.left - box.left - Math.max(0, (el.clientWidth - rect.width) / 2);
    }
    if (el === root) break;
  }
}

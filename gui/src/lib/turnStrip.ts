// Scroll state of the turn strip in the conversation header (GUI-9a).

// Positions that are this near to an edge count as at the edge. Fractional
// scroll positions on scaled displays can stop a little before the edge.
export const EDGE_SLACK = 4;

export interface StripEdges {
  // Some items are hidden at the left side.
  before: boolean;
  // Some items are hidden at the right side.
  after: boolean;
}

export function stripEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): StripEdges {
  const hidden = scrollWidth - clientWidth;
  if (hidden <= EDGE_SLACK) return { before: false, after: false };
  return { before: scrollLeft > EDGE_SLACK, after: hidden - scrollLeft > EDGE_SLACK };
}

// The strip follows its end while the user does not scroll it away from the end.
export function atStripEnd(scrollLeft: number, scrollWidth: number, clientWidth: number): boolean {
  return !stripEdges(scrollLeft, scrollWidth, clientWidth).after;
}

// The distance for one arrow button click: most of the visible width, so
// that some items stay visible as a reference.
export function stripStep(clientWidth: number): number {
  return Math.max(1, Math.round(clientWidth * 0.8));
}

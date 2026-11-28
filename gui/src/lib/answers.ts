// Convert between question answers in the form and the terminal answer format
// (PROTOCOL.md section 7). No runtime imports, so `npm test` can run it in Node.

import type { QuestionItem } from "./types";

export interface Answer {
  selected: number[];
  text: string;
}

/**
 * Restore a previous raw answer into the form fields.
 *
 * Option numbers become selections only if the item has each of those
 * options (and, for more than one number, permits more than one choice).
 * Other text, for example `2026` in a field without options, stays text.
 */
export function parseRaw(item: Pick<QuestionItem, "options" | "multi">, raw: string): Answer {
  if (/^\d+(,\d+)*$/.test(raw)) {
    const selected = raw.split(",").map((n) => Number(n) - 1);
    const valid = selected.every((i) => i >= 0 && i < item.options.length);
    if (valid && (item.multi || selected.length === 1)) return { selected, text: "" };
  }
  return { selected: [], text: raw.replace(/^\/other /, "") };
}

export function rawAnswer(item: Pick<QuestionItem, "options" | "other">, answer: Answer, form: boolean): string {
  if (answer.text.trim()) {
    if (form && item.other && item.options.length) return `/other ${answer.text.trim()}`;
    return answer.text.trim();
  }
  return answer.selected.map((i) => String(i + 1)).join(",");
}

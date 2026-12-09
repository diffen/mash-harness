// Convert between question answers in the form and the terminal answer format
// (PROTOCOL.md section 7). No runtime imports, so `npm test` can run it in Node.

import type { QuestionItem } from "./types";

export interface Answer {
  selected: number[];
  text: string;
}

function numbers(raw: string, item: Pick<QuestionItem, "options" | "multi">): number[] | null {
  if (!/^\d+(,\d+)*$/.test(raw)) return null;
  const selected = raw.split(",").map((n) => Number(n) - 1);
  const valid = selected.every((i) => i >= 0 && i < item.options.length);
  return valid && (item.multi || selected.length === 1) ? selected : null;
}

/**
 * Restore a previous raw answer into the form fields.
 *
 * Option numbers become selections only if the item has each of those
 * options (and, for more than one number, permits more than one choice).
 * Other text, for example `2026` in a field without options, stays text.
 * For an item with `other_adds`, `1,2, /other TEXT` restores both parts.
 */
export function parseRaw(item: Pick<QuestionItem, "options" | "multi" | "other_adds">, raw: string): Answer {
  const selected = numbers(raw, item);
  if (selected) return { selected, text: "" };
  if (item.other_adds && item.multi) {
    const match = /^(.*?),\s*\/other (.*)$/s.exec(raw);
    const head = match && numbers(match[1].trim(), item);
    if (match && head) return { selected: head, text: match[2] };
  }
  return { selected: [], text: raw.replace(/^\/other /, "") };
}

export function rawAnswer(item: Pick<QuestionItem, "options" | "other" | "other_adds" | "multi">, answer: Answer, form: boolean): string {
  const text = answer.text.trim();
  const numbersText = answer.selected.map((i) => String(i + 1)).join(",");
  if (text) {
    if (form && item.other && item.options.length) {
      // OpenCode adds the typed answer to the selected options. Send both.
      if (item.other_adds && item.multi && numbersText) return `${numbersText}, /other ${text}`;
      return `/other ${text}`;
    }
    return text;
  }
  return numbersText;
}

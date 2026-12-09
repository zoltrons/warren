// A tiny, safe Markdown subset for notes: **bold**, *italic*, `code` and [text](https://link).
// Only http(s) links are recognised; everything else stays plain text.

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "italic"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string };

const INLINE = /\*\*(.+?)\*\*|\*(?!\s)(.+?)\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

export function parseInline(line: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  for (const m of line.matchAll(INLINE)) {
    if (m.index > at) out.push({ kind: "text", text: line.slice(at, m.index) });
    if (m[1] !== undefined) out.push({ kind: "bold", text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: "italic", text: m[2] });
    else if (m[3] !== undefined) out.push({ kind: "code", text: m[3] });
    else if (m[4] !== undefined && m[5] !== undefined) out.push({ kind: "link", text: m[4], href: m[5] });
    at = m.index + m[0].length;
  }
  if (at < line.length) out.push({ kind: "text", text: line.slice(at) });
  return out;
}

/** True when `text` has anything the renderer would change (so the view can offer the toggle). */
export const hasMarkup = (text: string): boolean => text.split(/\r?\n/).some((l) => /^\s*[-*]\s|^#{1,3}\s/.test(l) || parseInline(l).some((i) => i.kind !== "text"));

/** `text` with the checklist box on line `at` ticked or cleared. */
export const toggleTask = (text: string, at: number): string =>
  text.split(/(?<=\n)/).map((l, i) => (i === at ? l.replace(/^(\s*[-*]\s+\[)([ xX])\]/, (_, pre: string, mark: string) => `${pre}${mark === " " ? "x" : " "}]`) : l)).join("");

/**
 * Selected page text as a checklist, one box per code so a used one can be ticked off. Codes come one per line or
 * table cell ("8146 7652" keeps its space); on a single line, whitespace separates them. Codes have a digit each:
 * anything else is one box with the whole text.
 */
export function asChecklist(text: string): string {
  const cells = text.split(/[\r\n\t]+/).map((c) => c.trim()).filter(Boolean);
  const words = cells.length > 1 ? cells : text.trim().split(/\s+/).filter(Boolean);
  const codes = words.length > 1 && words.every((w) => /\d/.test(w) && w.length <= 64);
  return (codes ? words : [text.trim().replace(/\s+/g, " ")]).map((w) => `- [ ] ${w}`).join("\n");
}

// Renders the Markdown subset of shared/markdown.ts (plus headings and lists) from DOM nodes only, never innerHTML.
import { type Inline, parseInline } from "../shared/markdown.ts";
import { h } from "./dom.ts";

const link = ({ text, href }: { text: string; href: string }) =>
  h("a", { href, target: "_blank", rel: "noopener noreferrer", onclick: (e: Event) => (e.preventDefault(), void chrome.tabs.create({ url: href })) }, text);

function inlineNode(i: Inline): Node | string {
  switch (i.kind) {
    case "text": return i.text;
    case "bold": return h("strong", {}, i.text);
    case "italic": return h("em", {}, i.text);
    case "code": return h("code", {}, i.text);
    case "link": return link(i);
  }
}

/**
 * Renders `text` block by block: `# heading`, `- item` runs and plain paragraphs. With `onToggle`, a checklist box
 * can be clicked and reports its line.
 */
export function renderMarkdown(text: string, onToggle?: (line: number) => void): HTMLElement {
  const root = h("div", { class: "notes md" });
  let list: HTMLElement | undefined;
  for (const [at, raw] of text.split(/\r?\n/).entries()) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (bullet?.[1] !== undefined) {
      list ??= root.appendChild(h("ul"));
      // "- [ ] task" / "- [x] done": a checklist item with a box, read-only unless the caller saves a click.
      const task = /^\[([ xX])\]\s+(.*)$/.exec(bullet[1]);
      const words = parseInline(task?.[2] ?? bullet[1]).map(inlineNode);
      // The box inside a label with its text: the text names the box for a screen reader, and a click on it ticks.
      const item = task ? h("label", {}, h("input", { type: "checkbox", disabled: !onToggle, checked: task[1] !== " ", onchange: () => onToggle?.(at) }), ...words) : null;
      list.append(item ? h("li", { class: "task" }, item) : h("li", {}, ...words));
      continue;
    }
    list = undefined;
    const heading = /^#{1,3}\s+(.*)$/.exec(raw);
    if (heading?.[1] !== undefined) root.append(h("h3", {}, ...parseInline(heading[1]).map(inlineNode)));
    else root.append(h("p", {}, ...parseInline(raw).map(inlineNode)));
  }
  return root;
}

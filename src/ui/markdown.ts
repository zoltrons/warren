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

/** Renders `text` block by block: `# heading`, `- item` runs and plain paragraphs. */
export function renderMarkdown(text: string): HTMLElement {
  const root = h("div", { class: "notes md" });
  let list: HTMLElement | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (bullet?.[1] !== undefined) {
      list ??= root.appendChild(h("ul"));
      // "- [ ] task" / "- [x] done": a checklist item, shown with a read-only box.
      const task = /^\[([ xX])\]\s+(.*)$/.exec(bullet[1]);
      const box = task ? h("input", { type: "checkbox", disabled: true, checked: task[1] !== " " }) : null;
      list.append(h("li", task ? { class: "task" } : {}, box, ...parseInline(task?.[2] ?? bullet[1]).map(inlineNode)));
      continue;
    }
    list = undefined;
    const heading = /^#{1,3}\s+(.*)$/.exec(raw);
    if (heading?.[1] !== undefined) root.append(h("h3", {}, ...parseInline(heading[1]).map(inlineNode)));
    else root.append(h("p", {}, ...parseInline(raw).map(inlineNode)));
  }
  return root;
}

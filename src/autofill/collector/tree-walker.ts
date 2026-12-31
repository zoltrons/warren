// A field's label, from its five possible sources. Most sites do not use <label for>.
import { type Field, hostOf } from "./shadow-dom.ts";

const MAX_LABEL_LENGTH = 150;
const WALK_NODES = 40;
export const FIELDS = "input:not([type=hidden]),select,textarea";

const isControl = (n: Node) => n instanceof HTMLButtonElement || n instanceof HTMLSelectElement || n instanceof HTMLTextAreaElement || (n instanceof HTMLInputElement && n.type !== "hidden");

/** Text a user could read as a label: visible, has words (not a lone "*"). */
function labelText(n: Node): string {
  const text = n.nodeType === Node.TEXT_NODE ? (n.textContent ?? "").trim() : "";
  return text && /\p{L}/u.test(text) && n.parentElement?.checkVisibility() ? text : "";
}

/** Preserve multi-span labels such as `<div><span>New</span> <span>Password</span></div>` while skipping hidden descendants. */
function visibleBlockText(root: Element): string {
  const parts: string[] = [];
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let t = tw.nextNode(); t; t = tw.nextNode()) {
    const chunk = (t.textContent ?? "").trim();
    if (chunk && t.parentElement?.checkVisibility()) parts.push(chunk);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** Resolves a text candidate before `from` to its label string (or `""` if disqualified). */
function resolveBackwardText(text: string, parent: Element, from: Element, form: Element | null): string {
  // In another form, or longer than a label: about something else.
  if (text.length > MAX_LABEL_LENGTH || Element.prototype.closest.call(parent, "form") !== form) return "";
  if (Node.prototype.contains.call(parent, from)) return text;
  // In a block that holds a control of its own: that control's label, not this field's.
  let top = parent;
  while (top.parentElement && !Node.prototype.contains.call(top.parentElement, from)) top = top.parentElement;
  if (top.querySelector(FIELDS)) return "";
  const full = visibleBlockText(top);
  return full && full.length <= MAX_LABEL_LENGTH && /\p{L}/u.test(full) ? full : text;
}

/** The text right before a field, up to the previous control or its form's edge. */
function walkBackward(el: Field): string {
  let budget = WALK_NODES;
  // A component's own shadow root often holds only the input: its label is outside, before the host.
  for (let from: Element | null = el; from; from = hostOf(from)) {
    const form = from.closest("form");
    const walker = document.createTreeWalker(from.getRootNode(), NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    walker.currentNode = from;
    while (budget-- > 0 && walker.previousNode()) {
      const n = walker.currentNode;
      if (isControl(n) || n instanceof HTMLFormElement) return "";
      const text = labelText(n);
      if (text && n.parentElement) return resolveBackwardText(text, n.parentElement, from, form);
    }
  }
  return "";
}

/** The text after a field, for inputs that put their label behind them. Only when the field is alone in
 * its parent: anywhere else that text is the next field's label. */
function walkForward(el: Field): string {
  const box = el.parentElement;
  if (!box || box.querySelectorAll(FIELDS).length > 1) return "";
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  walker.currentNode = el;
  for (let i = 0; i < WALK_NODES && walker.nextNode(); i++) {
    const n = walker.currentNode;
    if (isControl(n) || n instanceof HTMLAnchorElement) return ""; // a "Forgot password?" link names nothing
    const text = labelText(n);
    if (text) return text.length <= MAX_LABEL_LENGTH ? text : "";
  }
  return "";
}

export function walkDomForLabel(el: Field, direction: "BACKWARD" | "FORWARD"): string {
  return direction === "BACKWARD" ? walkBackward(el) : walkForward(el);
}

export function extractExplicitLabels(el: Field): string {
  return [...(el.labels ?? [])].map((l) => l.textContent.trim() || l.getAttribute("aria-label") || "").join(" ").trim();
}

export function extractAriaLabel(el: Field): string {
  const seen = [el.getAttribute("aria-label") ?? ""];
  const root = el.getRootNode();
  if (root instanceof Document || root instanceof ShadowRoot) {
    for (const id of (el.getAttribute("aria-labelledby") ?? "").split(/\s+/)) if (id) seen.push(root.getElementById(id)?.textContent ?? "");
  }
  return seen.join(" ").trim();
}

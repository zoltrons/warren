// Walking a frame across open and closed shadow roots, and the numeric ids that stand for its elements outside it.

import { MAX_BLOCK_PATH } from "../../shared/page-limits.ts";

export type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const isField = (el: Element): el is Field => el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;

/** Content scripts only (the fill smoke test runs this file as a plain page script). */
const openOrClosed = (globalThis as { chrome?: { dom?: { openOrClosedShadowRoot?(el: HTMLElement): ShadowRoot | null } } }).chrome?.dom?.openOrClosedShadowRoot;

/** Built-in HTML tags permitted by the DOM spec to host a shadow root (custom elements with `-` can too). */
const SHADOW_HOSTS = new Set([
  "article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span",
]);

const getLocalName = typeof Element !== "undefined" ? Object.getOwnPropertyDescriptor(Element.prototype, "localName")?.get : undefined;

/** True only for elements that can legally attach a shadow root, skipping 70–85% of DOM nodes (svg, path, tr, td, a, img, ...). */
export const canHostShadow = (el: Element): boolean => {
  const tag = (getLocalName ? getLocalName.call(el) : el.localName) as string;
  return tag.includes("-") || SHADOW_HOSTS.has(tag);
};

/** `el`'s shadow root, also a closed one (a web component's), which content scripts may read. */
export function shadowOf(el: Element): ShadowRoot | null {
  if (el.shadowRoot) return el.shadowRoot;
  if (!openOrClosed || !(el instanceof HTMLElement) || !canHostShadow(el)) return null;
  try {
    return openOrClosed(el);
  } catch {
    return null;
  }
}

/**
 * Single-pass TreeWalker across `root` and any nested open/closed shadow roots, calling `visit` in document order.
 * Avoids allocating a full-DOM `querySelectorAll("*")` NodeList and skips `openOrClosedShadowRoot` on non-host tags.
 */
export function walkDeep(root: ParentNode, visit: (el: Element) => boolean | void): boolean {
  if (root instanceof Element) {
    if (visit(root) === true) return true;
    const s = shadowOf(root);
    if (s && walkDeep(s, visit)) return true;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode() as Element | null; n; n = walker.nextNode() as Element | null) {
    if (visit(n) === true) return true;
    const s = shadowOf(n);
    if (s && walkDeep(s, visit)) return true;
  }
  return false;
}

/** Elements matching `sel` under `root`, shadow roots (open and closed) included, in document order. */
export function deepAll(root: ParentNode, sel: string, out: Element[] = []): Element[] {
  walkDeep(root, (el) => {
    if (Element.prototype.matches.call(el, sel)) out.push(el);
  });
  return out;
}

/** Every field of the frame, in document order: a shadow root's fields sit at its host's place. */
export const deepFields = (root: ParentNode = document): Field[] => {
  const out: Field[] = [];
  walkDeep(root, (el) => {
    if (isField(el)) out.push(el);
  });
  return out;
};

/** Single-pass collection of both form fields and buttons under `root` (avoids two full DOM walks). */
export function deepFieldsAndButtons(root: ParentNode, buttonSel: string): { fields: Field[]; buttons: HTMLElement[] } {
  const fields: Field[] = [];
  const buttons: HTMLElement[] = [];
  walkDeep(root, (el) => {
    if (isField(el)) {
      if (!(el instanceof HTMLInputElement && el.type === "hidden")) fields.push(el);
    }
    if (el instanceof HTMLElement && Element.prototype.matches.call(el, buttonSel)) buttons.push(el);
  });
  return { fields, buttons };
}

// Not `root.host`: on a document that is whatever element the page named "host".
export const hostOf = (el: Element): Element | null => {
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
};

/** The parent, stepping out of a shadow root at its host. */
export const up = (el: Element): Element | null => el.parentElement ?? hostOf(el);

let next = 1;
const ids = new WeakMap<Element, number>();

/** A number that stands for `el` in this frame until it is gone; the same one for each collection. */
export function idOf(el: Element): number {
  let id = ids.get(el);
  if (id === undefined) ids.set(el, (id = next++));
  return id;
}

/** Ids of `el`'s ancestors below <body>, nearest first: fields that share one are in one block of the page. */
export function blockPath(el: Element): number[] {
  const path: number[] = [];
  for (let p = up(el); p && p !== document.body && p !== document.documentElement && path.length < MAX_BLOCK_PATH; p = up(p)) path.push(idOf(p));
  return path;
}

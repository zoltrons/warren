// Watches a frame for a visible password field, which single-page apps and two-step logins render or reveal
// long after load. Uses targeted selector queries (never `querySelectorAll("*")`), zero-CPU IntersectionObserver
// for hidden password fields waiting to appear, and narrow `type`/`autocomplete` attribute filtering.
import { isElementVisible } from "./collect-frame.ts";
import { canHostShadow, shadowOf } from "./shadow-dom.ts";

const SETTLE_MS = 120;
/** A busy page (a feed, a chat) that keeps overflowing gets its whole-document checks this far apart at most. */
const MAX_SETTLE_MS = 4000;
const MAX_PENDING = 200;
const PASSWORD = "input[type=password],input[autocomplete~=current-password],input[autocomplete~=new-password]";
const WATCH: MutationObserverInit = { childList: true, subtree: true, attributes: true, attributeFilter: ["type", "autocomplete"] };

/**
 * Calls `found` once per page URL when a visible password field appears (including hidden two-step fields that
 * become visible later, or inputs toggled from `text` to `password`). Re-arms on SPA navigations.
 */
export function watchForPasswordField(found: () => void): void {
  let pending: Element[] = [];
  let overflow = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = SETTLE_MS;
  let firedFor = "";
  const seenShadows = new WeakSet<ShadowRoot>();
  let hiddenInputs = new WeakSet<HTMLInputElement>();

  const currentKey = () => `${location.pathname}${location.search}${location.hash}`;

  const hit = () => {
    const key = currentKey();
    if (firedFor === key) return;
    firedFor = key;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    visObserver?.disconnect();
    attrObserver?.disconnect();
    hiddenInputs = new WeakSet<HTMLInputElement>();
    found();
  };

  // Zero-CPU watcher for two-step logins where a hidden `input[type=password]` is revealed later via CSS/display.
  const visObserver =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          for (const e of entries) {
            if (e.isIntersecting && e.target instanceof HTMLInputElement && isElementVisible(e.target)) {
              hit();
              return;
            }
          }
        })
      : undefined;

  // Narrow attribute watcher attached ONLY to hidden password inputs (never the whole subtree) for opacity/class reveals.
  const attrObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver((records) => {
          for (const r of records) {
            if (r.target instanceof HTMLInputElement && isElementVisible(r.target)) {
              hit();
              return;
            }
          }
        })
      : undefined;

  const checkPassword = (el: HTMLInputElement): boolean => {
    if (isElementVisible(el)) return true;
    if (!hiddenInputs.has(el)) {
      hiddenInputs.add(el);
      visObserver?.observe(el);
      attrObserver?.observe(el, { attributes: true, attributeFilter: ["style", "class", "hidden"] });
    }
    return false;
  };

  /** Targeted check of `root` (and any shadow roots under it) without allocating `querySelectorAll("*")`. */
  const scan = (root: ParentNode): boolean => {
    // Direct C++ selector query for password inputs first (orders of magnitude faster than `*`).
    if (root instanceof HTMLInputElement && Element.prototype.matches.call(root, PASSWORD) && checkPassword(root)) return true;
    const inputs = root instanceof Element ? Element.prototype.querySelectorAll.call(root, PASSWORD) : root.querySelectorAll(PASSWORD);
    for (const el of inputs) if (el instanceof HTMLInputElement && checkPassword(el)) return true;

    // Only inspect shadow roots on elements that can legally host one; always scan their current contents (supports late attachShadow and SPA re-arm).
    const observeShadow = (host: Element): boolean => {
      if (!canHostShadow(host)) return false;
      const s = shadowOf(host);
      if (!s) return false;
      if (!seenShadows.has(s)) {
        seenShadows.add(s);
        observer.observe(s, WATCH);
      }
      return scan(s);
    };
    if (root instanceof Element && observeShadow(root)) return true;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let n = walker.nextNode() as Element | null; n; n = walker.nextNode() as Element | null) {
      if (observeShadow(n)) return true;
    }
    return false;
  };

  const settle = () => {
    timer = undefined;
    if (firedFor === currentKey()) return;
    const full = overflow;
    const roots = full ? [document] : pending;
    pending = [];
    overflow = false;
    if (roots.some((r) => (r === document || (r instanceof Element && r.isConnected)) && scan(r))) return hit();
    delay = full ? Math.min(delay * 2, MAX_SETTLE_MS) : SETTLE_MS;
  };

  const schedule = (el: Element) => {
    if (firedFor === currentKey()) return;
    if (pending.length < MAX_PENDING) pending.push(el);
    else overflow = true;
    if (timer === undefined) timer = setTimeout(settle, delay);
  };

  const observer = new MutationObserver((records) => {
    if (firedFor === currentKey()) return;
    for (const r of records) {
      if (r.type === "attributes") {
        if (r.target instanceof HTMLInputElement && Element.prototype.matches.call(r.target, PASSWORD)) {
          if (checkPassword(r.target)) return hit();
        }
        continue;
      }
      for (const n of r.addedNodes) if (n instanceof Element) schedule(n);
    }
  });

  const start = () => {
    observer.observe(document, WATCH);
    if (scan(document)) hit();
  };

  // Re-arm on SPA route transitions (e.g. /home -> /login) without duplicating observers.
  const rearm = () => {
    if (firedFor === currentKey()) return;
    delay = SETTLE_MS;
    if (scan(document)) hit();
  };
  addEventListener("popstate", rearm);
  addEventListener("hashchange", rearm);
  const nav = (globalThis as { navigation?: EventTarget }).navigation;
  nav?.addEventListener("navigatesuccess", rearm);

  if (document.readyState === "loading") addEventListener("DOMContentLoaded", start, { once: true });
  else start();
}

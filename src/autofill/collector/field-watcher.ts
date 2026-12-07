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

const currentKey = () => `${location.pathname}${location.search}${location.hash}`;

/** Watches hidden password inputs until CSS/display/class reveals one (two-step logins). */
function createHiddenWatcher(onVisible: () => void) {
  let hidden = new WeakSet<HTMLInputElement>();
  const vis =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          if (entries.some((e) => e.isIntersecting && e.target instanceof HTMLInputElement && isElementVisible(e.target))) onVisible();
        })
      : undefined;
  const attr =
    typeof MutationObserver === "function"
      ? new MutationObserver((records) => {
          if (records.some((r) => r.target instanceof HTMLInputElement && isElementVisible(r.target))) onVisible();
        })
      : undefined;
  return {
    check(el: HTMLInputElement): boolean {
      if (isElementVisible(el)) return true;
      if (!hidden.has(el)) {
        hidden.add(el);
        vis?.observe(el);
        attr?.observe(el, { attributes: true, attributeFilter: ["style", "class", "hidden"] });
      }
      return false;
    },
    reset() {
      vis?.disconnect();
      attr?.disconnect();
      hidden = new WeakSet<HTMLInputElement>();
    },
  };
}

function scanDirectPasswords(root: ParentNode, checkPassword: (el: HTMLInputElement) => boolean): boolean {
  if (root instanceof HTMLInputElement && Element.prototype.matches.call(root, PASSWORD) && checkPassword(root)) return true;
  const inputs = root instanceof Element ? Element.prototype.querySelectorAll.call(root, PASSWORD) : root.querySelectorAll(PASSWORD);
  for (const el of inputs) if (el instanceof HTMLInputElement && checkPassword(el)) return true;
  return false;
}

function scanHost(host: Element, checkPassword: (el: HTMLInputElement) => boolean, observeShadow: (s: ShadowRoot) => void): boolean {
  if (!canHostShadow(host)) return false;
  const s = shadowOf(host);
  if (!s) return false;
  observeShadow(s);
  return scanRoot(s, checkPassword, observeShadow);
}

/** Targeted check of `root` (and any shadow roots under it) without allocating `querySelectorAll("*")`. */
function scanRoot(root: ParentNode, checkPassword: (el: HTMLInputElement) => boolean, observeShadow: (s: ShadowRoot) => void): boolean {
  if (scanDirectPasswords(root, checkPassword)) return true;
  if (root instanceof Element && scanHost(root, checkPassword, observeShadow)) return true;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n instanceof Element && scanHost(n, checkPassword, observeShadow)) return true;
  return false;
}

/** Re-arm on SPA route transitions (e.g. /home -> /login) without duplicating observers. */
function onSpaNavigate(fn: () => void): void {
  addEventListener("popstate", fn);
  addEventListener("hashchange", fn);
  const nav: unknown = Reflect.get(globalThis, "navigation");
  if (nav instanceof EventTarget) nav.addEventListener("navigatesuccess", fn);
}

function whenDomReady(fn: () => void): void {
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", fn, { once: true });
  else fn();
}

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

  const hit = () => {
    const key = currentKey();
    if (firedFor === key) return;
    firedFor = key;
    clearTimeout(timer);
    timer = undefined;
    hiddenWatcher.reset();
    found();
  };
  const hiddenWatcher = createHiddenWatcher(hit);
  const observeShadow = (s: ShadowRoot) => {
    if (seenShadows.has(s)) return;
    seenShadows.add(s);
    observer.observe(s, WATCH);
  };
  const scan = (root: ParentNode) => scanRoot(root, (el) => hiddenWatcher.check(el), observeShadow);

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
        if (r.target instanceof HTMLInputElement && Element.prototype.matches.call(r.target, PASSWORD) && hiddenWatcher.check(r.target)) return hit();
        continue;
      }
      for (const n of r.addedNodes) if (n instanceof Element) schedule(n);
    }
  });

  onSpaNavigate(() => {
    if (firedFor === currentKey()) return;
    delay = SETTLE_MS;
    if (scan(document)) hit();
  });
  whenDomReady(() => {
    observer.observe(document, WATCH);
    if (scan(document)) hit();
  });
}

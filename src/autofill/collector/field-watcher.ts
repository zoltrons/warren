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
const NEW_PASSWORD = "input[autocomplete~=new-password]";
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

function scanDirectPasswords(root: ParentNode, selector: string, checkPassword: (el: HTMLInputElement) => boolean): boolean {
  if (root instanceof HTMLInputElement && Element.prototype.matches.call(root, selector) && checkPassword(root)) return true;
  const inputs = root instanceof Element ? Element.prototype.querySelectorAll.call(root, selector) : root.querySelectorAll(selector);
  for (const el of inputs) if (el instanceof HTMLInputElement && checkPassword(el)) return true;
  return false;
}

function scanHost(host: Element, selector: string, checkPassword: (el: HTMLInputElement) => boolean, observeShadow: (s: ShadowRoot) => void): boolean {
  if (!canHostShadow(host)) return false;
  const s = shadowOf(host);
  if (!s) return false;
  observeShadow(s);
  return scanRoot(s, selector, checkPassword, observeShadow);
}

/** Targeted check of `root` (and any shadow roots under it) without allocating `querySelectorAll("*")`. */
function scanRoot(root: ParentNode, selector: string, checkPassword: (el: HTMLInputElement) => boolean, observeShadow: (s: ShadowRoot) => void): boolean {
  if (scanDirectPasswords(root, selector, checkPassword)) return true;
  if (root instanceof Element && scanHost(root, selector, checkPassword, observeShadow)) return true;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n instanceof Element && scanHost(n, selector, checkPassword, observeShadow)) return true;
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

function createSettler(isDone: () => boolean, check: (root: ParentNode) => boolean, onHit: () => void) {
  let pending: Element[] = [];
  let overflow = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = SETTLE_MS;
  const settle = () => {
    timer = undefined;
    if (isDone()) return;
    const full = overflow;
    const roots = full ? [document] : pending;
    pending = [];
    overflow = false;
    if (roots.some((r) => (r === document || (r instanceof Element && r.isConnected)) && check(r))) return onHit();
    delay = full ? Math.min(delay * 2, MAX_SETTLE_MS) : SETTLE_MS;
  };
  return {
    schedule(el: Element) {
      if (isDone()) return;
      if (pending.length < MAX_PENDING) pending.push(el);
      else overflow = true;
      if (timer === undefined) timer = setTimeout(settle, delay);
    },
    clear() { clearTimeout(timer); timer = undefined; },
    resetDelay() { delay = SETTLE_MS; },
  };
}

/**
 * Calls `found` once per page URL when a visible password field appears (and once more on the same URL if a visible
 * `autocomplete="new-password"` field appears later, e.g. after an in-place re-auth step). Re-arms on SPA navigations.
 */
export function watchForPasswordField(found: () => void): void {
  let firedFor = "";
  let firedNew = "";
  const seenShadows = new WeakSet<ShadowRoot>();

  const isDone = (key = currentKey()) => firedFor === key && firedNew === key;
  const activeSelector = (key = currentKey()) => (firedFor === key ? NEW_PASSWORD : PASSWORD);

  const hit = () => {
    const key = currentKey();
    if (isDone(key)) return;
    const wasPass = firedFor === key;
    firedFor = key;
    settler.clear();
    hiddenWatcher.reset();
    if (wasPass || scan(document, NEW_PASSWORD)) {
      firedNew = key;
      hiddenWatcher.reset();
    }
    found();
  };
  const hiddenWatcher = createHiddenWatcher(hit);
  const observeShadow = (s: ShadowRoot) => {
    if (seenShadows.has(s)) return;
    seenShadows.add(s);
    observer.observe(s, WATCH);
  };
  const scan = (root: ParentNode, selector = activeSelector()) => scanRoot(root, selector, (el) => hiddenWatcher.check(el), observeShadow);
  const settler = createSettler(() => isDone(), (r) => scan(r), hit);

  const observer = new MutationObserver((records) => {
    if (isDone()) return;
    const selector = activeSelector();
    for (const r of records) {
      if (r.type === "attributes") {
        if (r.target instanceof HTMLInputElement && Element.prototype.matches.call(r.target, selector) && hiddenWatcher.check(r.target)) return hit();
        continue;
      }
      for (const n of r.addedNodes) if (n instanceof Element) settler.schedule(n);
    }
  });

  onSpaNavigate(() => {
    if (isDone()) return;
    settler.resetDelay();
    if (scan(document)) hit();
  });
  whenDomReady(() => {
    observer.observe(document, WATCH);
    if (scan(document)) hit();
  });
}

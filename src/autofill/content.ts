// Content script on every http(s) page and frame, right after page.js. It watches for focus and for a
// first password field, and scans nothing else. For login, card and identity fields it shows Warren's
// inline menu, an extension iframe (menu.html) the page cannot read; what a field is, the list and the fill
// come from the service worker. It also reports submitted logins so Warren can offer to save or update
// them (bar.html, top frame only). Bundled as a classic script and kept small.
import { watchForPasswordField } from "./collector/field-watcher.ts";
import { deepAll, shadowOf, up } from "./collector/shadow-dom.ts";
import type { PageApi } from "./page.ts";
import { fieldAt, fieldName, fieldOf, picking, startPicker, stopPicker } from "./picker.ts";

type Rect = { x: number; y: number; w: number; h: number };
type Box = { left: number; top: number; bottom: number; width: number };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isPageApi = (v: unknown): v is PageApi => isRecord(v) && typeof v.collectActive === "function";
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
const notify = (msg: Record<string, unknown>) => void chrome.runtime.sendMessage(msg).catch(() => undefined);

const rawApi: unknown = Reflect.get(globalThis, "warren");
if (!isPageApi(rawApi)) throw new Error("warren page API missing");
const api = rawApi;

const MENU_TYPES = ["text", "email", "tel", "", "search", "number", "password"];
const SUBMIT_BTN_RE = /log.?in|sign.?(in|up)|regist|create|continue|next|submit|giri[sş]|kay[iı]t|devam/;
const HOST_BASE_CSS = "all:initial!important;position:fixed!important;z-index:2147483647!important;display:block!important;opacity:1!important;transform:none!important;filter:none!important;";

/** Fast skip for plain search boxes with no autofill autocomplete token, avoiding SW wakeups on search bars. */
const isPlainSearch = (el: HTMLInputElement) => el.type === "search" && /^(?:|on|off)$/i.test(el.getAttribute("autocomplete")?.trim() ?? "");

/** Only a field that can type a value is worth asking the service worker about. */
const askable = (el: Element | undefined): el is HTMLInputElement =>
  el instanceof HTMLInputElement && !el.disabled && !el.readOnly && MENU_TYPES.includes(el.type) && !isPlainSearch(el);

const isDeferredReadOnly = (el: Element | undefined): el is HTMLInputElement =>
  el instanceof HTMLInputElement && el.readOnly && !el.disabled && MENU_TYPES.includes(el.type) && !isPlainSearch(el);

const eventElement = (e: Event): Element | undefined => {
  const first = e.composedPath()[0];
  return first instanceof Element ? first : undefined;
};

/** The focused element, looking inside shadow roots (closed ones too). */
function active(): Element | null {
  let a = document.activeElement;
  for (let next = a && shadowOf(a)?.activeElement; next; next = shadowOf(next)?.activeElement) a = next;
  return a;
}

/** The element an event is about: inside a closed shadow root the event shows only its host, so ask the focus. */
function targetOf(e: Event): Element | undefined {
  const t = eventElement(e);
  return !t || t === host || !shadowOf(t) || t.shadowRoot ? t : (active() ?? t);
}

// ---------- inline menu ----------

/**
 * Where the menu goes: inside the modal the field is in, or the page. A modal <dialog> makes everything outside it inert,
 * and focus-trapping modals pull focus back from anything outside them, so a menu next to them takes no click or key.
 */
function containerOf(el: Element): Element {
  for (let n: Element | null = el; n; n = up(n))
    if (n.matches('dialog:modal, [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) return n;
  return document.documentElement;
}

/**
 * The top layer: above modals, popovers and fullscreen elements, and positioned against the viewport whatever the
 * page sets on its ancestors (a transform or filter on <html> would otherwise move a fixed element).
 */
function raise(el: HTMLElement) {
  try {
    if (el.isConnected && !el.matches(":popover-open")) el.showPopover();
  } catch {
    // The page removed the popover attribute: the menu stays where z-index puts it.
  }
}

/** Chrome's own autofill dropdown and bubbles fade in/out; nothing animates when the user asked for less motion. */
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const appear = (el: HTMLElement) => {
  if (!reducedMotion()) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100, easing: "cubic-bezier(.2,0,0,1)" });
};

function fadeRemove(h: HTMLElement | undefined, f: HTMLIFrameElement | undefined) {
  if (!h || !f || reducedMotion()) return h?.remove();
  f.style.pointerEvents = "none";
  f.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: "cubic-bezier(.3,0,.8,.15)" }).finished.then(
    () => h.remove(),
    () => h.remove(),
  );
}

function mountOverlay(opts: { tag: string; hostCss: string; src: string; frameCss: string; container: Element; allow?: string }) {
  const el = document.createElement(opts.tag);
  el.popover = "manual";
  el.style.cssText = HOST_BASE_CSS + opts.hostCss;
  const f = document.createElement("iframe");
  f.src = opts.src;
  if (opts.allow) f.allow = opts.allow;
  f.style.cssText = opts.frameCss;
  const shadow = el.attachShadow({ mode: "closed" });
  shadow.append(f);
  opts.container.append(el);
  raise(el);
  appear(f);
  return { host: el, frame: f, shadow };
}

let host: HTMLElement | undefined;
let frame: HTMLIFrameElement | undefined;
/** The field the menu is under; in the top frame, for a menu drawn for a child frame, that frame's <iframe>. */
let anchor: HTMLElement | undefined;
/** Top frame only: the field's box inside `anchor` (that frame's own coordinates), for a menu drawn for it. */
let remote: Rect | undefined;
/** Child frame: the field whose menu the top frame draws (there is no host here then). */
let drawnAbove: HTMLInputElement | undefined;
/** Child frame: the last such field, which Escape in the top frame's menu focuses again. */
let lastAbove: HTMLInputElement | undefined;
let dismissed: HTMLInputElement | undefined;
/**
 * Per-document secret handed to the menu frame it opens. The menu is inside a closed shadow root, so
 * the page cannot read this; a menu the page frames itself does not have it and is refused.
 * (crypto.getRandomValues, not randomUUID: content scripts also run on plain-http pages.)
 */
const nonce = crypto.getRandomValues(new Uint8Array(16)).toHex();
/** Focus generation: an in-flight open() must not reopen the menu after a newer focus or close. */
let gen = 0;
/** Last login field focused, also when the menu had nothing to offer: a later passkey request reopens it. */
let focusedLogin: HTMLInputElement | undefined;
/** The fill itself focuses fields: do not reopen the menu right away. */
let quietUntil = 0;

/** Where the menu's field is, in this document's viewport. */
function anchorBox(a: HTMLElement): Box {
  const r = a.getBoundingClientRect();
  if (!remote) return r;
  // The child frame's viewport starts inside the <iframe>'s border and padding.
  const cs = getComputedStyle(a);
  const [x, y] = [r.left + a.clientLeft + parseFloat(cs.paddingLeft), r.top + a.clientTop + parseFloat(cs.paddingTop)];
  // A frame cannot put its menu outside its own box (over the rest of the page).
  const top = clamp(y + remote.y, r.top, r.bottom);
  return { left: clamp(x + remote.x, r.left, r.right), top, bottom: clamp(y + remote.y + remote.h, top, r.bottom), width: Math.min(remote.w, r.width) };
}

function viewportSize(): [number, number] {
  // Quirks-mode pages report the full document height on documentElement, not the viewport.
  const root = document.compatMode === "BackCompat" ? document.body : document.documentElement;
  return [visualViewport?.width ?? (root.clientWidth || innerWidth), visualViewport?.height ?? (root.clientHeight || innerHeight)];
}

function menuLayout(r: Box, f: HTMLIFrameElement | undefined) {
  const [vw, vh] = viewportSize();
  const height = f ? parseFloat(f.style.height) || 0 : 0;
  const width = Math.min(clamp(r.width, 300, 420), Math.max(vw - 8, 200));
  // Under the field, like Chrome's dropdown; above it when it would clip below and fits better above.
  const availBelow = Math.max(44, vh - r.bottom - 8);
  const availAbove = Math.max(44, r.top - 8);
  const preferAbove = r.bottom + 4 + height > vh && (height <= availAbove || availAbove > availBelow);
  const maxHeight = Math.floor(preferAbove ? availAbove : availBelow);
  const shownH = Math.min(height, maxHeight);
  const y = preferAbove ? Math.max(4, r.top - 4 - shownH) : r.bottom + 4;
  return { top: `${y}px`, left: `${Math.max(4, Math.min(r.left, vw - width - 4))}px`, width: `${width}px`, maxHeight: `${maxHeight}px` };
}

const isBoxOffscreen = (r: Box) => !r.width || r.bottom < 0 || r.top > innerHeight;
const hostMoved = (h: HTMLElement, top: string, left: string) => Boolean(h.style.top && (h.style.top !== top || h.style.left !== left));

function place() {
  const [h, a] = [host, anchor];
  if (!h || !a) return;
  // The page cleared its DOM (a single-page app re-rendering): no menu to move, and its field may be gone.
  if (!h.isConnected || !a.isConnected) return close();
  const r = anchorBox(a);
  if (isBoxOffscreen(r)) return close();
  const { top, left, width, maxHeight } = menuLayout(r, frame);
  // A page can move the menu under the cursor: the frame restarts its click guard (guardClicks) on every move.
  if (hostMoved(h, top, left)) frame?.contentWindow?.postMessage("moved", "*");
  // The host's `all:initial!important` outranks anything set here without !important.
  h.style.setProperty("top", top, "important");
  h.style.setProperty("left", left, "important");
  h.style.setProperty("width", width, "important");
  if (frame) frame.style.maxHeight = maxHeight;
}

/** The field moves without a scroll (an error line above it, a banner): the menu follows. */
const follow = new ResizeObserver(() => place());

/** The top frame draws (or drops) the menu for a child frame: see inline.ts `inlineRemote`. */
const toTop = (msg: Record<string, unknown>): Promise<unknown> => chrome.runtime.sendMessage({ type: "inlineRemote", ...msg }).catch(() => undefined);

/**
 * Top frame: which window posted a handshake token. A child frame posts a fresh token to its parent and hands the same
 * token to the worker, so the top frame can tell which of its <iframe>s asks, without a frame-id API.
 */
const frameTokens = new Map<string, Set<MessageEventSource>>();
if (window === top) {
  addEventListener("message", (e) => {
    const d: unknown = e.data;
    const t = isRecord(d) ? d.warrenFrame : undefined;
    if (typeof t !== "string" || t.length !== 32 || !e.source) return;
    if (frameTokens.size >= 16) frameTokens.clear(); // a page posting tokens in a loop costs only its own menu
    frameTokens.set(t, (frameTokens.get(t) ?? new Set()).add(e.source));
  });
}

function close() {
  gen++;
  if (drawnAbove) void toTop({ op: "hide" });
  drawnAbove = undefined;
  fadeRemove(host, frame);
  host = frame = anchor = remote = undefined;
  follow.disconnect();
  removeEventListener("scroll", place, true);
  removeEventListener("resize", place);
}

/** The menu frame under `a` (the field, or a child frame's <iframe>), `height` px tall, for the document with `secret`. */
function draw(a: HTMLElement, height: number, secret: string) {
  anchor = a;
  // Concentric radius (8 px row + 4 px frame padding = 12 px) and Material elevation 2 shadow.
  const frameCss = `all:initial;display:block;width:100%;height:${height}px;border:0;border-radius:12px;box-shadow:0 0 0 1px rgba(128,128,128,.16),0 1px 2px rgba(0,0,0,.3),0 2px 6px 2px rgba(0,0,0,.15);color-scheme:normal`;
  const ui = mountOverlay({ tag: "warren-menu", hostCss: "", src: `${chrome.runtime.getURL("menu.html")}#${secret}`, frameCss, container: containerOf(a), allow: "clipboard-write" });
  host = ui.host;
  frame = ui.frame;
  // Screen readers stay in the page's field: a live region tells them the menu is there and how to reach it. Filled
  // after insertion, since a live region announces changes, not its first text.
  const say = document.createElement("span");
  say.setAttribute("role", "status");
  say.style.cssText = "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
  ui.shadow.append(say);
  setTimeout(() => (say.textContent = chrome.i18n.getMessage("inlineMenuOpened")), 100);
  place();
  follow.observe(a);
  follow.observe(document.documentElement);
  addEventListener("scroll", place, true);
  addEventListener("resize", place);
}

/** The field a request is in flight for: the click that focused it must not ask again. */
let opening: HTMLInputElement | undefined;

async function open(el: HTMLInputElement) {
  if (anchor === el && !host?.isConnected) close(); // the page removed the menu: this focus opens a new one
  if (anchor === el || drawnAbove === el || opening === el || dismissed === el || Date.now() < quietUntil) return;
  const mine = ++gen;
  const details = api.collectActive(el);
  opening = el;
  try {
    await show(el, mine, details);
  } finally {
    if (opening === el) opening = undefined;
  }
}

function parseFocusReply(raw: unknown): { rows: number; footer?: boolean; kind?: string } | undefined {
  if (!isRecord(raw) || !isRecord(raw.data) || typeof raw.data.rows !== "number") return undefined;
  return { rows: raw.data.rows, footer: raw.data.footer === true, kind: typeof raw.data.kind === "string" ? raw.data.kind : undefined };
}

/** A frame too small for the menu (a payment form's one-field iframes) has the top frame draw it over the page. */
async function showInTopFrame(el: HTMLInputElement, height: number): Promise<boolean> {
  if (window === top || parent !== top) return false;
  const box = el.getBoundingClientRect();
  if (box.bottom + 4 + height <= innerHeight && innerWidth >= 300) return false;
  const mine2 = gen;
  // Only a frame right under the top one: its parent is the top frame, which reads the token's sender.
  const token = crypto.getRandomValues(new Uint8Array(16)).toHex();
  parent.postMessage({ warrenFrame: token }, "*");
  const res = await toTop({ op: "show", token, rect: { x: box.left, y: box.top, w: box.width, h: box.height }, height });
  const shown = isRecord(res) && res.data === true;
  if (mine2 !== gen || active() !== el) {
    if (shown) void toTop({ op: "hide" });
    return true;
  }
  if (!shown) return false;
  drawnAbove = lastAbove = el;
  return true;
}

async function show(el: HTMLInputElement, mine: number, details: ReturnType<typeof api.collectActive>) {
  const r = parseFocusReply(await chrome.runtime.sendMessage({ type: "inlineFocus", nonce, details }).catch(() => undefined));
  if (r?.kind === "login") api.setFocused((focusedLogin = el)); // read by the fill
  if (mine !== gen) return;
  // rows = 0: nothing to offer (no matches, not logged in, not a field we fill), so stay out of the way.
  if (!r?.rows) {
    if (el !== anchor) close();
    return;
  }
  if (active() !== el || Date.now() < quietUntil) return;
  close();
  // Row metrics come from the menu's own CSS (popup.css, body.frame): 44 px rows, 4 px frame padding, a 45 px footer.
  const height = Math.min(r.rows, 5) * 44 + 8 + (r.footer ? 45 : 0);
  if (await showInTopFrame(el, height)) return;
  draw(el, height, nonce);
}

/**
 * The user's own last pointer press or Tab. A page can focus a field from script and measure the menu it gets
 * (how many cards, locked or not): only a focus the user caused opens one.
 */
let gesture: { target: Element | undefined; at: number; x?: number; y?: number } = { target: undefined, at: 0 };
addEventListener("pointerdown", (e) => e.isTrusted && (gesture = { target: eventElement(e), at: Date.now(), x: e.clientX, y: e.clientY }), true);
addEventListener("keydown", (e) => e.isTrusted && e.key === "Tab" && (gesture = { target: undefined, at: Date.now() }), true);
/** The press landed on the field's box: a floating label or icon drawn over it took the press, the page focused it. */
const pressedOn = (el: Element) => {
  const r = el.getBoundingClientRect();
  return gesture.x !== undefined && gesture.y !== undefined && gesture.x >= r.left && gesture.x <= r.right && gesture.y >= r.top && gesture.y <= r.bottom;
};
/** A press on a closed shadow root reports only its host: it counts for the fields inside that root. */
const closedHostOf = (a: Element, el: Element) => {
  if (a.shadowRoot || !shadowOf(a)) return false;
  for (let n: Element | null = el; n; n = up(n)) if (n === a) return true;
  return false;
};
const userFocused = (el: HTMLInputElement) => {
  const t = gesture.target;
  return Date.now() - gesture.at < 1000 && (!t || el.contains(t) || pressedOn(el) || closedHostOf(t, el) || [...(el.labels ?? [])].some((l) => l.contains(t)));
};

addEventListener("focusin", (e) => {
  const el = targetOf(e); // fields inside shadow roots too
  if (!el || el === host || picking()) return; // focus moved into our menu, or the user is pointing at fields
  if (el !== dismissed) dismissed = undefined; // Escape holds for this visit to the field, as Chrome's dropdown does
  if (askable(el) && userFocused(el)) return void open(el);
  if (el !== anchor) close();
  // Anti-autofill trick: `<input readonly onfocus="this.removeAttribute('readonly')">` clears readOnly after capture.
  if (isDeferredReadOnly(el) && userFocused(el)) setTimeout(() => active() === el && askable(el) && void open(el), 0);
}, true);

addEventListener("focusout", () =>
  setTimeout(() => {
    // Not when focus went to a field whose menu is on its way (Tab): that open() must not be cancelled.
    const now = active();
    if (document.activeElement !== host && now !== anchor && now !== opening) close();
  }), true);

function handleArrowDown(e: KeyboardEvent, field: Element | undefined): boolean {
  if (!e.isTrusted || e.altKey) return false;
  if (frame && field === anchor) { e.preventDefault(); frame.focus(); return true; }
  if (drawnAbove && field === drawnAbove) { e.preventDefault(); void toTop({ op: "focus" }); return true; }
  // ArrowDown in a field without its menu (closed with Escape) opens it, as it does Chrome's dropdown.
  if (!host && !drawnAbove && askable(field) && active() === field) { dismissed = undefined; void open(field); return true; }
  return false;
}

addEventListener("keydown", (e) => {
  if (picking()) return;
  if (e.key === "Escape" && (host || drawnAbove)) {
    dismissed = drawnAbove ?? (anchor instanceof HTMLInputElement ? anchor : undefined);
    close();
  }
  const field = targetOf(e);
  // ArrowDown moves into the open menu, like a native autocomplete list; its first row takes focus (menu.ts).
  if (e.key === "ArrowDown" && handleArrowDown(e, field)) return;
  // The form Enter submits, like a click or a submit event: not a filled form next to it (a password change).
  if (e.key === "Enter" && field instanceof HTMLInputElement && api.isPasswordField(field)) report(field.form);
}, true);

// Typing hides the menu so it does not cover the form, as Bitwarden's does; emptying the field brings it back. Only the
// user's own typing: a fill's input events are not trusted. (No filtering by what was typed: a page could measure the
// menu shrink letter by letter and spell out a saved username.)
addEventListener("input", (e) => {
  const el = targetOf(e);
  if (!e.isTrusted || picking() || !askable(el) || el === dismissed) return;
  if (el.value) { if (el === anchor || el === drawnAbove) close(); }
  else if (active() === el) void open(el);
}, true);

// Escape (or ArrowUp past the first row) in the menu hands focus back to its field. Only our frame's own window
// counts as the sender: a page posting the same text gets nothing.
addEventListener("message", (e) => {
  const d: unknown = e.data;
  // The save bar reports its content height (bar.ts) so the frame fits it, as Chrome's bubble does.
  if (barFrame && e.source === barFrame.contentWindow && isRecord(d) && typeof d.barHeight === "number") {
    barFrame.style.height = `${clamp(d.barHeight, 64, 340)}px`;
    return;
  }
  if (!frame || e.source !== frame.contentWindow || d !== "warren:back") return;
  const el = anchor;
  // A menu drawn for a child frame: focus goes back into that frame, which refocuses its field (inlineBack).
  if (remote) { close(); el?.focus(); void toTop({ op: "back" }); return; }
  dismissed = el instanceof HTMLInputElement ? el : undefined;
  close();
  el?.focus();
});

function maybeReportButtonClick(el: Element): void {
  // Submit buttons (a <button> without a type is one), and the plain buttons single-page apps use when
  // they say what they do; not "show password" toggles and the like. The click may land on a child.
  const b = el.closest("button,input[type=submit],[role=button]");
  if (!b) return;
  const ctrl = b instanceof HTMLButtonElement || b instanceof HTMLInputElement ? b : undefined;
  const btnText = (b.textContent || ctrl?.value || "").toLowerCase().replace(/\u0307/g, "");
  if (ctrl?.type === "submit" || SUBMIT_BTN_RE.test(btnText)) setTimeout(() => report(ctrl?.form ?? b.closest("form")));
}

// A click reopens a menu that was dismissed with Escape.
addEventListener("click", (e) => {
  if (picking()) return;
  const el = targetOf(e);
  if (!el) return;
  if (e.isTrusted && el === dismissed) { dismissed = undefined; if (askable(el)) void open(el); }
  else if (e.isTrusted && (el !== anchor || !host?.isConnected) && askable(el) && active() === el) void open(el); // focused by the page (autofocus): the user's click opens it
  maybeReportButtonClick(el);
}, true);

addEventListener("submit", (e) => {
  const t = eventElement(e);
  report(t instanceof HTMLFormElement ? t : undefined);
}, true);

// ---------- autofill on page load ----------

/** The service worker decides whether anything is filled (setting, lock, matches). */
const offerPageLoad = () => notify({ type: "pageLoad" });

// Once per document, when its first password field exists, however late a single-page app renders it. A
// prerendered page (speculation rules) is not shown yet: nothing is filled before the user sees it.
if (Reflect.get(document, "prerendering") === true) document.addEventListener("prerenderingchange", () => watchForPasswordField(offerPageLoad), { once: true });
else watchForPasswordField(offerPageLoad);
// bfcache returns, like the official autofiller.
addEventListener("pageshow", (e) => { if (e.persisted && api.hasPasswordField()) offerPageLoad(); });

// ---------- save / update detection ----------

const REPORT_GAP_MS = 5000;
let reported = "";
let lastReport = 0;

function report(form?: HTMLFormElement | null) {
  // A page can fire submit events itself, and whether the bar appears tells it if a guessed password
  // matches the saved one: only a real gesture counts, and only one guess per REPORT_GAP_MS.
  if (!navigator.userActivation.isActive) return;
  const login = api.readLogin(form) ?? api.readIdentifier(form);
  if (!login) return;
  const key = `${login.username}\n${login.password}`;
  // An account name alone shows no bar, so it is no oracle and must not hold back the password step after it.
  if (login.password) {
    if (key === reported || Date.now() - lastReport < REPORT_GAP_MS) return;
    reported = key;
    lastReport = Date.now();
  }
  notify({ type: "loginSubmitted", username: login.username, password: login.password, usernames: login.usernames ?? [] });
}

// ---------- "Copy custom field name" ----------

/** A menu can only be told about an element while it opens. Only the user's own right click counts. */
let rightClicked: ReturnType<typeof fieldOf>;
addEventListener("contextmenu", (e) => {
  // A floating label over the field takes the right click too.
  if (e.isTrusted) rightClicked = fieldOf(eventElement(e)) ?? fieldAt(e.clientX, e.clientY);
}, true);

// ---------- messages from the service worker ----------

let bar: HTMLElement | undefined;
let barFrame: HTMLIFrameElement | undefined;

const isRect = (v: unknown): v is Rect =>
  isRecord(v) && typeof v.x === "number" && typeof v.y === "number" && typeof v.w === "number" && typeof v.h === "number";

const findFrameOwner = (sources: Set<MessageEventSource>) =>
  deepAll(document, "iframe, frame").find(
    (f): f is HTMLIFrameElement | HTMLFrameElement =>
      (f instanceof HTMLIFrameElement || f instanceof HTMLFrameElement) && f.contentWindow !== null && sources.has(f.contentWindow),
  );

/** A menu the top frame draws for a child frame's field (inline.ts `inlineRemote`). */
async function showRemoteMenu(msg: Record<string, unknown>, reply: (r: boolean) => void): Promise<void> {
  if (typeof msg.token !== "string" || !isRect(msg.rect) || typeof msg.height !== "number" || typeof msg.nonce !== "string") return reply(false);
  // The frame's handshake (`warrenFrame`) may land a moment after the worker's message.
  for (let i = 0; i < 20 && !frameTokens.has(msg.token); i++) await new Promise((r) => setTimeout(r, 10));
  const sources = frameTokens.get(msg.token);
  frameTokens.delete(msg.token);
  // Exactly one window sent it, and it is a frame of this document (not a sibling repeating the token).
  const owner = sources?.size === 1 ? findFrameOwner(sources) : undefined;
  if (!owner) return reply(false);
  close();
  remote = msg.rect;
  draw(owner, msg.height, msg.nonce);
  reply(true);
}

function showBar(token: string): void {
  // Rebuilt on every show so the frame always carries the current save's token.
  bar?.remove();
  // Chrome's bubble: 12 px radius, Material elevation 3; the height follows the content (bar.ts).
  const ui = mountOverlay({
    tag: "warren-bar",
    hostCss: "top:12px!important;right:12px!important;width:380px!important;max-width:calc(100vw - 24px)!important",
    src: `${chrome.runtime.getURL("bar.html")}#${token}`,
    frameCss: "all:initial;display:block;width:100%;height:208px;border:0;border-radius:12px;box-shadow:0 0 0 1px rgba(128,128,128,.16),0 1px 3px rgba(0,0,0,.3),0 4px 8px 3px rgba(0,0,0,.15);color-scheme:normal",
    container: document.documentElement,
  });
  bar = ui.host;
  barFrame = ui.frame;
}

function hideBar() {
  const [b, f] = [bar, barFrame];
  bar = barFrame = undefined;
  fadeRemove(b, f);
}

function refreshPasskeyMenu(): void {
  // A website waiting on a conditional passkey request appeared (or went away): refresh the menu. The
  // field may not have had a menu yet (no matching logins when it was focused), so fall back to it.
  const el = (anchor instanceof HTMLInputElement ? anchor : drawnAbove) ?? (focusedLogin && active() === focusedLogin ? focusedLogin : undefined);
  if (!el) return;
  close();
  void open(el);
}

const COMMANDS: Record<string, (msg: Record<string, unknown>) => void> = {
  // The field's frame lost focus: not when it went to the menu (a click or ArrowDown into it).
  inlineHide: () => { if (window === top && remote && document.activeElement !== host) close(); },
  inlineMenuFocus: () => { if (window === top && remote) frame?.focus(); },
  inlineBack: () => { if (lastAbove) { dismissed = lastAbove; lastAbove.focus(); } },
  inlineClose: () => { stopPicker(); quietUntil = Date.now() + 1000; close(); }, // also how a lock reaches every tab
  pickerStop: () => stopPicker(),
  passkeyAvailable: refreshPasskeyMenu,
  barShow: (m) => { if (window === top) showBar(typeof m.token === "string" ? m.token : ""); },
  barHide: hideBar,
};

chrome.runtime.onMessage.addListener((msg: unknown, _sender, reply: (r: string | boolean) => void) => {
  if (!isRecord(msg) || typeof msg.type !== "string") return undefined;
  if (msg.type === "inlineShow" && window === top) { void showRemoteMenu(msg, reply); return true; }
  if (msg.type === "clickedFieldName") { reply(rightClicked ? fieldName(rightClicked, api) : ""); return undefined; }
  // "Paste here" / a made-up answer write into the field the user right-clicked, not the last login field focused.
  if (msg.type === "focusClickedField") { if (rightClicked) api.setFocused(rightClicked); reply(!!rightClicked); return undefined; }
  if (msg.type === "pickerStart") {
    close();
    startPicker(api, (field) => notify({ type: "fieldPicked", name: "", fieldType: "", ...field }));
    reply("");
    return undefined;
  }
  if (Object.hasOwn(COMMANDS, msg.type)) COMMANDS[msg.type]?.(msg);
  return undefined;
});

// A page kept in the back/forward cache misses a lock's teardown (invariant 14): its menu and bar, which show item
// names, go before it is stored.
addEventListener("pagehide", (e) => {
  if (!e.persisted) return;
  const h = host;
  if (h) close();
  h?.remove(); // now, not after the fade: an animation in a cached page would finish only on its return
  bar?.remove();
  bar = barFrame = undefined;
});

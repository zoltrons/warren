import type { FrameRequest, Request, Response } from "../shared/messages.ts";
import { fold } from "../shared/search.ts";
import { icon } from "./icons.ts";

const msgCache = new Map<string, string>();
export function t(key: string, ...subs: string[]): string {
  if (!subs.length) {
    const cached = msgCache.get(key);
    if (cached !== undefined) return cached;
    const value = chrome.i18n.getMessage(key) || key;
    msgCache.set(key, value);
    return value;
  }
  return chrome.i18n.getMessage(key, subs) || key;
}

// Dates and plurals follow the language the strings came in (`uiLocale` of the messages file the browser picked),
// not the browser's: a sentence never mixes "Deletes" with "5 Kas 2026".
export const UI_LOCALE = t("uiLocale") === "uiLocale" ? "en" : t("uiLocale");
if (typeof document !== "undefined") document.documentElement.lang = UI_LOCALE; // screen readers read it in that language
const pluralRules = new Intl.PluralRules(UI_LOCALE);
/** `key` with the count `n` in it, or `key_one` when English says "1 site", not "1 sites". */
export const plural = (key: string, n: number): string =>
  pluralRules.select(n) === "one" ? t(`${key}_one`, String(n)) : t(key, String(n));

/** A date as people read it: no seconds. */
export const when = (v: string | number): string => new Date(v).toLocaleString(UI_LOCALE, { dateStyle: "medium", timeStyle: "short" });
const relative = new Intl.RelativeTimeFormat(UI_LOCALE, { numeric: "auto" });
const UNITS = [["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000]] as const;
/** "2 minutes ago", "yesterday"; the date (`when`) once it is over a week old. */
export function ago(at: number, now = Date.now()): string {
  const ms = at - now;
  if (-ms > 7 * 86_400_000) return when(at);
  const unit = UNITS.find(([, size]) => Math.abs(ms) >= size);
  return unit ? relative.format(Math.round(ms / unit[1]), unit[0]) : relative.format(0, "minute");
}
/** The date alone, in the same style as `when`. */
export const day = (v: string | number): string => new Date(v).toLocaleDateString(UI_LOCALE, { dateStyle: "medium" });

// Theme is a per-device UI preference (localStorage of the extension origin, shared by popup, panel and
// the in-page frames); applied before the first render to avoid a flash.
/**
 * Whether every word of `query` begins a word of `text`, case- and accent-blind: "kilit" finds "Kilit", "lock"
 * finds "Auto-lock" but not "Blocked".
 */
export function wordsStartWith(text: string, query: string): boolean {
  const words = fold(text).split(/[^\p{L}\p{N}]+/u);
  return fold(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .every((q) => words.some((w) => w.startsWith(q)));
}

export const THEMES = ["system", "light", "dark", "black"] as const;
export type UiPrefKey = "theme" | "width" | "compact" | "motion" | "breachSave" | "defaultAsked" | "attentionBanner" | "noticeSeen" | "attentionSeen";
export const savedTheme = (): string => uiPref("theme");
/** Popup width, compact rows and animations: per-device like the theme, as data-* on <html>. */
export const WIDTHS = ["default", "wide", "extraWide"] as const;
export function uiPref(key: UiPrefKey): string {
  const fallback = { theme: "system", width: "default", compact: "off", motion: "on", breachSave: "off", defaultAsked: "no", attentionBanner: "on", noticeSeen: "0", attentionSeen: "0" }[key];
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
export function setUiPref(key: UiPrefKey, value: string) {
  localStorage.setItem(key, value);
  applyTheme();
}
export function applyTheme(theme = savedTheme()) {
  const d = document.documentElement.dataset;
  if (theme === "system") delete d.theme;
  else d.theme = theme;
  // The passkey window is opened 400 px wide (PASSKEY_WIDTH): a wider body would cut its buttons off.
  d.width = new URLSearchParams(location.search).has("passkey") ? "default" : uiPref("width");
  d.compact = uiPref("compact");
  d.motion = uiPref("motion");
}
applyTheme();

declare const E2E: boolean;

/**
 * For frames the content script embeds in a website: ignore clicks unless the browser reports the frame
 * as really visible (IntersectionObserver v2: not transparent, transformed away or covered) for 300 ms,
 * so a page cannot hide it under the cursor and harvest a click (clickjacking).
 */
export function guardClicks(): void {
  if (typeof E2E !== "undefined" && E2E) return;
  let since = 0;
  // trackVisibility / delay are Chromium-only and missing from lib.dom.
  const opts: IntersectionObserverInit & { trackVisibility: boolean; delay: number } = { threshold: 0.5, trackVisibility: true, delay: 100 };
  new IntersectionObserver((es) => {
    const entry: (IntersectionObserverEntry & { isVisible?: boolean }) | undefined = es.at(-1);
    since = entry?.isVisible ? since || Date.now() : 0;
  }, opts).observe(document.body);
  // The menu moved (content.ts place()): visible, but not where it was. Anyone may send this; it only delays clicks.
  addEventListener("message", () => {
    if (since) since = Date.now();
  });
  addEventListener(
    "click",
    (e) => {
      if (since && Date.now() - since >= 300) return;
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    true,
  );
}

const nearby = new Map<Element, () => void>();
// Seen in the page once: only such a row, now out of it, was dropped by a re-render (not built and attached later).
const attached = new WeakSet<Element>();
let nearObserver: IntersectionObserver | undefined;
/** Runs `run` once, when `el` first comes on screen: a long list asks only for what is shown, not one request per row. */
export function whenNear(el: Element, run: () => void): void {
  nearObserver ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.target.isConnected) attached.add(e.target);
        if (!e.isIntersecting) continue;
        nearby.get(e.target)?.();
        nearby.delete(e.target);
        nearObserver?.unobserve(e.target);
      }
      // Rows a re-render dropped never intersect again: let them go too.
      // shortcut: a row attached late and off screen, then dropped, stays watched until the popup closes; fine for one view's
      // rows. render() and list swaps call pruneNear(); a new path that drops rows without either must call it too.
      for (const [row] of nearby) {
        if (row.isConnected || !attached.has(row)) continue;
        nearby.delete(row);
        nearObserver?.unobserve(row);
      }
    },
  );
  nearby.set(el, run);
  nearObserver.observe(el);
}

/** Drops every detached element from the observer right after a render/list swap so old DOM trees can GC immediately. */
export function pruneNear(): void {
  for (const [row] of nearby) {
    if (row.isConnected) continue;
    nearby.delete(row);
    nearObserver?.unobserve(row);
  }
}

/** Releases all watched elements and disconnects the observer (e.g. on lock/logout, so no detached list stays alive). */
export function clearNear(): void {
  nearObserver?.disconnect();
  nearby.clear();
}

/** Animations are off: the user's system setting or Settings → Appearance. */
export const motionOff = (): boolean =>
  document.documentElement.dataset.motion === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Plays a row's exit (popup.css .leaving) before `remove` drops it from the state. A second removal while one is
 * playing is ignored: its captured index would point at the wrong row once the first is gone.
 */
export function leave(row: Element | null | undefined, remove: () => void): void {
  if (!row || motionOff()) return remove();
  if (document.querySelector(".leaving")) return;
  row.classList.add("leaving");
  setTimeout(remove, 120); // --fast
}

/** The row an add just rendered slides in (popup.css .entering). */
export const enter = (row: Element | null | undefined): void => row?.classList.add("entering");
/** The row a click came from (the click handler's own row, for leave()). */
export const rowOf = (e: Event, selector = ".row, .field-card"): Element | null =>
  e.currentTarget instanceof Element ? e.currentTarget.closest(selector) : null;

export const inputVal = (e: Event): string =>
  e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement ? e.target.value : "";
export const checkedOf = (e: Event): boolean => e.target instanceof HTMLInputElement && e.target.checked;
export const firstFile = (e: Event): File | undefined => (e.target instanceof HTMLInputElement ? e.target.files?.[0] : undefined);
/** A chosen file's content as base64; undefined when it cannot be read (moved or deleted since, or a folder). */
export const fileBase64 = (file: File): Promise<string | undefined> => file.arrayBuffer().then((b) => new Uint8Array(b).toBase64(), () => undefined);
/** Runs `run` after a pause of `ms` (`later`), or at once if a pause is still being waited for (`flush`). */
export function debounced(run: () => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => (clearTimeout(timer), (timer = undefined));
  const flush = () => {
    if (timer === undefined) return;
    cancel();
    run();
  };
  return { later: () => (cancel(), (timer = setTimeout(flush, ms))), flush, cancel };
}
export const detailsOpen = (e: Event): boolean => e.target instanceof HTMLDetailsElement && e.target.open;
export const targetEl = (e: Event): Element | null => (e.target instanceof Element ? e.target : null);
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** True in the side panel (sidepanel.html), false in the action popup or a tab. */
export const inPanel = document.body.classList.contains("panel");

export type Child = Node | string | false | null | undefined;
type EventHandler = { handle(e: Event): unknown }["handle"];
export type Props = Record<string, string | number | boolean | null | undefined | EventHandler>;

/** A checkbox drawn as an on/off switch (`.switch` in popup.css); the role makes screen readers say "switch". */
export function switchOf(input: HTMLInputElement): HTMLElement {
  input.setAttribute("role", "switch");
  return h("span", { class: "switch" }, input, h("span"));
}

// Attributes, not properties: `el.tabindex` (the property is tabIndex) would silently set nothing.
const ATTRS = new Set(["class", "style", "for", "role", "tabindex", "novalidate", "minlength"]);
const isAttr = (k: string) => ATTRS.has(k) || k.startsWith("aria-") || k.startsWith("data-");
const attrStr = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "");

function applyProp(el: HTMLElement, k: string, v: Props[string]): void {
  // Boolean false skips absent attributes/properties (disabled, hidden, checked), except spellcheck which defaults true.
  if (v === undefined || (v === false && k !== "spellcheck")) return;
  if (k === "class") el.className = attrStr(v);
  else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), (e) => { v(e); });
  else if (isAttr(k)) el.setAttribute(k, k === "novalidate" && v === true ? "" : attrStr(v));
  else Reflect.set(el, k, v);
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const k in props) {
    if (Object.hasOwn(props, k)) applyProp(el, k, props[k]);
  }
  for (const c of children) {
    if (c) el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

/**
 * A sideways chip row. A mouse wheel only scrolls vertically, so over the row it scrolls the row instead. The listener
 * sits on the row, not the document: a non-passive document wheel listener made every page scroll wait for the main thread.
 */
export function chipRow(props: Props, ...children: Child[]): HTMLDivElement {
  const row = h("div", { ...props, class: "chips scroll" }, ...children);
  row.addEventListener(
    "wheel",
    (e) => {
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY) || row.scrollWidth <= row.clientWidth) return;
      row.scrollLeft += e.deltaY;
      e.preventDefault();
    },
    { passive: false },
  );
  return row;
}

/** A slider whose filled part (popup.css, --fill) follows the thumb: `live` while it moves, `done` on release. */
export function rangeInput(label: string, [min, max]: readonly [number, number], value: number, live: (v: number) => void, done: (v: number) => void): HTMLInputElement {
  const input = h("input", { type: "range", min, max, value: String(value), "aria-label": label });
  const paint = (v: number) => {
    const ratio = max === min ? 0 : (v - min) / (max - min);
    input.style.setProperty("--fill", `${Math.round(Math.min(Math.max(ratio, 0), 1) * 100)}%`);
  };
  paint(value);
  input.addEventListener("input", () => {
    paint(Number(input.value));
    live(Number(input.value));
  });
  input.addEventListener("change", () => done(Number(input.value)));
  return input;
}

/**
 * A <select> with the app's own label and chevron. Native select text cannot be aligned
 * reliably, so the real control is transparent on top of a plain text label.
 */
export function withChevron(control: HTMLSelectElement): HTMLElement {
  const text = h("span", { class: "select-value", "aria-hidden": "true" });
  const sync = () => (text.textContent = control.selectedOptions[0]?.textContent ?? "");
  sync();
  control.addEventListener("change", sync);
  control.addEventListener("input", sync);
  return h("span", { class: "select" }, text, control, icon("chevronDown"));
}

export function searchBox(input: HTMLInputElement, reset: () => void, lead: Child = icon("search")) {
  input.setAttribute("aria-keyshortcuts", "/");
  input.title ||= t("searchShortcutHint");
  const hint = h("label", { for: input.id, "aria-hidden": "true" }, h("kbd", {}, "/"));
  const clear = h("button", {
    type: "button", class: "icon-btn sm", "aria-label": t("clearSearch"), title: t("clearSearch"),
    onclick: () => (reset(), input.focus()),
  }, icon("close"));
  return h("div", { class: "search" }, lead, input, hint, clear);
}

/** Says what is wrong on the field itself, in the browser's own bubble as for `required`; the next keystroke clears it. */
export function fieldError(id: string, text: string): void {
  const el = document.getElementById(id);
  if (!(el instanceof HTMLInputElement)) return;
  el.setCustomValidity(text);
  el.addEventListener("input", () => el.setCustomValidity(""), { once: true });
  el.reportValidity();
}

let doubled = false;
if (typeof addEventListener === "function") {
  addEventListener("click", (e) => { if (e.detail) doubled = e.detail > 1; }, true); // 0: a click from the keyboard
  addEventListener("keydown", (e) => (doubled = e.repeat && e.key === "Enter"), true); // a held Space clicks once, on release
}
/** The click being handled is the second of a double-click, or a held Enter: no answer to a "Click again to delete". */
export const isDoubleClick = (): boolean => doubled;

/** A field: its label and its value on one line (popup.css). */
export function labelled(id: string, label: string, control: HTMLElement, trailing?: Child, cls = ""): HTMLElement {
  (control.querySelector("select") ?? control).id = id; // a select is wrapped for its chevron: the label points at the select itself
  return h("div", { class: `field ${cls}` }, h("label", { for: id }, h("span", {}, label), control), trailing);
}

/** A password input's show/hide toggle: flips `type` in place so focus and caret stay put. */
export function revealToggle(input: HTMLInputElement): HTMLButtonElement {
  // Never let browser spellcheck or autocapitalize inspect or transmit revealed secrets.
  input.spellcheck = false;
  input.autocapitalize = "off";
  // Uses "Show/Hide password" rather than echoing the input's label so label-based selectors keep resolving to the input.
  const show = t("showPassword");
  const hide = t("hidePassword");
  const btn = h(
    "button",
    {
      type: "button",
      class: "icon-btn sm",
      disabled: input.disabled,
      "aria-label": show,
      title: show,
      "aria-pressed": "false",
      onclick: () => {
        const shown = input.type === "password";
        input.type = shown ? "text" : "password";
        const text = shown ? hide : show;
        btn.setAttribute("aria-label", text);
        btn.title = text;
        btn.setAttribute("aria-pressed", String(shown));
        btn.replaceChildren(icon(shown ? "eyeOff" : "eye"));
      },
    },
    icon("eye"),
  );
  return btn;
}

/** Wraps a standalone password input (inside a row or field card) with an inline show/hide button. */
export const withReveal = (input: HTMLInputElement): HTMLElement =>
  h("span", { class: "input-wrap" }, input, revealToggle(input));

/** Moves on with every lock or account change the screen goes through (popup.ts setState). */
let session = 0;
export const sessionNow = (): number => session;
export function newSession(): void {
  session++;
}

/**
 * An answer to a request asked before the screen's last lock or account change comes back as a `stale` error
 * instead of its data: a vault item, a code or an export from before a lock never lands on screen. `keepStale`: for
 * State answers, which popup.ts setState sorts out itself (a logout's answer comes after the lock it caused).
 */
export async function send<T>(req: Request | FrameRequest, keepStale = false): Promise<Response<T>> {
  const asked = session;
  let res: Response<T>;
  try {
    res = (await chrome.runtime.sendMessage<Request | FrameRequest, Response<T> | undefined>(req)) ?? { ok: false, error: t("errNoReply") };
  } catch (e) {
    res = { ok: false, error: errMsg(e) };
  }
  return keepStale || asked === session ? res : { ok: false, error: t("errStale"), code: "stale" };
}

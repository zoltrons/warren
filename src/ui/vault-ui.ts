// Shared vault UI building blocks: tiles, secret colorization, toast, copy, popover menu, layout primitives.
import { clipboardDigest } from "../shared/digest.ts";
import { website } from "../shared/url.ts";
import { cardMark } from "./card-mark.ts";
import { type Child, h, type Props, send, t, targetEl, UI_LOCALE, whenNear } from "./dom.ts";
import { cachedFavicon, type Favicon, isPublicIconHost, loadFavicon } from "./favicon.ts";
import { icon, type IconName } from "./icons.ts";
import { typeIcon } from "./vault-schema.ts";
import { type Ctx, settingsOf, st } from "./vault-shared.ts";

export function hue(s: string): number {
  let x = 0;
  for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return x % 360;
}

/** An absolute http(s) URL for `u`, or undefined when it is not one. */
export const webUrl = (u: string): string | undefined => website(u)?.href;

/** The server's icon service (`<server>/icons/<host>/icon.png`); unset when website icons are off. */
export let iconBase: string | undefined;
export const setIconBase = (base: string | undefined) => (iconBase = base);

export function iconUrl(uris: string[]): string | undefined {
  for (const u of iconBase ? uris : []) {
    const url = webUrl(u);
    if (!url) continue;
    const host = new URL(url).hostname;
    if (isPublicIconHost(host)) return `${iconBase}/${host}/icon.png`;
  }
  return undefined;
}

/** The palette's inks (popup.css --tile-*): a monogram takes one by its name, so a list reads as one family. */
const INKS = ["red", "green", "blue", "violet", "aqua", "yellow"] as const;

const graphemeSeg = new Intl.Segmenter(UI_LOCALE, { granularity: "grapheme" });
export const firstGrapheme = (name: string): string => {
  const first = graphemeSeg.segment(name.trim())[Symbol.iterator]().next().value?.segment ?? "";
  return first.toLocaleUpperCase(UI_LOCALE);
};

/** Batches asynchronous favicon tile swaps into one animation frame so fast scrolling avoids per-icon reflows. */
const pendingTiles: (() => void)[] = [];
let tileFrame = 0;

function queueTileUpdate(fn: () => void): void {
  pendingTiles.push(fn);
  if (tileFrame) return;
  tileFrame = requestAnimationFrame(() => {
    tileFrame = 0;
    for (const run of pendingTiles.splice(0)) run();
  });
}

function applyFavicon(el: HTMLElement, f: Favicon, letter: string, fallback: IconName): void {
  el.replaceChildren(
    h("img", {
      src: f.url,
      alt: "",
      decoding: "async",
      onerror: () => (el.classList.remove(f.tone || "_"), el.replaceChildren(letter || icon(fallback))),
    }),
  );
  if (f.tone) el.classList.add(f.tone);
}

function attachFavicon(el: HTMLElement, src: string, letter: string, fallback: IconName): void {
  const known = cachedFavicon(src);
  if (known !== undefined) {
    if (known) applyFavicon(el, known, letter, fallback);
    return;
  }
  whenNear(el, () => {
    if (!el.isConnected) return;
    void loadFavicon(src).then((f) => {
      if (f && el.isConnected) queueTileUpdate(() => { if (el.isConnected) applyFavicon(el, f, letter, fallback); });
    });
  });
}

/** A tinted letter tile; logins with a website get the server's favicon, cards their network's mark. */
export function tile(name: string, type: number, uris: string[] = [], brand = ""): HTMLElement {
  const letter = firstGrapheme(name);
  const fallback: IconName = typeIcon(type);
  const ink = INKS[hue(name) % INKS.length] ?? "blue";
  const el = h("span", { class: "tile", style: `--tile:var(--tile-${ink});--tile-letter:var(--on-tile-${ink}, var(--on-tile))`, "aria-hidden": "true" }, letter || icon(fallback));
  const mark = type === 3 && brand ? cardMark(brand) : undefined;
  if (mark) {
    el.classList.add("card-tile");
    el.replaceChildren(mark);
    return el;
  }
  const src = type === 1 ? iconUrl(uris) : undefined;
  if (src) attachFavicon(el, src, letter, fallback);
  return el;
}

/** A character's class in a shown secret: "d" digit, "s" symbol, "" letter or space. */
export function charKind(c: string): "d" | "s" | "" {
  if (/\d/.test(c)) return "d";
  return /[^\p{L}\s]/u.test(c) ? "s" : "";
}

/**
 * A secret drawn for reading (popup.css .pw): digits in the blue ink, symbols in the red, letters as they are. With
 * `cells` every character is its own span (.c, its position in data-i) inside groups of four (.grp), for the
 * generator's decode, live length and hover; the groups add no space, they only show under the pointer.
 */
export function colorize(value: string, cells = false): (Node | string)[] {
  const chars = Array.from(value);
  if (!cells) return chars.map((c) => (charKind(c) ? h("span", { class: charKind(c) }, c) : c));
  const groups: Node[] = [];
  for (let i = 0; i < chars.length; i += 4) {
    groups.push(h("span", { class: "grp" }, ...chars.slice(i, i + 4).map((c, j) => h("span", { class: `c ${charKind(c)}`, "data-i": String(i + j + 1) }, c))));
  }
  return groups;
}

export let toastId = 0;
export let toastShown = 0;
/** A short note above the tab bar. An error says so in its icon; an action (undo) keeps it up longer. */
export function toast(ctx: Ctx, text: string, opts: { error?: boolean; info?: boolean; action?: { label: string; run: () => void; shortcut?: boolean } } = {}) {
  const id = ++toastId;
  Object.assign(st, { toast: text, toastError: !!opts.error, toastInfo: !!opts.info, toastAction: opts.action, toastLeaving: false });
  ctx.rerender();
  const hide = () => {
    if (toastId !== id) return; // a newer toast owns the slot
    // Held while the pointer or the keyboard is on it, so its Undo can still be reached (WCAG 2.2.1).
    if (document.querySelector(".toast:hover, .toast:focus-within")) return void setTimeout(hide, 1000);
    st.toastLeaving = true;
    document.querySelector(".toast")?.classList.add("out");
    setTimeout(() => {
      if (toastId !== id) return;
      Object.assign(st, { toast: "", toastAction: undefined, toastLeaving: false });
      document.querySelector(".toast")?.remove();
    }, 160);
  };
  // An error or a warning is read, not only noticed.
  if (opts.error) setTimeout(hide, 6000);
  else setTimeout(hide, opts.action ? 5000 : 1800);
}

let copiedTimer: ReturnType<typeof setTimeout> | undefined;
export async function copy(ctx: Ctx, value: string, key?: string) {
  await navigator.clipboard.writeText(value);
  void send({ type: "clipboardCopied", hash: await clipboardDigest(value) }); // schedules clearing
  // What was copied says so itself for a moment (copiedLabel, .copied), so the action is visible without reading the toast.
  if (key) st.copied = key;
  // Says when the clipboard is cleared, as set in Settings (default one minute; never says nothing).
  const delay = settingsOf()?.clearClipboardDelay;
  toast(ctx, delay && delay !== "never" ? t("copiedClears", t(delay)) : t("copiedOnly"));
  if (!key) return;
  clearTimeout(copiedTimer); // copied again: the full moment, not what the first click left of it
  copiedTimer = setTimeout(() => {
    if (st.copied === key) {
      st.copied = "";
      ctx.rerender();
    }
  }, 1400);
}

export function iconButton(ic: IconName, label: string, onclick: (e: MouseEvent) => void, extra: Props = {}) {
  return h("button", { type: "button", class: "icon-btn", "aria-label": label, title: label, onclick, ...extra }, icon(ic));
}

export function copyButton(ctx: Ctx, key: string, value: string, label: string) {
  const done = st.copied === key;
  return h(
    "button",
    { type: "button", class: `icon-btn${done ? " done" : ""}`, "aria-label": label, title: label, onclick: () => void copy(ctx, value, key) },
    icon(done ? "check" : "copy"),
  );
}

/** What a list shows in place of "nothing here yet" when it could not be loaded; the error itself is above it. */
export const retryButton = (retry: () => void): HTMLElement =>
  h("div", { class: "empty" }, h("button", { type: "button", class: "btn neutral small", onclick: retry }, icon("refresh"), t("tryAgain")));

export const errorBox = (): Child => (st.error ? h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, st.error)) : null);

// Ctrl/Cmd+Z runs a notice's Undo while it is up, so the keyboard does not have to reach it past the tab bar.
// In a text field the browser's own undo wins.
document.addEventListener("keydown", (e) => {
  const action = st.toastAction;
  if (!action || action.shortcut === false || e.key.toLowerCase() !== "z" || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
  if (targetEl(e)?.closest("input, textarea, [contenteditable]")) return;
  e.preventDefault();
  Object.assign(st, { toast: "", toastAction: undefined });
  toastId++;
  action.run();
});

function toastIcon(): IconName {
  if (st.toastError) return "error";
  return st.toastInfo ? "info" : "check";
}

export function toastEl(): Child {
  if (!st.toast) return null;
  // Only a new toast slides in; a re-render while it is up keeps it still.
  const fresh = toastShown !== toastId;
  toastShown = toastId;
  const action = st.toastAction;
  return h(
    "div",
    { class: `toast${st.toastError ? " error-toast" : ""}${fresh ? "" : " still"}${st.toastLeaving ? " out" : ""}`, role: st.toastError ? "alert" : "status" },
    icon(toastIcon()),
    h("span", {}, st.toast),
    action
      ? h("button", { type: "button", class: "btn text small toast-action", ...(action.shortcut === false ? {} : { "aria-keyshortcuts": "Control+Z Meta+Z" }), onclick: () => (Object.assign(st, { toast: "", toastAction: undefined }), toastId++, action.run()) }, action.label)
      : null,
  );
}

export const topBar = (...children: Child[]): HTMLElement => h("div", { class: "top" }, ...children);
export const spacer = (): HTMLElement => h("span", { class: "spacer" });
export const sectionTitle = (...text: Child[]): HTMLElement => h("h2", { class: "section-title" }, ...text);
export function section(title: string, ...rows: Child[]): Child[] {
  const present = rows.filter(Boolean);
  return present.length ? [sectionTitle(title), h("div", { class: "group" }, ...present)] : [];
}
export const progress = (): HTMLElement => h("div", { class: "progress", role: "status" }, h("span", { class: "sr-only" }, t("loading", "")));

// ---------- popover menu ----------

export let openMenuEl: HTMLElement | undefined;

export function closeMenu() {
  openMenuEl?.remove();
  openMenuEl = undefined;
}

export interface MenuItem {
  label: string;
  icon?: IconName;
  checked?: boolean;
  onClick: () => void;
}

/** A small popover menu anchored under a button; light-dismiss and Escape come from the platform. */
export function menu(anchor: HTMLElement, label: string, items: MenuItem[], radio = false) {
  closeMenu();
  const el = h(
    "div",
    { class: "menu", popover: "auto", role: "menu", "aria-label": label },
    ...items.map((it) =>
      h(
        "button",
        {
          type: "button",
          class: "menu-item",
          role: radio ? "menuitemradio" : "menuitem",
          ...(radio ? { "aria-checked": String(!!it.checked) } : {}),
          onclick: () => {
            closeMenu();
            it.onClick();
          },
        },
        it.icon ? icon(it.icon) : h("span", { class: "menu-gap" }),
        h("span", { class: "grow" }, it.label),
        it.checked ? icon("check") : null,
      ),
    ),
  );
  document.body.append(el);
  openMenuEl = el;
  el.addEventListener("toggle", (e) => {
    if ("newState" in e && e.newState === "closed") {
      if (openMenuEl === el) openMenuEl = undefined;
      el.remove();
      if (anchor.isConnected && (!document.activeElement || document.activeElement === document.body)) anchor.focus();
    }
  });
  // The ARIA menu contract: arrows move between items (wrapping), Home/End jump, Tab closes; Escape is the popover's own.
  el.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      el.hidePopover();
      return;
    }
    const all = [...el.querySelectorAll<HTMLElement>(".menu-item")];
    const at = document.activeElement instanceof HTMLElement ? all.indexOf(document.activeElement) : -1;
    const moves: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 };
    const next = moves[e.key];
    if (next === undefined) return;
    e.preventDefault();
    all[(next + all.length) % all.length]?.focus();
  });
  // `source` makes the button the menu's anchor: popup.css places it under the button and flips it above when it
  // would not fit (CSS anchor positioning), so a menu near the bottom of the popup is not cut off.
  el.showPopover({ source: anchor });
  // Keep keyboard users in the menu: focus its first item.
  el.querySelector<HTMLElement>("[role=menuitem], [role=menuitemradio]")?.focus();
}

/**
 * The label-and-value part of a row copies its value on a click or Enter, and says so. A click
 * on a link or button inside it, or one that ends a text selection, does not.
 */
export const copyOnClick = (ctx: Ctx, key: string, value: () => string, title: string): Props =>
  ({ ...actOnClick(t("copyField", title), () => void copy(ctx, value(), key)), class: `body copyable${copiedClass(key)}` });

export const copiedClass = (key: string): string => (st.copied === key ? " copied" : "");

/** A copyable value's name, which reads "✓ Copied" for a moment after a copy. */
export const copiedLabel = (key: string, title: string): Child[] => (st.copied === key ? [icon("check"), t("copiedOnly")] : [title]);

/** The same for a website, which has no name beside it: its icon turns into the check. */
export const copiedIcon = (key: string, ic: IconName) => icon(st.copied === key ? "check" : ic);

/** A row's body that does the row's main action on a click or Enter/Space, past its own buttons and a text selection. */
export function actOnClick(title: string, run: () => void): Props {
  return {
    class: "body copyable",
    role: "button",
    tabindex: "0",
    title,
    onclick: (e: MouseEvent) => {
      if (targetEl(e)?.closest("a,button,input,textarea,select,details") || getSelection()?.toString()) return;
      run();
    },
    onkeydown: (e: KeyboardEvent) => {
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      run();
    },
  };
}

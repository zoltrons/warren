// Popup shell. Talks only to the service worker through the typed message bus: no crypto, no network.
import type { State } from "../shared/messages.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { loadCommonWords } from "../shared/strength.ts";
import { createBiometricCredential, getBiometricPrf, platformAuthenticatorAvailable } from "./biometric.ts";
import { clearNear, h, inPanel, isRecord, motionOff, newSession, pruneNear, t, targetEl } from "./dom.ts";
import { clearFavicons } from "./favicon.ts";
import { emergencyOpen, emergencyScreen } from "./emergency.ts";
import { headsUp } from "./notices.ts";
import { generatorScreen, generatorSubScreen } from "./generator.ts";
import { icon, type IconName } from "./icons.ts";
import { navMotion } from "./motion.ts";
import { passkeyRequestId, passkeyScreen, resetPasskey } from "./passkey.ts";
import { deviceLoginView, lockedView, loginRequestView, loginView, setupView, twoFactorView } from "./popup-auth.ts";
import {
  act,
  draft,
  getState,
  setFallbackState,
  setInTab,
  setRenderer,
  setState,
  setWindowId,
  stateEmail,
  stateRequest,
  type Ui,
  ui,
} from "./popup-state.ts";
import { resetSend, sendScreen, sendSubScreen, startTextSend } from "./send.ts";
import { retryLoginPasskeys, settingsTab } from "./settings.ts";
import { stashEdits } from "./vault-edit.ts";
import { type Ctx, refreshPageMatches, reloadList, resetVault, setIconBase, toastEl, vaultRouteKey } from "./vault-shared.ts";
import { cancelListFill, setListScrollHint } from "./vault-list.ts";
import { vaultScreen } from "./vault.ts";

// ---------- unlocked shell ----------

function navButton(tab: Ui["tab"], label: string, ic: IconName) {
  return h(
    "button",
    {
      type: "button",
      title: label,
      "aria-current": ui.tab === tab ? "page" : undefined,
      onclick: () => {
        ui.tab = tab;
        if (tab === "settings") retryLoginPasskeys();
        ui.pinSetup = false;
        ui.settingsQuery = undefined;
        ui.settingsPage = undefined;
        // The "On this site" matches depend on settings edited in another tab; refresh on return.
        if (tab === "vault") void refreshPageMatches().then(render, render);
        else render();
      },
    },
    icon(ic),
    h("span", { class: "label" }, label),
  );
}

function tabContent(s: Extract<State, { phase: "unlocked" }>): HTMLElement {
  if (ui.tab === "settings") return emergencyOpen() ? emergencyScreen(vaultCtx) : settingsTab(s, vaultCtx);
  if (ui.tab === "generator") return generatorScreen(vaultCtx);
  if (ui.tab === "send") return sendScreen(vaultCtx);
  return vaultScreen(vaultCtx);
}

const subScreenOf: Record<Ui["tab"], () => boolean> = {
  vault: () => vaultRouteKey() !== "list",
  generator: generatorSubScreen,
  send: sendSubScreen,
  // A settings page keeps the tab bar; Settings on it goes back to the list of pages.
  settings: emergencyOpen,
};

function unlockedView(s: Extract<State, { phase: "unlocked" }>): DocumentFragment {
  // Detail screens (item, editor, folders, passkey approval, send form, generator history, emergency) drop the tab bar.
  const detail = !!passkeyRequestId || subScreenOf[ui.tab]();
  const frag = document.createDocumentFragment();
  frag.append(
    (!detail && headsUp(vaultCtx)) || "",
    tabContent(s),
    ...(detail
      ? []
      : [
          h(
            "nav",
            { class: "nav", "aria-label": t("navigation") },
            navButton("vault", t("vault"), "home"),
            navButton("generator", t("generator"), "generator"),
            navButton("send", t("send"), "send"),
            navButton("settings", t("settings"), "settings"),
          ),
        ]),
    toastEl() || "",
  );
  return frag;
}

// ---------- focus & scroll restoration ----------

const app = document.getElementById("app") ?? document.body;

/** The child-index chain from #app down to `el`, with its tag, for finding "the same" control after a re-render. */
function pathOf(el: Element | null): { steps: number[]; tag: string } | undefined {
  if (!el || el === document.body || !app.contains(el)) return;
  const steps: number[] = [];
  for (let at: Element = el; at !== app; ) {
    const parent = at.parentElement;
    if (!parent) return;
    steps.unshift([...parent.children].indexOf(at));
    at = parent;
  }
  return { steps, tag: el.tagName };
}

function atPath(p: { steps: number[]; tag: string }): HTMLElement | null {
  let at: Element | undefined = app;
  for (const i of p.steps) at = at?.children[i];
  return at instanceof HTMLElement && at.tagName === p.tag && at.tabIndex >= 0 ? at : null;
}

const vaultCtx: Ctx = {
  rerender: () => render(),
  lock: () => void act({ type: "lock" }),
  email: () => stateEmail(getState()),
  settings: () => getState()?.settings,
  goto: (tab, settingsQuery, settingsPage) => {
    ui.tab = tab;
    ui.settingsQuery = settingsQuery;
    ui.settingsPage = settingsPage;
    render();
  },
  afterRender: (fn) => (swapPending ? afterSwap.push(fn) : fn()),
  alerts: () => {
    const s = getState();
    return s?.phase === "unlocked" ? { notices: s.notices ?? 0, loginRequests: s.loginRequests ?? 0 } : { notices: 0, loginRequests: 0 };
  },
  reviewRequests: (id) => {
    ui.requestsOpen = true;
    ui.reviewing = id;
    ui.requests = undefined; // asked again: the banner may have answered one since
    render();
  },
  shareAsSend: (text) => {
    startTextSend(text);
    ui.tab = "send";
    render();
  },
};

let firstRender = true;

/**
 * One scroll position per screen, so coming back from an item lands where the user left. Besides the offset it keeps a
 * row (`data-item`: the focused one in view, else the first in view) and where it sat in the viewport: rows can change
 * height between renders (off-screen rows have an estimated one, popup.css; the item just opened joins "Recently
 * opened"), so that row is put back exactly and the offset is only the fallback.
 */
const scrollMemory = new Map<string, { y: number; anchor?: { id: string; top: number; y: number } }>();

function anchorFor(el: HTMLElement): { id: string; top: number; y: number } | undefined {
  const id = el.dataset.item;
  if (!id) return undefined;
  const top = el.getBoundingClientRect().top;
  return { id, top, y: top + window.scrollY };
}

function firstVisibleItem(items: NodeListOf<HTMLElement>): HTMLElement | undefined {
  // Binary search in vertical document order: O(log N) getBoundingClientRect calls instead of scanning every row.
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const el = items[mid];
    if (el && el.getBoundingClientRect().top < 0) lo = mid + 1;
    else hi = mid;
  }
  return items[lo];
}

function scrollAnchor(): { id: string; top: number; y: number } | undefined {
  if (!window.scrollY) return undefined; // at the top the screen stays at the top
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.dataset.item) {
    const b = active.getBoundingClientRect();
    if (b.bottom > 0 && b.top < innerHeight) return anchorFor(active);
  }
  const first = firstVisibleItem(app.querySelectorAll<HTMLElement>("[data-item]"));
  return first ? anchorFor(first) : undefined;
}

function restoreScroll(key: string) {
  const mem = scrollMemory.get(key);
  const targetY = mem?.y ?? 0;
  if (window.scrollY !== targetY) window.scrollTo(0, targetY);
  const a = mem?.anchor;
  if (!a) return;
  // The copy nearest its old place, when an item is listed twice (a favorite, a recent one).
  let best: HTMLElement | undefined;
  let gap = Infinity;
  for (const el of app.querySelectorAll<HTMLElement>(`[data-item="${CSS.escape(a.id)}"]`)) {
    const d = Math.abs(el.getBoundingClientRect().top + window.scrollY - a.y);
    if (d < gap) [best, gap] = [el, d];
  }
  if (best) window.scrollTo(0, best.getBoundingClientRect().top + window.scrollY - a.top);
}

// ---------- render ----------

let lastScreen = "";
let renderSeq = 0;
/** A screen change is waiting for its transition frame; what must run on its DOM waits with it (Ctx.afterRender). */
let swapPending = false;
const afterSwap: (() => void)[] = [];

function screenKey(s: State): string {
  if (s.phase === "setup" || ui.editServer) return "setup";
  if (s.phase !== "unlocked") return s.phase;
  if (passkeyRequestId) return "passkey";
  if (s.loginRequests && ui.requestsOpen) return "loginRequest";
  if (ui.tab === "vault") return `vault:${vaultRouteKey()}`;
  if (ui.tab === "settings") return settingsKey();
  return subScreenOf[ui.tab]() ? `${ui.tab}:sub` : ui.tab;
}

// Emergency access opens from the Account page, one level below it.
function settingsKey(): string {
  if (emergencyOpen()) return "settings:emergency";
  return ui.settingsPage ? `settings:${ui.settingsPage}:sub` : "settings";
}

function buildView(s: State): Node {
  if (s.phase === "setup" || ui.editServer) return setupView();
  if (s.phase === "loggedOut") return loginView();
  if (s.phase === "twoFactor") return twoFactorView(s);
  if (s.phase === "deviceLogin") return deviceLoginView(s);
  if (s.phase === "locked") return lockedView(s);
  if (passkeyRequestId) return passkeyScreen(vaultCtx);
  if (s.loginRequests && ui.requestsOpen) return loginRequestView(s);
  return unlockedView(s);
}

function restoreFocus(focused: string | undefined, path: { steps: number[]; tag: string } | undefined, key: string) {
  let again: HTMLElement | null = null;
  if (focused) again = document.getElementById(focused);
  else if (path) again = atPath(path);
  // A new screen without a field to type in: its heading takes focus, so a screen reader announces where it is.
  const heading = lastScreen !== key ? app.querySelector<HTMLElement>("h1") : null;
  heading?.setAttribute("tabindex", "-1");
  const target = again ?? app.querySelector<HTMLElement>("[data-autofocus]") ?? heading;
  target?.focus({ preventScroll: true });
}

let wordsLoaded = false;
let missedUnlockRefresh = false;

function ensureCommonWords(phase: State["phase"]): void {
  if (phase !== "unlocked" || wordsLoaded) return;
  wordsLoaded = true;
  requestIdleCallback(() => void loadCommonWords().catch(() => { wordsLoaded = false; }), { timeout: 1000 });
}

function flushMissedUnlock(phase: State["phase"]): void {
  if (!missedUnlockRefresh || ui.busy) return;
  missedUnlockRefresh = false;
  if (phase !== "unlocked") void stateRequest({ type: "getState", passive: true }).then((r) => { if (r.ok) render(); });
}

function syncPhaseState(s: State): void {
  ensureCommonWords(s.phase);
  flushMissedUnlock(s.phase);
  if (s.phase !== "twoFactor") ui.webauthnPaused = false;
  setIconBase(s.settings.favicons && s.serverUrl ? `${s.serverUrl}/icons` : undefined);
  if (s.phase !== "unlocked") {
    cancelListFill();
    clearNear();
    clearFavicons();
    for (const d of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) d.close();
    ui.tab = "vault"; // a new session always starts on the vault
    resetVault(); // and holds no decrypted data from the previous one
    resetSend();
    resetPasskey(); // nor a master password typed for a passkey request
    scrollMemory.clear(); // a locked or logged-out screen never restores a vault position
    ui.requests = undefined;
  }
  // Once no request waits, the next one comes as a banner again, not over the whole screen.
  if (s.phase !== "unlocked" || !s.loginRequests) ui.requestsOpen = false;
}

export function render(): void {
  const s = getState();
  if (!s) return;
  syncPhaseState(s);
  const key = screenKey(s);
  if (key === "vault:list") setListScrollHint(lastScreen === key ? window.scrollY : (scrollMemory.get(key)?.y ?? 0));
  // A list whose swap a newer screen skipped is never attached: stop its chunk loop from spinning on every frame.
  else cancelListFill();
  const view = buildView(s);
  const seq = ++renderSeq;
  const swap = () => {
    // A newer render (a lock, say) already replaced the screen: this one must not land on top of it.
    if (seq !== renderSeq) return;
    if (lastScreen) scrollMemory.set(lastScreen, { y: window.scrollY, anchor: scrollAnchor() });
    const focused = document.activeElement?.id;
    // A control without an id (copy, reveal, ±, a switch) is found again by where it sat, on the same screen only,
    // so a keyboard user is not thrown back to the top after every in-place action.
    const path = !focused && lastScreen === key ? pathOf(document.activeElement) : undefined;
    // A sideways chip row keeps its position on the same screen (picking a chip re-renders it).
    const chipsLeft = lastScreen === key ? app.querySelector(".chips.scroll")?.scrollLeft : undefined;
    app.replaceChildren(view);
    pruneNear(); // immediately release old screen's IntersectionObserver targets so detached DOM trees can GC
    // Classes instead of :has() on html/#app, which made every DOM change re-check the whole list (popup.css).
    document.documentElement.classList.toggle("centered", !!app.querySelector(".page.center"));
    app.classList.toggle("has-nav", !!app.querySelector(":scope > .nav"));
    const foot = app.querySelector<HTMLElement>(".editor-footer");
    app.classList.toggle("has-foot", !!foot);
    if (foot) app.style.setProperty("--foot", `${foot.offsetHeight}px`);
    const chips = app.querySelector(".chips.scroll");
    if (chips && chipsLeft) chips.scrollLeft = chipsLeft;
    restoreFocus(focused, path, key);
    restoreScroll(key);
    lastScreen = key;
    swapPending = false;
    for (const fn of afterSwap.splice(0)) fn();
  };
  const nav = navMotion(lastScreen, key);
  if (!nav || motionOff()) swap();
  else {
    document.documentElement.dataset.nav = nav;
    swapPending = true;
    // A newer screen change skips this one; its swap still runs (and steps aside if stale), only the animation is dropped.
    document.startViewTransition(swap).ready.catch(() => {});
  }
  if (firstRender) {
    firstRender = false;
    performance.mark("warren:first-render");
  }
}

setRenderer(render);

// ---------- global shortcuts & lifecycle ----------

// Escape on a sub-screen (item, editor, a Send form) goes back, as its top-left button does; the editor's own
// unsaved-changes check still applies. An open menu takes the Escape itself, and a search box clears first.
document.addEventListener("keydown", (e) => {
  // The heads-up is an open popover too, but no menu: Escape still goes back while it shows.
  // An open modal dialog (confirmFill) handles its own Escape and must not navigate the screen behind it.
  if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open], :popover-open:not(.heads-wrap)")) return;
  const back = app.querySelector<HTMLElement>(".top > button.icon-btn:first-child, [data-escape]");
  if (!back) return;
  e.preventDefault();
  back.click();
});

// "/" jumps to the screen's search box (vault, settings), as on most sites with one; typing in a field is left alone.
document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  if (targetEl(e)?.closest("input, textarea, select, [contenteditable]")) return;
  const search = app.querySelector<HTMLInputElement>("input[type=search]");
  if (!search) return;
  e.preventDefault();
  search.focus();
  search.select();
});

// Test-only hook for tools/smoke-biometric.mjs (no Vaultwarden needed); compiled out of releases.
declare const E2E: boolean;
if (typeof E2E !== "undefined" && E2E) Object.assign(globalThis, { warrenBiometric: { createBiometricCredential, getBiometricPrf, platformAuthenticatorAvailable } });

// The popup closes at any click outside it: the editor's unsaved edits follow each change into the worker, and one
// last time as it closes. The side panel stays open and keeps its own.
if (!inPanel) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  for (const ev of ["input", "change", "click"]) document.addEventListener(ev, () => (clearTimeout(timer), (timer = setTimeout(stashEdits, 300))));
  addEventListener("pagehide", stashEdits);
  void chrome.windows.getCurrent().then((w) => setWindowId(w.id));
  void chrome.tabs.getCurrent().then((tab) => {
    setInTab(!!tab);
    // A whole tab gets the side panel's layout: centered, as wide as reads well, not the popup's 380 px at the left edge.
    if (tab) for (const el of [document.documentElement, document.body]) el.classList.add("panel");
    render();
  });
}

// common-words.json is loaded on idle once the vault is unlocked (render()), not on the locked/login screen.

void stateRequest({ type: "getState" }).then((res) => {
  if (!res.ok) {
    setFallbackState({ phase: "setup", settings: DEFAULT_SETTINGS });
    ui.error = res.error;
  }
  const cur = getState();
  draft.email = stateEmail(cur) ?? "";
  ui.error ??= cur?.ssoError;
  render();
});

const listLength = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
const stateCount = (s: State, key: "loginRequests" | "notices"): number => (s.phase === "locked" || s.phase === "unlocked" ? (s[key] ?? 0) : 0);

function shouldRefreshSession(next: Record<string, unknown> | undefined, cur: State): boolean {
  // An unlock/login initiated in this popup already brings back the authoritative State and renders once:
  // a second getState here races it and rebuilds the whole vault list twice back-to-back. If the busy
  // action fails (e.g. cancelled biometric while another window unlocked), flushMissedUnlock recovers.
  if (ui.busy && next?.unlocked === true && cur.phase !== "unlocked") {
    missedUnlockRefresh = true;
    return false;
  }
  // A login request pushed while the popup is open shows at once, and so does a notice (the bell's count).
  if ((["loginRequests", "notices"] as const).some((k) => listLength(next?.[k]) !== stateCount(cur, k))) return true;
  // loggedOut -> locked (SSO finished in another tab) leaves `unlocked` false, so a logged-out view always refreshes.
  return typeof next?.unlocked === "boolean" && (next.unlocked !== (cur.phase === "unlocked") || cur.phase === "loggedOut");
}

function handleSessionStorageChange(change: chrome.storage.StorageChange, cur: State) {
  const next = isRecord(change.newValue) ? change.newValue : undefined;
  const prev = isRecord(change.oldValue) ? change.oldValue : undefined;
  // A real lock while this screen already shows one (an unlock still in flight): the answers asked before it are stale.
  if (prev?.unlocked === true && next?.unlocked === false && cur.phase !== "unlocked") newSession();
  if (!shouldRefreshSession(next, cur)) return;
  // A lock applies at once (the render drops the decrypted view); the state asked for then fills in the rest.
  if (next?.unlocked === false && cur.phase === "unlocked") {
    setState({ ...cur, phase: "locked" });
    render();
  }
  // Applies unless setState finds the screen has moved past it since it was asked.
  void stateRequest({ type: "getState", passive: true }).then((r) => { if (r.ok) render(); });
}

/**
 * The worker owns the session (auto-lock, a lock from another window): follow it. Without this an open
 * side panel would keep showing decrypted item names after the vault locked.
 */
chrome.storage.onChanged.addListener((changes, area) => {
  const cur = getState();
  // The stored vault changed: a push sync (new revision) or an item saved anywhere. A sync that found nothing new
  // only writes `syncedAt`. Also refreshes this site's matches.
  if (area === "local" && changes.vault && cur?.phase === "unlocked") void reloadList();
  if (area === "session" && changes.session && cur) handleSessionStorageChange(changes.session, cur);
});

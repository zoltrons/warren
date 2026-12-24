// Vault state shared by the vault screens (`st`), list loading, sync, navigation and re-exported UI primitives.
import type { BreachedSite, BreachResults, PageMatches, Response as Reply, SecurityReport, Settings, VaultList } from "../shared/messages.ts";
import { inPanel, isRecord, send } from "./dom.ts";
import { type FilterView, MAX_VIEWS } from "../shared/filter-memory.ts";
import { emptyView, scopeKey } from "./vault-scope.ts";
import { type GeneratorPick, resetGenerator } from "./generator.ts";
import type { Ui } from "./popup-state.ts";
import { returnFromPicker, sitePrefill, startEdit } from "./vault-edit.ts";
import { orgDraft } from "./vault-tools.ts";
import { loadReport } from "./vault-report.ts";
import { closeMenu } from "./vault-ui.ts";

export {
  actOnClick,
  charKind,
  closeMenu,
  colorize,
  copy,
  copiedClass,
  copiedIcon,
  copiedLabel,
  copyButton,
  copyOnClick,
  errorBox,
  firstGrapheme,
  hue,
  iconBase,
  iconButton,
  iconUrl,
  menu,
  type MenuItem,
  openMenuEl,
  progress,
  retryButton,
  section,
  sectionTitle,
  setIconBase,
  spacer,
  tile,
  toast,
  toastEl,
  toastId,
  toastShown,
  topBar,
  webUrl,
} from "./vault-ui.ts";

export type Json = Record<string, unknown>;
export interface Ctx {
  rerender(): void;
  lock(): void;
  /** The account email (default for plus-addressed usernames). */
  email(): string | undefined;
  /** Current settings (per-item options depend on the account-level ones). */
  settings(): Settings | undefined;
  /** Switch the popup's tab (e.g. from the generator to a new vault item); settings can open on a search or a page. */
  goto(tab: "vault" | "send" | "settings", settingsQuery?: string, settingsPage?: Ui["settingsPage"]): void;
  /** Open the Send tab with a new text send holding `text`. */
  shareAsSend(text: string): void;
  /** Runs `fn` once the screen asked for last is in the DOM: a screen change lands a frame later (view transition). */
  afterRender(fn: () => void): void;
  /** What the bell counts: in-app notices and other devices' login requests waiting. */
  alerts(): { notices: number; loginRequests: number };
  /** Show the login request screen (it steps aside after "Later"). */
  reviewRequests(id?: string): void;
}

export type Sort = "name" | "nameDesc" | "updated" | "created" | "opened";
export type Route = { kind: "list" } | { kind: "item"; id: string } | { kind: "edit"; isNew: boolean } | { kind: "folders" } | { kind: "org"; id: string } | { kind: "report"; check?: true } | { kind: "duplicates" } | { kind: "notices" };

/** Mutually exclusive overlays on the vault screen (Large Type, QR, memory test, master-password re-prompt). */
export type Overlay =
  | { kind: "large"; text: string }
  | { kind: "qr"; text: string; note?: string }
  | { kind: "memory"; ok?: boolean }
  | { kind: "reprompt"; id: string };

export interface EditDraft {
  base: Json;
  type: number;
  name: string;
  notes: string;
  folderId: string;
  favorite: boolean;
  /** Ask for the master password before this item is shown, copied or filled. */
  reprompt: boolean;
  /** A new organization item's collections. */
  collectionIds: string[];
  /** Type-specific fields (SCHEMA) by key. */
  data: Record<string, string>;
  /** Login websites with their own match strategy (null = the account default). */
  uris: { uri: string; match: number | null }[];
  /** Tri-state "Autofill on page load" (null = the account default). */
  autofillOnPageLoad: boolean | null;
  /** `pageLabel`: what the page calls a picked field. Only for this editor, it is not saved. */
  fields: { name: string; value: string; type: number; linkedId?: unknown; pageLabel?: string }[];
}

export const SORT_KEY = "vaultSort";
export const SORTS: { id: Sort; label: string }[] = [
  { id: "name", label: "sortNameAsc" },
  { id: "nameDesc", label: "sortNameDesc" },
  { id: "updated", label: "sortUpdated" },
  { id: "created", label: "sortCreated" },
  { id: "opened", label: "sortOpened" },
];

// How often and when each item was opened: kept encrypted by the service worker (background/private.ts) and
// handed over with the list, never synced.
export type Opened = Record<string, { n: number; at: number }>;
export const loadOpened = (): Opened => st.list?.opened ?? {};
try {
  localStorage.removeItem("vaultOpened"); // clear-text copy kept by older builds
} catch {
  /* framed pages have no storage */
}

/** The list's "Recently opened" section, a device setting; the history itself is kept for the "opened" sort. */
export const RECENT_KEY = "vaultRecentHidden";
export function recentShown(): boolean {
  try {
    return localStorage.getItem(RECENT_KEY) !== "1";
  } catch {
    return false;
  }
}
export function setRecentShown(on: boolean) {
  if (on) localStorage.removeItem(RECENT_KEY);
  else localStorage.setItem(RECENT_KEY, "1");
}
export async function clearOpened(): Promise<Reply<unknown>> {
  const r = await send({ type: "clearOpened" });
  if (r.ok && st.list) st.list.opened = {};
  return r;
}
/** Unknown until the list has loaded: then the clear button stays usable. */
export const hasOpened = () => !st.list || Object.keys(loadOpened()).length > 0;

export function noteOpened(id: string) {
  if (st.list) st.list.opened = { ...loadOpened(), [id]: { n: (loadOpened()[id]?.n ?? 0) + 1, at: Date.now() } };
  void send({ type: "itemOpened", id });
}

export function savedSort(): Sort {
  try {
    const v = localStorage.getItem(SORT_KEY);
    const hit = SORTS.find((s) => s.id === v);
    if (hit) return hit.id;
  } catch {
    /* framed pages have no storage */
  }
  return "name";
}

interface ReportState {
  data?: SecurityReport;
  exposed?: Map<string, number>;
  done: number;
  running: boolean;
  failed: boolean;
  emails?: BreachResults;
  emailsRunning?: boolean;
  /** The breached-sites check: absent until it starts. */
  sites?: SitesCheck;
}

type SitesCheck = { state: "running" } | { state: "failed" } | { state: "done"; list: BreachedSite[] };

interface VaultState {
  list: VaultList | undefined;
  report: ReportState | undefined;
  page: PageMatches | undefined;
  loading: boolean;
  syncing: boolean;
  busy: boolean;
  error: string | undefined;
  route: Route;
  /** The screens an item or the report was opened from, for Back; the list needs no entry. */
  trail: (Route | "settings")[];
  filters: FilterView;
  views: Map<string, FilterView>;
  sort: Sort;
  item: Json | undefined;
  itemLoading: boolean;
  itemFailedFor: string | undefined;
  overlay: Overlay | undefined;
  reveal: Set<string>;
  /** `endsAt`: when the code runs out (epoch ms). */
  totp: { code: string; next: string; period: number; remaining: number; endsAt: number } | undefined;
  totpFailed: string | undefined;
  confirmDelete: number;
  armed: string;
  draft: EditDraft | undefined;
  draftAtOpen: string;
  toast: string;
  toastError: boolean;
  /** Neither done nor failed (unsaved changes, nothing to copy): an info mark, not a check. */
  toastInfo: boolean;
  toastAction: { label: string; run: () => void; shortcut?: boolean } | undefined;
  toastLeaving: boolean;
  notesPreview: boolean;
  /** The breach check of the open login; "unknown": still asking, or it could not be asked. */
  pwned: { text: string; state: "bad" | "clean" | "unknown" } | undefined;
  copied: string;
  sawList: boolean;
  uriOpen: Set<number>;
  picking: GeneratorPick["field"] | undefined;
  folderNames: Map<string, string>;
}

const routeReset = () => ({
  error: undefined,
  confirmDelete: 0,
  totp: undefined,
  totpFailed: undefined,
  overlay: undefined,
  notesPreview: false,
  pwned: undefined,
  reveal: new Set<string>(),
  copied: "",
  uriOpen: new Set<number>(),
  picking: undefined,
  itemFailedFor: undefined,
});

const freshState = (sort: Sort): VaultState => ({
  ...routeReset(),
  list: undefined,
  report: undefined,
  page: undefined,
  loading: false,
  syncing: false,
  busy: false,
  route: { kind: "list" },
  trail: [],
  filters: emptyView(),
  views: new Map(),
  sort,
  item: undefined,
  itemLoading: false,
  armed: "",
  draft: undefined,
  draftAtOpen: "",
  toast: "",
  toastError: false,
  toastInfo: false,
  toastAction: undefined,
  toastLeaving: false,
  sawList: false,
  folderNames: new Map(),
});

export const st: VaultState = freshState(savedSort());

/**
 * The item view's TOTP ticker, and the re-check of an open flagged item's grant (it expires, and dies with the service
 * worker). An object, so the item view can set them and resetVault clear them.
 */
export const timers: { totp?: ReturnType<typeof setInterval>; reprompt?: ReturnType<typeof setInterval> } = {};
/** Seconds left at which the next code is pointed out. */
export const TOTP_SOON = 10;
const REPROMPT_CHECK_MS = 10_000;

export function stopRepromptWatch() {
  clearInterval(timers.reprompt);
  timers.reprompt = undefined;
}

/** While a flagged item's secrets are on screen: `expired` runs once its grant is gone. `open` ends the watch. */
export function watchReprompt(id: string, item: Json, expired: () => void) {
  if (Number(item.reprompt) !== 1 || timers.reprompt) return;
  timers.reprompt = setInterval(() => {
    void send<boolean>({ type: "repromptGranted", id }).then((r) => { if (r.ok && !r.data) expired(); });
  }, REPROMPT_CHECK_MS);
}

export function resetVault(): void {
  resetGenerator();
  clearInterval(timers.totp);
  stopRepromptWatch();
  closeMenu();
  Object.assign(st, freshState(st.sort));
}

/** Which screen the vault tab is showing; the popup remembers a scroll position per key. */
export function vaultRouteKey(): string {
  const r = st.route;
  const ov = st.overlay && st.overlay.kind !== "memory" ? `:overlay:${st.overlay.kind}` : "";
  if (r.kind === "list") return "list";
  if (r.kind === "item") return `item:${r.id}${ov}`;
  if (r.kind === "edit") return `edit:${st.picking ?? (r.isNew ? "new" : "item")}${ov}`;
  return r.kind;
}

/** The vault screen's context, for code that runs outside a render (a list reload, settings lookups). */
export let currentCtx: Ctx | undefined;
export function setCurrentCtx(ctx: Ctx): void {
  currentCtx = ctx;
}
export const settingsOf = (): Settings | undefined => currentCtx?.settings();

export const str = (v: unknown) => (typeof v === "string" ? v : "");
export const obj = (v: unknown): Json | undefined => (isRecord(v) ? v : undefined);
export const jsonList = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);

// ---------- data ----------

export function rememberFilters() {
  if (!st.list) return;
  st.views.delete(scopeKey(st.filters.owner));
  while (st.views.size >= MAX_VIEWS) st.views.delete(st.views.keys().next().value ?? "");
  void send({ type: "vaultFilters", panel: inPanel, views: [...st.views.values(), st.filters] });
}

/** Show one slice of the chosen vaults (a folder, reused passwords), dropping the other filters and the search. */
export function narrowTo(filter: Partial<FilterView>) {
  st.filters = { ...emptyView(), owner: st.filters.owner, ...filter };
  rememberFilters();
}

function restoreFilters(saved: Reply<FilterView[]>) {
  if (!saved.ok || !saved.data.length || st.filters.query) return;
  const views = saved.data;
  st.filters = views.pop() ?? emptyView();
  st.views = new Map(views.map((v) => [scopeKey(v.owner), v]));
}

export async function loadList(ctx: Ctx) {
  st.loading = true;
  // Asked for alongside the list and shown with it, not after the sync: one render for both (the matches are quick),
  // as each render rebuilds the whole list, a long frame in a large vault.
  const page = send<PageMatches>({ type: "pageMatches" });
  const memory = send<FilterView[]>({ type: "vaultFilters", panel: inPanel });
  const [r, saved, p] = await Promise.all([send<VaultList>({ type: "vaultList" }), memory, page]);
  if (r.ok) restoreFilters(saved);
  st.loading = false;
  if (r.ok) st.list = r.data;
  else st.error = r.error;
  if (r.ok && p.ok) st.page = p.data;
  ctx.rerender();
  if (!r.ok) return;
  // Unsaved edits first: a "Create account" from the inline menu can be asked again, they cannot.
  await returnFromPicker(ctx);
  // Opened by the inline menu's "Create account": go straight to the form (the request is taken either way).
  const site = await send<string | null>({ type: "takeNewLogin" });
  if (site.ok && site.data && st.route.kind !== "edit") startEdit(ctx, undefined, sitePrefill(site.data));
  await syncNow(ctx, false);
}

/** A push sync changed the vault in the background: show the new list without leaving the current screen. */
export async function reloadList(): Promise<void> {
  // A save of this screen stores the vault before it answers: its own answer brings the list, a second render is waste.
  if (!st.list || !currentCtx || st.busy) return;
  const r = await send<VaultList>({ type: "vaultList", passive: true });
  if (r.ok) st.list = r.data;
  await refreshPageMatches(true);
  currentCtx.rerender();
}

/** Re-reads the logins matching the active tab (e.g. after the default URI match setting changed). */
export async function refreshPageMatches(passive = false): Promise<void> {
  const p = await send<PageMatches>({ type: "pageMatches", passive });
  if (p.ok) st.page = p.data;
}

export async function syncNow(ctx: Ctx, force: boolean) {
  st.syncing = true;
  syncButton();
  const r = await send<VaultList | null>({ type: "sync", force });
  st.syncing = false;
  if (r.ok && r.data) {
    st.list = r.data;
    // New data can add matches for the current site.
    const p = await send<PageMatches>({ type: "pageMatches" });
    if (p.ok) st.page = p.data;
  }
  if (!r.ok) st.error = r.error;
  // Nothing new (null): only the spinner changes, so the list is not rebuilt for it.
  if (r.ok && !r.data) syncButton();
  else ctx.rerender();
}

/** The list's sync button follows st.syncing in place; a screen without it picks the state up on its next render. */
export function syncButton() {
  const b = document.getElementById("vault-sync");
  if (!(b instanceof HTMLButtonElement)) return;
  b.classList.toggle("spin", st.syncing);
  b.disabled = st.syncing;
}

/** The report as Back opens it again: with the breached passwords it had looked up. */
const reopened = (from: Route): Route => (from.kind === "report" && st.report?.exposed ? { kind: "report", check: true } : from);

function trailTo(from: Route, to: Route): VaultState["trail"] {
  if (to.kind === "list") return [];
  const deeper = (to.kind === "item" || to.kind === "report") && (from.kind === "report" || from.kind === "duplicates" || from.kind === "notices");
  return deeper && from.kind !== to.kind ? [...st.trail, reopened(from)] : st.trail;
}

/** Back from an item, the report, the duplicates or the notices: to the screen it was opened from, else the list. */
export function goBack(ctx: Ctx): void {
  const to = st.trail.at(-1) ?? { kind: "list" };
  st.trail = st.trail.slice(0, -1);
  if (to !== "settings") return open(ctx, to);
  open(ctx, { kind: "list" });
  ctx.goto("settings", undefined, "watchdog");
}

/** Screens that list items: Back from an item returns the focus to its row. */
const listsItems = (r: Route): boolean => r.kind === "list" || r.kind === "report" || r.kind === "duplicates";

/**
 * Fetched again next time, so the worker asks for the master password once a flagged item's grant ran out. Only the
 * organization screen of the item reads it on.
 */
function dropItem(to: Route) {
  if (to.kind !== "org" || to.id !== st.item?.id) st.item = undefined;
}

export function open(ctx: Ctx, route: Route) {
  clearInterval(timers.totp);
  stopRepromptWatch();
  const from = st.route;
  Object.assign(st, { ...routeReset(), trail: trailTo(from, route), route });
  dropItem(route);
  if (route.kind !== "edit") {
    // Saved or discarded: a draft the popup stashed must not come back (stashEdits).
    if (from.kind === "edit" && !inPanel) void send({ type: "stashDraft", draft: "" });
    st.draft = undefined;
  } else if (from.kind !== "edit") st.draftAtOpen = JSON.stringify(st.draft);
  if (route.kind === "org") orgDraft.id = ""; // read from the item on the first render
  if (route.kind === "report") void loadReport(ctx, route.check);
  // Kept while an item opened from it shows: Back finds the same rows, at the same place.
  else if (!st.trail.some((r) => r !== "settings" && r.kind === "report")) st.report = undefined;
  if (route.kind === "item") noteOpened(route.id);
  ctx.rerender();
  // Back on the list, the report or the duplicates, focus returns to the row the item was opened from (the copy in view, when it is listed twice).
  if (listsItems(route) && from.kind === "item") {
    const id = from.id;
    ctx.afterRender(() => {
      const rows = [...document.querySelectorAll<HTMLElement>(`[data-item="${CSS.escape(id)}"]`)];
      const seen = rows.find((r) => {
        const b = r.getBoundingClientRect();
        return b.top >= 0 && b.bottom <= innerHeight;
      });
      (seen ?? rows[0])?.focus({ preventScroll: true });
    });
  }
}

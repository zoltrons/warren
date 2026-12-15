// Vault list screen: search bar, filter chips, sort menu, banners, grouped sections and keyboard navigation.
import { byRelevance, parseQuery } from "../shared/search.ts";
import type { PageMatches, VaultItem } from "../shared/messages.ts";
import { type Child, chipRow, h, inputVal, plural, pruneNear, setUiPref, t, uiPref } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { newItem } from "./vault-edit.ts";
import { bindRowEvents, itemRow, matches, saveFromPage, searchable, sortItems, suggestionRow } from "./vault-list-rows.ts";
import { siteNoticeNodes } from "./vault-site-actions.ts";
import { bellButton } from "./notices.ts";
import { TYPE_LABEL } from "./vault-schema.ts";
import { clearOpened, type Ctx, errorBox, firstGrapheme, iconButton, loadOpened, menu, open, recentShown, sectionTitle, SORT_KEY, SORTS, st, syncNow, topBar } from "./vault-shared.ts";

export { bindRowEvents, fill, itemRow, sortItems } from "./vault-list-rows.ts";
export { TYPE_LABEL } from "./vault-schema.ts";

const EMPTY_KEYS: Record<string, [string, string | undefined]> = {
  trash: ["trashEmpty", "trashEmptyHint"],
  archive: ["archiveEmpty", "archiveEmptyHint"],
  fav: ["favoritesEmpty", undefined],
};

export function emptyState(ctx: Ctx, q: string): HTMLElement {
  const filtered = !!(q || st.folder);
  const [key, hint] = EMPTY_KEYS[st.folder] ?? (filtered ? ["noMatches", "noMatchesHint"] : ["vaultEmpty", "vaultEmptyHint"]);
  return h(
    "div",
    { class: "empty" },
    h("strong", {}, t(key)),
    hint ? h("p", {}, t(hint)) : null,
    filtered
      ? h("button", { type: "button", class: "btn text small", onclick: () => ((st.query = ""), (st.folder = ""), ctx.rerender()) }, t(st.folder ? "clearFilters" : "clearSearch"))
      : h(
          "div",
          { class: "row-actions" },
          h("button", { type: "button", class: "btn text small", onclick: () => ctx.goto("settings", t("importVault")) }, icon("download"), t("importVault")),
          h("button", { type: "button", class: "btn filled small", onclick: () => void newItem(ctx) }, icon("plus"), t("newItem")),
        ),
  );
}

/** Search results drawn at once; the rest on "Show all", so typing stays quick in a vault of thousands. */
const RESULT_ROWS = 200;
/** Rows built synchronously on first paint (~4.5 popup viewports); the rest append in rAF chunks to keep INP < 16ms. */
const INITIAL_ROWS = 48;
const CHUNK_ROWS = 64;
/** The query whose results the user asked to see in full. */
let allResultsFor: string | undefined;
/** Saved scroll offset of the list screen so returning from an item renders past the anchor synchronously. */
let scrollHintY = 0;
export const setListScrollHint = (y: number): void => { scrollHintY = y; };
/** Cancels any previous incremental fill when the list re-renders, filters, searches or locks. */
let fillSeq = 0;
let flushPending: (() => void) | undefined;
export const cancelListFill = (): void => { fillSeq++; flushPending = undefined; };

const rowGroup = (list: VaultItem[]) => h("div", { class: "group", role: "list" }, ...list.map(itemRow));

function siteNodes(ctx: Ctx, page: PageMatches, items: VaultItem[], browsing: boolean, shownAbove: Set<string>): Child[] {
  const host = page.host;
  if (!host) return [];
  const ids = new Set(page.items.filter((i) => i.type === 1).map((i) => i.id));
  const site = items.filter((i) => ids.has(i.id));
  for (const i of site) shownAbove.add(i.id);
  const notices = siteNoticeNodes(page);
  // An empty vault leads with its own empty state: no site heading over nothing.
  if (!items.length || (!site.length && !notices.length && !browsing)) return [];
  return [
    sectionTitle(t("onThisSite", host)),
    ...notices,
    site.length ? h("div", { class: "group", role: "list" }, ...site.map(suggestionRow)) : null,
    browsing ? h("button", { type: "button", class: "btn text small add-page", onclick: () => void saveFromPage(ctx) }, icon("plus"), t("saveFromPage")) : null,
  ];
}

function pageTypeNodes(page: PageMatches): Child[] {
  const out: Child[] = [];
  for (const [type, title] of [[3, "typeCards"], [4, "typeIdentities"]] as const) {
    const list = page.items.filter((i) => i.type === type);
    if (list.length) out.push(sectionTitle(t(title)), h("div", { class: "group", role: "list" }, ...list.map(suggestionRow)));
  }
  return out;
}

function recentNodes(ctx: Ctx, items: VaultItem[], shownAbove: Set<string>): Child[] {
  if (items.length <= 8 || !recentShown()) return [];
  const opened = loadOpened();
  const recent = items
    .filter((i) => opened[i.id] && !shownAbove.has(i.id))
    .toSorted((a, b) => (opened[b.id]?.at ?? 0) - (opened[a.id]?.at ?? 0))
    .slice(0, 3);
  if (!recent.length) return [];
  return [
    h("div", { class: "section-head" }, sectionTitle(t("recentlyOpened")), h("button", { type: "button", class: "btn text small", onclick: () => void clearOpened().then(() => ctx.rerender()) }, t("clear"))),
    rowGroup(recent),
  ];
}

function letterOf(name: string): string {
  const first = firstGrapheme(name);
  return /[\p{L}\p{N}]/u.test(first) ? first : "#";
}

interface ChunkState {
  box: HTMLElement;
  items: VaultItem[];
  grouped: boolean;
  index: number;
  letter: string;
  group: HTMLElement | undefined;
  tail: Child;
}

function ensureGroup(state: ChunkState, item: VaultItem, frag: DocumentFragment): HTMLElement {
  const l = state.grouped ? letterOf(item.name) : "";
  if (!state.group || (state.grouped && l !== state.letter)) {
    state.letter = l;
    if (state.grouped) frag.appendChild(h("h2", { class: "letter" }, l));
    state.group = h("div", { class: "group", role: "list" });
    frag.appendChild(state.group);
  }
  return state.group;
}

function appendRows(state: ChunkState, limit: number): void {
  const frag = document.createDocumentFragment();
  for (let added = 0; state.index < state.items.length && added < limit; added++) {
    const item = state.items[state.index++];
    if (item) ensureGroup(state, item, frag).appendChild(itemRow(item));
  }
  if (state.index >= state.items.length && state.tail) frag.appendChild(typeof state.tail === "string" ? document.createTextNode(state.tail) : state.tail);
  if (frag.childNodes.length) state.box.appendChild(frag);
}

function scheduleChunks(state: ChunkState, seq: number): void {
  const flushAll = () => { if (seq === fillSeq) { flushPending = undefined; appendRows(state, state.items.length - state.index); } };
  flushPending = flushAll;
  let wasConnected = state.box.isConnected;
  const step = () => {
    if (seq !== fillSeq) return;
    if (!state.box.isConnected) {
      // During a view transition, fillList runs before swap() attaches the new box: keep waiting until attached.
      if (!wasConnected) requestAnimationFrame(step);
      return;
    }
    wasConnected = true;
    appendRows(state, CHUNK_ROWS);
    if (state.index < state.items.length) requestAnimationFrame(step);
    else if (flushPending === flushAll) flushPending = undefined;
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(step);
  else flushAll();
}

function appendRest(ctx: Ctx, box: HTMLElement, opts: { items: VaultItem[]; rest: VaultItem[]; q: string; grouped: boolean; seq: number; hintY: number }): void {
  const { items, rest, q, grouped, seq, hintY } = opts;
  if (!rest.length) return;
  const cut = !grouped && !!q && allResultsFor !== q && rest.length > RESULT_ROWS;
  const shown = cut ? rest.slice(0, RESULT_ROWS) : rest;
  const tail = cut ? h("button", { type: "button", class: "btn text small", onclick: () => ((allResultsFor = q), fillList(ctx, box, items, q)) }, t("showAllResults", String(rest.length))) : null;
  const minRows = hintY > 0 ? Math.max(INITIAL_ROWS, Math.ceil(hintY / 40) + 40) : INITIAL_ROWS;
  const state: ChunkState = { box, items: shown, grouped, index: 0, letter: "", group: undefined, tail };
  appendRows(state, minRows);
  if (state.index < state.items.length) scheduleChunks(state, seq);
}

function leadSections(ctx: Ctx, ordered: VaultItem[], q: string, page: PageMatches | undefined): { nodes: Child[]; rest: VaultItem[] } {
  const browsing = !q && !st.folder;
  const shownAbove = new Set<string>();
  const nodes: Child[] = page ? siteNodes(ctx, page, ordered, browsing, shownAbove) : [];
  const favs = q ? [] : ordered.filter((i) => i.favorite && !shownAbove.has(i.id));
  const rest = favs.length ? ordered.filter((i) => !i.favorite) : ordered;
  if (favs.length) {
    nodes.push(sectionTitle(t("favorites")), rowGroup(favs));
    for (const i of favs) shownAbove.add(i.id);
  }
  if (browsing) nodes.push(...recentNodes(ctx, ordered, shownAbove));
  // Cards and identities to fill on this page belong to no site: headings of their own, like the official client.
  if (page && browsing) nodes.push(...pageTypeNodes(page));
  return { nodes, rest };
}

const activePage = (q: string): PageMatches | undefined => (st.folder !== "trash" && !q && st.page?.host ? st.page : undefined);
const toDom = (nodes: Child[]): (Node | string)[] => nodes.filter((n): n is Node | string => !!n);

export function fillList(ctx: Ctx, box: HTMLElement, items: VaultItem[], q: string) {
  const seq = ++fillSeq;
  flushPending = undefined;
  const hintY = scrollHintY;
  scrollHintY = 0;
  const ordered = q ? byRelevance(items, q, (i) => searchable(i).name) : items;
  const page = activePage(q);
  if (!ordered.length) {
    const lead = page ? siteNodes(ctx, page, ordered, !q && !st.folder, new Set()) : [];
    box.replaceChildren(...toDom([...lead, emptyState(ctx, q)]));
  } else {
    const { nodes, rest } = leadSections(ctx, ordered, q, page);
    box.replaceChildren(...toDom(nodes));
    appendRest(ctx, box, { items, rest, q, grouped: !q && (st.sort === "name" || st.sort === "nameDesc"), seq, hintY });
  }
  if (box.isConnected) pruneNear();
}

export function arrowNav(box: HTMLElement) {
  box.addEventListener("keydown", (e) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    if (e.key === "End") flushPending?.();
    const rows = [...box.querySelectorAll<HTMLElement>("[role=listitem] > .row-main")];
    const at = document.activeElement instanceof HTMLElement ? rows.indexOf(document.activeElement) : -1;
    if (at < 0) return;
    e.preventDefault();
    // Up from the first row goes back to the search box it came from.
    if (at === 0 && e.key === "ArrowUp") {
      document.getElementById("vault-search")?.focus();
      return;
    }
    const moves: Record<string, number> = { Home: 0, End: rows.length - 1, ArrowDown: at + 1, ArrowUp: at - 1 };
    const next = moves[e.key] ?? at;
    rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
  });
}

export let skeletonShown = false;
/** The skeleton while the first list loads; the list that replaces it fades in (popup.css .list-body.enter). */
export function listOrSkeleton(list: HTMLElement): HTMLElement {
  const loading = st.loading && !st.list;
  if (!loading && skeletonShown) list.classList.add("enter");
  skeletonShown = loading;
  return loading ? skeletonList() : list;
}

export function skeletonList(): HTMLElement {
  return h(
    "div",
    { class: "group", "aria-hidden": "true" },
    ...Array.from({ length: 7 }, () =>
      h("div", { class: "row skeleton" }, h("span", { class: "tile skeleton-tile" }), h("div", { class: "body" }, h("span", { class: "skeleton-line w40" }), h("span", { class: "skeleton-line w70" }))),
    ),
  );
}

function makeSortButton(ctx: Ctx): HTMLElement {
  const btn = iconButton(
    "sort",
    t("sort"),
    () =>
      menu(
        btn,
        t("sort"),
        SORTS.map((s) => ({
          label: t(s.label),
          checked: st.sort === s.id,
          onClick: () => {
            st.sort = s.id;
            try {
              localStorage.setItem(SORT_KEY, s.id);
            } catch {
              /* no storage */
            }
            ctx.rerender();
          },
        })),
        true,
      ),
    { class: "icon-btn sm", "aria-haspopup": "menu" },
  );
  return btn;
}

const BASE_FILTER_CHIPS: readonly [string, string, IconName][] = [
  ["fav", "favorites", "starBorder"], // outline, like the other chips' glyphs
  ["t:1", "typeLogin", "key"],
  ["t:3", "typeCard", "card"],
  ["t:4", "typeIdentity", "user"],
  ["t:2", "typeNote", "note"],
];

function filterChip(id: string, text: string, onPick: (id: string) => void, ic?: IconName): HTMLElement {
  return h(
    "button",
    { type: "button", class: "chip", id: `chip-${id}`, "data-chip": id, "aria-pressed": String(st.folder === id), onclick: () => onPick(id) },
    ic ? icon(ic) : null,
    text,
  );
}

function dynamicFilterChips(onPick: (id: string) => void): Child[] {
  const items = st.list?.items ?? [];
  const folders = st.list?.folders ?? [];
  const out: Child[] = [];
  for (const [type, ic] of [[5, "key"], [6, "landmark"], [7, "card"], [8, "globe"]] as const) {
    if (items.some((i) => i.type === type)) out.push(filterChip(`t:${type}`, t(TYPE_LABEL[type] ?? "untitled"), onPick, ic));
  }
  if (items.some((i) => i.reused)) out.push(filterChip("reused", t("filterReused"), onPick, "error"));
  if (items.some((i) => i.weak)) out.push(filterChip("weak", t("filterWeak"), onPick, "error"));
  for (const f of folders) out.push(filterChip(f.id, f.name, onPick, "folder"));
  if (folders.length) out.push(filterChip("none", t("noFolder"), onPick, "folder"));
  return out;
}

function filterChips(ctx: Ctx, redraw: () => void): HTMLElement {
  const hidden = st.list?.items.length === 0 && !st.list.trash.length && !st.list.archive.length;
  const onPick = (id: string) => {
    st.folder = st.folder === id ? "" : id;
    for (const b of row.querySelectorAll<HTMLElement>("[data-chip]")) b.setAttribute("aria-pressed", String(b.dataset.chip === st.folder));
    if (window.scrollY) window.scrollTo(0, 0);
    redraw();
  };
  const row = chipRow(
    // Filters over an empty vault could only ever say "no matches".
    { role: "group", "aria-label": t("filters"), hidden },
    ...BASE_FILTER_CHIPS.map(([id, key, ic]) => filterChip(id, t(key), onPick, ic)),
    ...dynamicFilterChips(onPick),
    st.list?.archive.length ? filterChip("archive", t("archiveCount", String(st.list.archive.length)), onPick, "archive") : null,
    st.list?.trash.length ? filterChip("trash", t("trashCount", String(st.list.trash.length)), onPick, "trash") : null,
    h("button", { type: "button", class: "chip", onclick: () => open(ctx, { kind: "report" }) }, icon("shield"), t("securityReport")),
    h("button", { type: "button", class: "chip", onclick: () => open(ctx, { kind: "folders" }) }, icon("edit"), t("folders")),
  );
  return row;
}

function listBanner(ctx: Ctx): Child {
  // The default-manager offer, asked once. Weak and reused passwords are under the bell (notices.ts), not here.
  const settings = ctx.settings();
  if (settings && !settings.defaultManager && uiPref("defaultAsked") !== "yes" && st.list?.items.length) {
    return h(
      "div",
      { class: "notice banner", role: "region", "aria-label": t("defaultAskTitle") },
      icon("shield"),
      h(
        "div",
        {},
        h("strong", {}, t("defaultAskTitle")),
        h("p", { class: "caption" }, t("defaultAskBody")),
        h(
          "div",
          { class: "row-actions" },
          h("button", { type: "button", class: "btn tonal small", onclick: () => ctx.goto("settings", t("defaultManager")) }, t("defaultAskOpen")),
          h("button", { type: "button", class: "btn text small", onclick: () => (setUiPref("defaultAsked", "yes"), ctx.rerender()) }, t("defaultAskLater")),
        ),
      ),
    );
  }
  return null;
}

function searchControl(redraw: () => void): HTMLElement {
  let typing: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    st.query = "";
    input.value = "";
    clearBtn.hidden = true;
    redraw();
  };
  const input = h("input", {
    id: "vault-search",
    type: "search",
    placeholder: t("searchVault"),
    "aria-label": t("searchVault"),
    "aria-keyshortcuts": "/",
    title: t("searchHint"),
    value: st.query,
    ...(st.sawList ? {} : { "data-autofocus": "1" }),
    oninput: (e: Event) => {
      st.query = inputVal(e);
      clearBtn.hidden = !st.query;
      // List only, so the search box keeps focus and caret. A big vault waits for a pause in the typing.
      clearTimeout(typing);
      if ((st.list?.items.length ?? 0) > 1000) typing = setTimeout(redraw, 120);
      else redraw();
    },
    onkeydown: (e: KeyboardEvent) => {
      // ArrowDown steps into the results; Enter opens the first one.
      const first = document.querySelector<HTMLElement>(".list-body [role=listitem] > .row-main");
      if ((e.key === "ArrowDown" || e.key === "Enter") && first && !e.isComposing) {
        e.preventDefault();
        if (e.key === "Enter") first.click();
        else first.focus();
        return;
      }
      if (e.key === "Escape" && st.query) {
        e.stopPropagation();
        reset();
      }
    },
  });
  st.sawList = true;
  const clearBtn = h(
    "button",
    { type: "button", class: "icon-btn sm", "aria-label": t("clearSearch"), title: t("clearSearch"), hidden: !st.query, onclick: () => (reset(), input.focus()) },
    icon("close"),
  );
  return h("div", { class: "search" }, icon("search"), input, clearBtn);
}

function listSource(): VaultItem[] {
  if (st.folder === "trash") return st.list?.trash ?? [];
  if (st.folder === "archive") return st.list?.archive ?? [];
  return st.list?.items ?? [];
}

export function listView(ctx: Ctx): HTMLElement {
  if (st.folder === "trash" && st.list && !st.list.trash.length) st.folder = ""; // the trash was emptied
  if (st.folder === "archive" && st.list && !st.list.archive.length) st.folder = ""; // the last item left the archive
  const listBox = h("div", { class: "list-body" });
  bindRowEvents(listBox, ctx);
  arrowNav(listBox);
  const sortBtn = makeSortButton(ctx);
  const addBtn = iconButton("plus", t("newItem"), () => void newItem(ctx), { class: "icon-btn sm add" });
  const status = h("p", { class: "sr-only", role: "status" });
  const redraw = () => {
    const q = st.query.trim().toLowerCase();
    const source = listSource();
    const items = sortItems(source.filter((i) => matches(i, parseQuery(st.query))));
    fillList(ctx, listBox, items, q);
    const loading = st.loading && !st.list;
    // The empty vault leads with its own "New item" (emptyState): the header one would say it twice.
    addBtn.hidden = !loading && !items.length && !q && !st.folder; // not under the first-load skeleton
    if (sortBtn instanceof HTMLButtonElement) sortBtn.disabled = !loading && !source.length;
    // Said to screen readers while a search or filter is on: how many items it leaves (polite, so typing is not cut).
    if (!q && !st.folder) status.textContent = "";
    else status.textContent = items.length ? plural("itemsFound", items.length) : t("noMatches");
  };
  redraw();
  return h(
    "div",
    { class: "page list-page" },
    h("h1", { class: "sr-only" }, t("vault")),
    topBar(
      searchControl(redraw),
      bellButton(ctx),
      sortBtn,
      iconButton("refresh", t("syncNow"), () => void syncNow(ctx, true), { id: "vault-sync", class: `icon-btn sm${st.syncing ? " spin" : ""}`, disabled: st.syncing }),
      iconButton("lock", t("lockNow"), () => ctx.lock(), { class: "icon-btn sm" }),
      addBtn,
    ),
    filterChips(ctx, redraw),
    errorBox(),
    listBanner(ctx),
    status,
    listOrSkeleton(listBox),
  );
}

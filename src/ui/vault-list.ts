// Vault list screen: search bar, filter picker, sort menu, banners, grouped sections and keyboard navigation.
import { byRelevance, parseQuery } from "../shared/search.ts";
import type { PageMatches, VaultItem } from "../shared/messages.ts";
import { type Child, debounced, h, inputVal, plural, pruneNear, setUiPref, t, uiPref } from "./dom.ts";
import { icon } from "./icons.ts";
import { newItem } from "./vault-edit.ts";
import { bindRowEvents, itemRow, matches, saveFromPage, searchable, sortItems, suggestionRow } from "./vault-list-rows.ts";
import { siteNoticeNodes } from "./vault-site-actions.ts";
import { bellButton } from "./notices.ts";
import { emptyView, predicate, reconcile, trees } from "./vault-scope.ts";
import { filterBar, hasFilters } from "./vault-filters.ts";
import { clearOpened, type Ctx, errorBox, firstGrapheme, iconButton, loadOpened, menu, recentShown, rememberFilters, retryButton, sectionTitle, SORT_KEY, SORTS, st, syncNow, topBar } from "./vault-shared.ts";

export { bindRowEvents, fill, itemRow, sortItems } from "./vault-list-rows.ts";
export { TYPE_LABEL } from "./vault-schema.ts";

function emptyMessage(q: string): [string, string?] {
  const { favorites, folder, kind, owner, collection } = st.filters;
  if (!q && !folder.length && !kind && !owner.length && !collection.length && favorites) return ["favoritesEmpty"];
  if (q) return ["noMatches", "noMatchesHint"];
  if (hasFilters()) return ["noFilterMatches"];
  return ["vaultEmpty", "vaultEmptyHint"];
}

export function emptyState(ctx: Ctx, q: string): HTMLElement {
  const filtered = !!q || hasFilters();
  const [key, hint] = emptyMessage(q);
  return h(
    "div",
    { class: "empty" },
    h("strong", {}, t(key)),
    hint ? h("p", {}, t(hint)) : null,
    q ? h("button", { type: "button", class: "btn text small", onclick: () => ((st.filters.query = ""), rememberFilters(), ctx.rerender()) }, t("clearSearch")) : null,
    hasFilters() ? h("button", { type: "button", class: "btn text small", onclick: () => ((st.filters = { ...emptyView(), query: st.filters.query }), rememberFilters(), ctx.rerender()) }, t("clearFilters")) : null,
    !filtered && h(
          "div",
          { class: "row-actions" },
          h("button", { type: "button", class: "btn text small", onclick: () => ctx.goto("settings", t("importVault")) }, icon("upload"), t("importVault")),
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
    // Not on a site that imitates another: the offer would vouch for it, right under the warning.
    browsing && !page.lookalike ? h("button", { type: "button", class: "btn text small add-page", onclick: () => void saveFromPage(ctx) }, icon("plus"), t("saveFromPage")) : null,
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
  const browsing = !q && !hasFilters();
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

const activePage = (q: string): PageMatches | undefined => (!hasFilters() && !q && st.page?.host ? st.page : undefined);
const toDom = (nodes: Child[]): (Node | string)[] => nodes.filter((n): n is Node | string => !!n);

export function fillList(ctx: Ctx, box: HTMLElement, items: VaultItem[], q: string) {
  const seq = ++fillSeq;
  flushPending = undefined;
  const hintY = scrollHintY;
  scrollHintY = 0;
  const ordered = q ? byRelevance(items, q, (i) => searchable(i).name) : items;
  const page = activePage(q);
  if (!ordered.length) {
    const lead = page ? siteNodes(ctx, page, ordered, !q && !hasFilters(), new Set()) : [];
    box.replaceChildren(...toDom([...lead, emptyState(ctx, q)]));
  } else {
    const { nodes, rest } = leadSections(ctx, ordered, q, page);
    const grouped = !q && (st.sort === "name" || st.sort === "nameDesc");
    // Sorted by name, the letters head the rest of the vault; in any other order it would run on from the section above.
    if (nodes.length && rest.length && !grouped) nodes.push(sectionTitle(t("allItems")));
    box.replaceChildren(...toDom(nodes));
    appendRest(ctx, box, { items, rest, q, grouped, seq, hintY });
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

function searchControl(redraw: () => void) {
  const typed = debounced(redraw, 120);
  const reset = () => {
    st.filters.query = "";
    rememberFilters();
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
    value: st.filters.query,
    ...(st.sawList ? {} : { "data-autofocus": "1" }),
    oninput: (e: Event) => {
      st.filters.query = inputVal(e);
      rememberFilters();
      clearBtn.hidden = !st.filters.query;
      // List only, so the search box keeps focus and caret. A big vault waits for a pause in the typing.
      if ((st.list?.items.length ?? 0) > 1000) typed.later();
      else redraw();
    },
    onkeydown: (e: KeyboardEvent) => {
      // ArrowDown steps into the results; Enter opens the first one, of what is typed and not of the list before it.
      if ((e.key === "ArrowDown" || e.key === "Enter") && !e.isComposing) typed.flush();
      const first = document.querySelector<HTMLElement>(".list-body [role=listitem] > .row-main");
      if ((e.key === "ArrowDown" || e.key === "Enter") && first && !e.isComposing) {
        e.preventDefault();
        if (e.key === "Enter") first.click();
        else first.focus();
        return;
      }
      if (e.key === "Escape" && st.filters.query) {
        e.stopPropagation();
        reset();
      }
    },
  });
  st.sawList = true;
  const clearBtn = h(
    "button",
    { type: "button", class: "icon-btn sm", "aria-label": t("clearSearch"), title: t("clearSearch"), hidden: !st.filters.query, onclick: () => (reset(), input.focus()) },
    icon("close"),
  );
  return {
    element: h("div", { class: "search" }, h("img", { class: "lead", src: "icons/warren-128.png", alt: "" }), input, clearBtn),
    sync: () => {
      typed.cancel();
      input.value = st.filters.query;
      clearBtn.hidden = !st.filters.query;
      redraw();
    },
  };
}

function listSource(): VaultItem[] {
  if (st.filters.kind === "trash") return st.list?.trash ?? [];
  if (st.filters.kind === "archive") return st.list?.archive ?? [];
  return st.list?.items ?? [];
}

export function listView(ctx: Ctx): HTMLElement {
  const index = trees(st.list, t("myItems"));
  if (st.list) reconcile(st.filters, st.list, index);
  const listBox = h("div", { class: "list-body" });
  bindRowEvents(listBox, ctx);
  arrowNav(listBox);
  const sortBtn = makeSortButton(ctx);
  const addBtn = iconButton("plus", t("newItem"), () => void newItem(ctx), { class: "icon-btn sm add" });
  const count = h("span", { class: "result-count", "aria-hidden": "true" });
  const status = h("p", { class: "sr-only", role: "status" });
  const search = searchControl(() => redraw());
  const redraw = () => {
    const q = st.filters.query.trim().toLowerCase();
    const narrowed = !!q || hasFilters();
    const source = listSource();
    const clauses = parseQuery(st.filters.query);
    const selected = predicate(st.filters, index);
    const items = sortItems(source.filter((i) => selected(i) && matches(i, clauses)));
    // While browsing, its room goes to the filters' names; a search or a filter says how many it leaves.
    count.textContent = st.list && narrowed ? plural("itemsFound", items.length) : "";
    fillList(ctx, listBox, items, q);
    const loading = st.loading && !st.list;
    // The empty vault leads with its own "New item" (emptyState): the header one would say it twice.
    addBtn.hidden = !!st.list && !items.length && !narrowed;
    if (sortBtn instanceof HTMLButtonElement) sortBtn.disabled = !loading && !source.length;
    // Said to screen readers while a search or filter is on: how many items it leaves (polite, so typing is not cut).
    if (!narrowed) status.textContent = "";
    else status.textContent = items.length ? plural("itemsFound", items.length) : t("noMatches");
  };
  redraw();
  return h(
    "div",
    { class: "page list-page" },
    h("h1", { class: "sr-only" }, t("vault")),
    topBar(
      search.element,
      bellButton(ctx),
      iconButton("refresh", t("syncNow"), () => void syncNow(ctx, true), { id: "vault-sync", class: `icon-btn sm${st.syncing ? " spin" : ""}`, disabled: st.syncing }),
      iconButton("lock", t("lockNow"), () => ctx.lock(), { class: "icon-btn sm" }),
      addBtn,
    ),
    filterBar(ctx, search.sync, { count, sort: sortBtn }, index),
    errorBox(),
    listBanner(ctx),
    status,
    st.list || st.loading ? listOrSkeleton(listBox) : retryButton(() => ((st.error = undefined), ctx.rerender())), // vaultScreen loads it
  );
}

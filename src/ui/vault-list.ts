// Vault list screen: search bar, filter chips, sort menu, banners, grouped sections and keyboard navigation.
import { byRelevance, parseQuery } from "../shared/search.ts";
import type { PageMatches, VaultItem } from "../shared/messages.ts";
import { type Child, chipRow, h, inputVal, plural, setUiPref, t, uiPref } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { newItem } from "./vault-edit.ts";
import { itemRow, matches, saveFromPage, searchable, sortItems, suggestionRow } from "./vault-list-rows.ts";
import { TYPE_LABEL } from "./vault-schema.ts";
import { clearOpened, type Ctx, errorBox, iconButton, loadOpened, menu, open, recentShown, sectionTitle, SORT_KEY, SORTS, st, syncNow, topBar } from "./vault-shared.ts";

export { fill, itemRow, sortItems } from "./vault-list-rows.ts";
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
/** The query whose results the user asked to see in full. */
let allResultsFor: string | undefined;

const rowGroup = (ctx: Ctx, list: VaultItem[]) => h("div", { class: "group", role: "list" }, ...list.map((i) => itemRow(ctx, i)));

function siteNodes(ctx: Ctx, page: PageMatches, items: VaultItem[], browsing: boolean, shownAbove: Set<string>): Child[] {
  const host = page.host;
  if (!host) return [];
  const ids = new Set(page.items.filter((i) => i.type === 1).map((i) => i.id));
  const site = items.filter((i) => ids.has(i.id));
  for (const i of site) shownAbove.add(i.id);
  // An empty vault leads with its own empty state: no site heading over nothing.
  if (!items.length || (!site.length && !browsing)) return [];
  return [
    sectionTitle(t("onThisSite", host)),
    site.length ? h("div", { class: "group", role: "list" }, ...site.map((i) => suggestionRow(ctx, i))) : null,
    browsing ? h("button", { type: "button", class: "btn text small add-page", onclick: () => void saveFromPage(ctx) }, icon("plus"), t("saveFromPage")) : null,
  ];
}

function pageTypeNodes(ctx: Ctx, page: PageMatches): Child[] {
  const out: Child[] = [];
  for (const [type, title] of [[3, "typeCards"], [4, "typeIdentities"]] as const) {
    const list = page.items.filter((i) => i.type === type);
    if (list.length) out.push(sectionTitle(t(title)), h("div", { class: "group", role: "list" }, ...list.map((i) => suggestionRow(ctx, i))));
  }
  return out;
}

function flatResults(ctx: Ctx, box: HTMLElement, items: VaultItem[], rest: VaultItem[], q: string): Child[] {
  if (!rest.length) return [];
  const cut = !!q && allResultsFor !== q && rest.length > RESULT_ROWS;
  return [
    rowGroup(ctx, cut ? rest.slice(0, RESULT_ROWS) : rest),
    cut ? h("button", { type: "button", class: "btn text small", onclick: () => ((allResultsFor = q), fillList(ctx, box, items, q)) }, t("showAllResults", String(rest.length))) : null,
  ];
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
    rowGroup(ctx, recent),
  ];
}

function letterGroups(ctx: Ctx, rest: VaultItem[]): Child[] {
  const out: Child[] = [];
  let letter = "";
  let bucket: VaultItem[] = [];
  const flush = () => {
    if (!bucket.length) return;
    out.push(h("h2", { class: "letter" }, letter), rowGroup(ctx, bucket));
    bucket = [];
  };
  for (const i of rest) {
    const first = i.name[0] ?? "";
    const l = /[\p{L}\p{N}]/u.test(first) ? first.toUpperCase() : "#";
    if (l !== letter) {
      flush();
      letter = l;
    }
    bucket.push(i);
  }
  flush();
  return out;
}

function nonEmptyListNodes(
  ctx: Ctx,
  box: HTMLElement,
  opts: { items: VaultItem[]; ordered: VaultItem[]; q: string; shownAbove: Set<string>; page: PageMatches | undefined },
): Child[] {
  const { items, ordered, q, shownAbove, page } = opts;
  const nodes: Child[] = [];
  const browsing = !q && !st.folder;
  const grouped = !q && (st.sort === "name" || st.sort === "nameDesc");
  // Favorites next; a letter index is kept for the rest. A favorite already listed for this site above is skipped.
  const favs = q ? [] : ordered.filter((i) => i.favorite && !shownAbove.has(i.id));
  const rest = favs.length ? ordered.filter((i) => !i.favorite) : ordered;
  if (favs.length) {
    nodes.push(sectionTitle(t("favorites")), rowGroup(ctx, favs));
    for (const i of favs) shownAbove.add(i.id);
  }
  if (browsing) nodes.push(...recentNodes(ctx, ordered, shownAbove));
  // Cards and identities to fill on this page belong to no site: headings of their own, like the official client.
  if (page && browsing) nodes.push(...pageTypeNodes(ctx, page));
  nodes.push(...(grouped ? letterGroups(ctx, rest) : flatResults(ctx, box, items, rest, q)));
  return nodes;
}

export function fillList(ctx: Ctx, box: HTMLElement, items: VaultItem[], q: string) {
  const nodes: Child[] = [];
  const ordered = q ? byRelevance(items, q, (i) => searchable(i).name) : items;
  const browsing = !q && !st.folder;
  const page = st.folder !== "trash" && !q && st.page?.host ? st.page : undefined;
  const shownAbove = new Set<string>();
  // The site's own logins lead, also inside a filter (the ones the filter keeps).
  if (page) nodes.push(...siteNodes(ctx, page, ordered, browsing, shownAbove));
  if (!ordered.length) nodes.push(emptyState(ctx, q));
  else nodes.push(...nonEmptyListNodes(ctx, box, { items, ordered, q, shownAbove, page }));
  box.replaceChildren(...nodes.filter((n): n is Node | string => !!n));
}

export function arrowNav(box: HTMLElement) {
  box.addEventListener("keydown", (e) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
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

function filterChip(ctx: Ctx, id: string, text: string, ic?: IconName): HTMLElement {
  return h(
    "button",
    { type: "button", class: "chip", id: `chip-${id}`, "aria-pressed": String(st.folder === id), onclick: () => ((st.folder = st.folder === id ? "" : id), ctx.rerender()) },
    ic ? icon(ic) : null,
    text,
  );
}

function dynamicFilterChips(ctx: Ctx): Child[] {
  const items = st.list?.items ?? [];
  const folders = st.list?.folders ?? [];
  const out: Child[] = [];
  for (const [type, ic] of [[6, "landmark"], [7, "card"], [8, "globe"]] as const) {
    if (items.some((i) => i.type === type)) out.push(filterChip(ctx, `t:${type}`, t(TYPE_LABEL[type] ?? "untitled"), ic));
  }
  if (items.some((i) => i.reused)) out.push(filterChip(ctx, "reused", t("filterReused"), "error"));
  if (items.some((i) => i.weak)) out.push(filterChip(ctx, "weak", t("filterWeak"), "error"));
  for (const f of folders) out.push(filterChip(ctx, f.id, f.name, "folder"));
  if (folders.length) out.push(filterChip(ctx, "none", t("noFolder"), "folder"));
  return out;
}

function filterChips(ctx: Ctx): HTMLElement {
  const hidden = st.list?.items.length === 0 && !st.list.trash.length && !st.list.archive.length;
  return chipRow(
    // Filters over an empty vault could only ever say "no matches".
    { role: "group", "aria-label": t("filters"), hidden },
    ...BASE_FILTER_CHIPS.map(([id, key, ic]) => filterChip(ctx, id, t(key), ic)),
    ...dynamicFilterChips(ctx),
    st.list?.archive.length ? filterChip(ctx, "archive", t("archiveCount", String(st.list.archive.length)), "archive") : null,
    st.list?.trash.length ? filterChip(ctx, "trash", t("trashCount", String(st.list.trash.length)), "trash") : null,
    h("button", { type: "button", class: "chip", onclick: () => open(ctx, { kind: "report" }) }, icon("shield"), t("securityReport")),
    h("button", { type: "button", class: "chip", onclick: () => open(ctx, { kind: "folders" }) }, icon("edit"), t("folders")),
  );
}

const attentionCount = () =>
  !st.attentionHidden && uiPref("attentionBanner") === "on" && !st.query && !st.folder
    ? (st.list?.items.filter((i) => i.reused || i.weak).length ?? 0)
    : 0;

function listBanner(ctx: Ctx): Child {
  // One banner at a time, so the list stays near the top. The default-manager offer goes first: it is asked once and
  // never again, while "Not now" on the attention banner only lasts until the popup closes, so the other order could
  // hold the offer back for good.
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
  const attention = attentionCount();
  if (!attention) return null;
  return h(
    "div",
    { class: "notice banner warn", role: "region", "aria-label": t("securityReport") },
    icon("error"),
    h(
      "div",
      {},
      h("strong", {}, t("attentionTitle", String(attention))),
      h("p", { class: "caption" }, t("attentionBody")),
      h(
        "div",
        { class: "row-actions" },
        h("button", { type: "button", class: "btn tonal small", onclick: () => open(ctx, { kind: "report" }) }, t("attentionReview")),
        h("button", { type: "button", class: "btn text small", onclick: () => ((st.attentionHidden = true), ctx.rerender()) }, t("defaultAskLater")),
        // For good; Settings → "Weak and reused password banner" brings it back.
        h("button", { type: "button", class: "btn text small", onclick: () => (setUiPref("attentionBanner", "off"), ctx.rerender()) }, t("attentionNever")),
      ),
    ),
  );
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
  arrowNav(listBox);
  const addBtn = iconButton("plus", t("newItem"), () => void newItem(ctx), { class: "icon-btn sm add" });
  const status = h("p", { class: "sr-only", role: "status" });
  const redraw = () => {
    const q = st.query.trim().toLowerCase();
    const items = sortItems(listSource().filter((i) => matches(i, parseQuery(st.query))));
    fillList(ctx, listBox, items, q);
    // The empty vault leads with its own "New item" (emptyState): the header one would say it twice.
    addBtn.hidden = !(st.loading && !st.list) && !items.length && !q && !st.folder; // not under the first-load skeleton
    // Said to screen readers while a search or filter is on: how many items it leaves (polite, so typing is not cut).
    if (!q && !st.folder) status.textContent = "";
    else status.textContent = items.length ? plural("itemsFound", items.length) : t("noMatches");
  };
  redraw();
  return h(
    "div",
    { class: "page list-page" },
    topBar(
      searchControl(redraw),
      makeSortButton(ctx),
      iconButton("refresh", t("syncNow"), () => void syncNow(ctx, true), { id: "vault-sync", class: `icon-btn sm${st.syncing ? " spin" : ""}`, disabled: st.syncing }),
      iconButton("lock", t("lockNow"), () => ctx.lock(), { class: "icon-btn sm" }),
      addBtn,
    ),
    filterChips(ctx),
    errorBox(),
    listBanner(ctx),
    status,
    listOrSkeleton(listBox),
  );
}

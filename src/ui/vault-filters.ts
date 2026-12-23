import { parseQuery } from "../shared/search.ts";
import { matches } from "./vault-list-rows.ts";
import { h, t } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { TYPE_LABEL } from "./vault-schema.ts";
import { type Ctx, iconButton, rememberFilters, st } from "./vault-shared.ts";

import { emptyView, predicate, reconcile, switchScope, type Trees } from "./vault-scope.ts";
import { locationList, locationLabel, type Selection } from "./vault-locations.ts";

type Choice = { id: string; label: string; glyph: IconName; count?: number };
type Field = "kind" | "folder" | "owner";
type PickFilter = (id: string) => void;

const TYPES = [[1, "key"], [3, "card"], [4, "user"], [2, "note"], [5, "key"], [6, "landmark"], [7, "card"], [8, "globe"]] as const;

function kindLabel(kind: string): string | undefined {
  if (!kind) return undefined;
  if (kind.startsWith("t:")) return t(TYPE_LABEL[Number(kind.slice(2))] ?? "untitled");
  if (kind === "weak") return t("filterWeak");
  if (kind === "reused") return t("filterReused");
  return t(kind);
}

function option({ id, glyph, label, count }: Choice, pick: PickFilter) {
  const selected = id === st.filters.kind;
  return h("button", {
    type: "button", class: "menu-item", title: label, "aria-label": label,
    "aria-pressed": String(selected), onclick: () => pick(id),
  }, icon(selected ? "check" : glyph), h("span", { class: "ellipsis grow" }, label),
  count === undefined ? null : h("span", { class: "filter-count" }, String(count)));
}

export function hasFilters(): boolean {
  const { folder, kind, favorites, owner, collection } = st.filters;
  return !!(folder.length || kind || favorites || owner.length || collection.length);
}

// Count each item once against the other filters. A zero still distinguishes a
// type present elsewhere in the vault from one that should stay hidden.
function filterGrid(pick: PickFilter, index: Trees) {
  const clauses = parseQuery(st.filters.query);
  const base = { ...st.filters, kind: "" };
  const selected = predicate(base, index);
  const counts = new Map<string, number>();
  const add = (id: string, n: number) => counts.set(id, (counts.get(id) ?? 0) + n);
  for (const item of st.list?.items ?? []) {
    const n = Number(selected(item) && matches(item, clauses, base));
    add(`t:${item.type}`, n);
    if (item.weak) add("weak", n);
    if (item.reused) add("reused", n);
  }
  const rows: HTMLButtonElement[] = [];
  const append = (id: string, glyph: IconName, always = false) => {
    if (!always && !counts.has(id) && st.filters.kind !== id) return;
    rows.push(option({ id, glyph, label: kindLabel(id) ?? t("untitled"), count: counts.get(id) ?? 0 }, pick));
  };
  for (const [type, glyph] of TYPES) append(`t:${type}`, glyph, type <= 4);
  append("weak", "error");
  append("reused", "error");
  for (const id of ["archive", "trash"] as const) {
    const items = st.list?.[id];
    if (!items?.length) continue;
    const count = items.reduce((sum, item) => sum + Number(selected(item) && matches(item, clauses, base)), 0);
    rows.push(option({ id, glyph: id, label: t(`${id}Count`, String(count)) }, pick));
  }
  return h("div", { class: "filter-options filter-grid" }, ...rows);
}

function navigateOptions(e: KeyboardEvent, panel: HTMLElement, columns: number) {
  if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>(".filter-options button")];
  const at = buttons.findIndex((b) => b === e.target);
  if (at < 0) return;
  const moves: Record<string, number> = {
    Home: 0, End: buttons.length - 1, ArrowUp: at - columns, ArrowDown: at + columns,
    ArrowLeft: at % columns ? at - 1 : at,
    ArrowRight: (at + 1) % columns ? at + 1 : at,
  };
  const next = moves[e.key];
  if (next === undefined) return;
  e.preventDefault();
  if (next < 0) panel.querySelector("input")?.focus();
  else buttons[next]?.focus();
}

function picker(field: Field, active: string | undefined, content: () => HTMLElement[]) {
  const locations = field !== "kind";
  const label = t({ kind: "filters", folder: "folders", owner: "vaultsLabel" }[field]);
  const glyph = { kind: "filter", folder: "folder", owner: "building" } as const;
  const button = h("button", { type: "button", class: "filter-trigger", "data-field": field, "aria-label": active ?? label, title: active ?? label, "data-active": String(!!active) },
    icon(glyph[field]), h("span", { class: "ellipsis" }, active ?? label), icon("chevronDown"));
  const panel = h("div", { class: locations ? "menu filter-panel folder-panel" : "menu filter-panel", popover: "auto", role: "group", "aria-label": label });
  button.popoverTargetElement = panel;
  panel.addEventListener("keydown", (e) => {
    if (!locations && e.target instanceof HTMLButtonElement) navigateOptions(e, panel, 2);
  });
  panel.addEventListener("focusout", (e) => {
    if (e.relatedTarget instanceof Node && !panel.contains(e.relatedTarget) && e.relatedTarget !== button) panel.hidePopover();
  });
  panel.addEventListener("toggle", (e) => {
    if (e.newState === "closed") panel.replaceChildren();
  });
  panel.addEventListener("beforetoggle", (e) => {
    if (e.newState !== "open") return;
    panel.replaceChildren(...content());
    const initial = panel.querySelector(locations ? "input" : 'button[aria-pressed="true"]');
    (initial ?? panel.querySelector("button"))?.setAttribute("autofocus", "");
  });
  return [button, panel];
}

export function filterBar(ctx: Ctx, redraw: () => void, { count, sort }: { count: HTMLElement; sort: HTMLElement }, index: Trees) {
  const list = st.list;
  const hidden = list && !list.items.length && !list.trash.length && !list.archive.length && !list.folders.length && !hasFilters();
  const bar = h("div", { class: "filter-bar", role: "group", "aria-label": t("filters"), hidden });
  function refresh(field: Field | "favorites" | "clear") {
    if (list) reconcile(st.filters, list, index);
    rememberFilters();
    draw();
    const target = bar.querySelector<HTMLButtonElement>(`[data-field="${field}"]`) ?? bar.querySelector("button");
    target?.focus();
    window.scrollTo(0, 0);
    redraw();
  }
  function commit(field: "owner" | "folder", selection: Selection) {
    if (field === "folder") st.filters.folder = selection.ids;
    else {
      st.filters = switchScope(st.filters, st.views, selection.ids);
      if (selection.collections) st.filters.collection = selection.collections;
    }
    refresh(field);
  }
  function kind(id: string) {
    st.filters.kind = st.filters.kind === id ? "" : id;
    refresh("kind");
  }
  function clear() {
    st.filters = { ...emptyView(), query: st.filters.query };
    refresh("clear");
  }
  function draw() {
    const { favorites, owner } = st.filters;
    const toggle = () => { st.filters.favorites = !favorites; refresh("favorites"); };
    const locations = (field: "folder" | "owner") => picker(field, locationLabel(field, index),
      () => locationList(ctx, field, index, (choice) => commit(field, choice)));
    bar.classList.toggle("scoped", !!owner.length);
    bar.replaceChildren(
      iconButton(favorites ? "star" : "starBorder", t("favorites"), toggle, { class: "icon-btn sm", "aria-pressed": String(favorites) }),
      ...picker("kind", kindLabel(st.filters.kind), () => [filterGrid(kind, index)]),
      ...locations("folder"),
      ...(list?.organizations?.length ? locations("owner") : []),
      count,
    );
    if (hasFilters()) bar.append(iconButton("close", t("clearFilters"), clear, { class: "icon-btn sm" }));
    bar.append(sort);
  }
  draw();
  return bar;
}

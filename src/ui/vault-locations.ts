import { parseQuery } from "../shared/search.ts";
import type { FilterView } from "../shared/filter-memory.ts";
import { h, t, UI_LOCALE } from "./dom.ts";
import { icon } from "./icons.ts";
import { matches } from "./vault-list-rows.ts";
import { type Branch, countBranches, predicate, type Trees } from "./vault-scope.ts";
import { type Ctx, iconButton, open, st } from "./vault-shared.ts";

type Field = "owner" | "folder";
export interface Selection { ids: string[]; collections?: string[] }
type Commit = (choice: Selection) => void;
interface Row {
  id: string;
  type: Field | "collection";
  label: string;
  path: string;
  depth: number;
  org: string;
  count: number;
  children: boolean;
  readOnly?: boolean;
}

const title = (name?: string) => name?.trim() || t("untitled");
const collator = new Intl.Collator(UI_LOCALE, { numeric: true, sensitivity: "base" });

export function locationLabel(field: Field, index: Trees): string | undefined {
  const { owner, folder, collection } = st.filters;
  if (field === "folder") {
    if (!folder.length) return undefined;
    if (folder.length > 1) return t("folders") + " · " + folder.length;
    const id = folder[0] ?? "";
    return id === "none" ? t("noFolder") : title(index.folder.nodes.get(id)?.name);
  }
  return ownerLabel(owner, collection, index);
}

function ownerLabel(owner: string[], collection: string[], index: Trees) {
  if (!owner.length) return undefined;
  if (owner.length > 1) return t("vaultsLabel") + " · " + owner.length;
  if (collection.length > 1) return t("collections") + " · " + collection.length;
  if (collection[0]) return title(index.collection.nodes.get(collection[0])?.name);
  return owner[0] === "personal" ? t("ownerMe") : title(st.list?.organizations?.find((o) => o.id === owner[0])?.name);
}

function candidates(view: FilterView, index: Trees) {
  const clauses = parseQuery(view.query);
  const selected = predicate(view, index);
  const source = view.kind === "trash" || view.kind === "archive" ? st.list?.[view.kind] : st.list?.items;
  return (source ?? []).filter((item) => selected(item) && matches(item, clauses, view));
}

const byName = (a: { name: string }, b: { name: string }) => collator.compare(a.name, b.name);

function branches(roots: Branch[], counts: Map<string, number>, type: "folder" | "collection", offset: number) {
  const rows: Row[] = [];
  const stack = roots.toSorted((a, b) => byName(b, a));
  while (stack.length) {
    const node = stack.pop();
    if (!node) break;
    const { id, name, path, org, depth, readOnly, children } = node;
    rows.push({ id, type, label: title(name), path, org, depth: depth + offset, count: counts.get(id) ?? 0, children: !!children.length, readOnly });
    for (const child of children.toSorted((a, b) => byName(b, a))) stack.push(child);
  }
  return rows;
}

function folderRows(index: Trees) {
  const scope = { ...st.filters, folder: [] };
  const counts = countBranches(candidates(scope, index), "folder", index.folder);
  const rows = branches(index.folder.roots, counts, "folder", 0);
  rows.push({ id: "none", type: "folder", label: t("noFolder"), path: t("noFolder"), org: "", depth: 0, count: counts.get("none") ?? 0, children: false });
  if (!scope.owner.length) return rows;
  const selected = predicate(scope, index);
  const items = [...(st.list?.items ?? []), ...(st.list?.archive ?? []), ...(st.list?.trash ?? [])].filter(selected);
  const present = countBranches(items, "folder", index.folder);
  const chosen = new Set(st.filters.folder);
  return rows.filter((row) => present.has(row.id) || chosen.has(row.id));
}

function ownerRows(index: Trees) {
  const items = candidates({ ...st.filters, owner: [], collection: [] }, index);
  const totals = new Map<string, number>();
  for (const item of items) {
    const id = item.organizationId || "personal";
    totals.set(id, (totals.get(id) ?? 0) + 1);
  }
  const counts = countBranches(items, "collection", index.collection);
  const groups = new Map<string, Branch[]>();
  for (const root of index.collection.roots) {
    const group = groups.get(root.org) ?? [];
    group.push(root);
    groups.set(root.org, group);
  }
  const rows: Row[] = [];
  const owners = [{ id: "personal", name: t("ownerMe") }, ...(st.list?.organizations ?? []).toSorted(byName)];
  for (const { id, name } of owners) {
    const children = groups.get(id) ?? [];
    rows.push({ id, label: title(name), type: "owner", org: id, path: name, depth: 0, count: totals.get(id) ?? 0, children: !!children.length });
    for (const row of branches(children, counts, "collection", 1)) rows.push(row);
  }
  return rows;
}

function selection(field: Field, index: Trees, commit: Commit) {
  const ids = new Set(st.filters[field]);
  const collections = new Set(st.filters.collection);
  const partial = new Set<string>();
  function markParents() {
    partial.clear();
    for (const id of collections) {
      const org = index.collection.nodes.get(id)?.org;
      if (org) partial.add(org);
    }
  }
  markParents();
  function toggle(row: Row) {
    if (row.type === "collection") {
      ids.add(row.org);
      if (collections.has(row.id)) collections.delete(row.id);
      else collections.add(row.id);
    } else if (ids.has(row.id)) {
      ids.delete(row.id);
      for (const id of collections) if (index.collection.nodes.get(id)?.org === row.id) collections.delete(id);
    } else ids.add(row.id);
  }
  function quick(row: Row) {
    if (row.type === "collection") {
      const clear = ids.size === 1 && collections.size === 1 && collections.has(row.id);
      commit({ ids: [row.org], collections: clear ? [] : [row.id] });
    } else {
      const active = ids.size === 1 && ids.has(row.id);
      if (field === "owner" && active && collections.size) commit({ ids: [row.id], collections: [] });
      else commit({ ids: active ? [] : [row.id] });
    }
  }
  return {
    toggle(row: Row) { toggle(row); markParents(); },
    quick,
    partial: (row: Row) => row.type === "owner" && partial.has(row.id),
    checked: (row: Row) => (row.type === "collection" ? collections : ids).has(row.id),
    clear: () => { ids.clear(); collections.clear(); partial.clear(); },
    apply: () => commit({ ids: [...ids], collections: [...collections] }),
  };
}

type Draft = ReturnType<typeof selection>;

function renderRow(row: Row, draft: Draft, expanded: boolean, expand: () => void, update: () => void) {
  const checked = draft.checked(row);
  const glyph = row.type === "owner" ? "building" : "folder";
  const label = row.label;
  const box = h("input", { type: "checkbox", checked, indeterminate: draft.partial(row), "aria-label": label, onchange: () => { draft.toggle(row); update(); } });
  const toggleLabel = t(expanded ? "collapseBranch" : "expandBranch") + " " + label;
  const arrow = row.children && iconButton(expanded ? "chevronDown" : "chevron", toggleLabel, expand, { class: "icon-btn sm", "aria-expanded": String(expanded) });
  const button = h("button", { type: "button", class: "menu-item grow", title: row.path, "aria-label": label,
    // The button's own label hides its children from screen readers, so the read-only note rides on the button.
    "aria-description": row.readOnly ? t("readOnlyItem") : undefined,
    "aria-pressed": String(checked), onclick: () => draft.quick(row) },
    icon(row.id === "personal" ? "user" : glyph), h("span", { class: "ellipsis grow" }, label),
    row.readOnly ? h("span", { title: t("readOnlyItem") }, icon("lock")) : null,
    h("span", { class: "filter-count" }, String(row.count)));
  return h("div", { class: "location-row", style: `padding-inline-start:${Math.min(row.depth, 5) * 12}px` },
    arrow, button, box, icon(box.indeterminate ? "remove" : "check"));
}

function visibleRows(rows: Row[], collapsed: Set<Row>, query: string) {
  const q = query.trim().toLocaleLowerCase(UI_LOCALE);
  if (q) {
    const found = new Set<Row>();
    const parents: Row[] = [];
    for (const row of rows) {
      parents.length = row.depth;
      if ((row.path || row.label).toLocaleLowerCase(UI_LOCALE).includes(q)) {
        parents.forEach((parent) => found.add(parent));
        found.add(row);
      }
      parents.push(row);
    }
    return rows.filter((row) => found.has(row));
  }
  let depth = Infinity;
  return rows.filter((row) => {
    if (row.depth > depth) return false;
    depth = collapsed.has(row) ? row.depth : Infinity;
    return true;
  });
}

// Keep a window of rows around the viewport. Padded space preserves scrollbar size
// and lets End jump straight to the last row without drawing intervening folders.
function rowWindow(list: HTMLElement, render: (row: Row, at: number) => HTMLElement) {
  const body = h("div", { class: "location-body" });
  list.append(body);
  const height = 40;
  let rows: Row[] = [];
  let start = -1;
  function draw(force = false) {
    const from = Math.max(0, Math.floor(list.scrollTop / height / 12) * 12 - 12);
    if (!force && from === start) return;
    const active = body.querySelector(":focus");
    const focusedRow = active?.closest<HTMLElement>(".location-row");
    const at = Number(focusedRow?.dataset.index);
    start = from;
    const end = Math.min(rows.length, start + 48);
    const elements = rows.slice(start, end).map((row, i) => render(row, start + i));
    body.style.paddingBlock = `${start * height}px ${(rows.length - end) * height}px`;
    body.replaceChildren(...elements);
    if (!force && active && focusedRow) {
      const column = [...focusedRow.children].indexOf(active);
      const target = elements[at - start]?.children[column];
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    }
    if (!rows.length) body.append(h("div", { class: "menu-item", role: "status" }, t("noMatches")));
  }
  list.addEventListener("scroll", () => draw());
  function focus(at: number, selector = ".menu-item") {
    if (at < 0 || at >= rows.length) return;
    if (at < start || at >= start + body.children.length) {
      list.scrollTop = at * height;
      draw();
    }
    body.children[at - start]?.querySelector<HTMLElement>(selector)?.focus();
  }
  return {
    focus,
    set(next: Row[], reset: boolean) {
      rows = next;
      list.scrollTop = reset ? 0 : Math.min(list.scrollTop, Math.max(0, rows.length * height - list.clientHeight));
      draw(true);
    },
  };
}

function treeList(rows: Row[], search: HTMLInputElement, draft: Draft) {
  const list = h("div", { class: "filter-options location-list" });
  const collapsed = new Set<Row>();
  let visible = rows;
  const windowed = rowWindow(list, (row, at) => {
    function expand() {
      if (collapsed.has(row)) collapsed.delete(row);
      else collapsed.add(row);
      search.value = "";
      search.dispatchEvent(new Event("input"));
      windowed.focus(visible.indexOf(row), "button");
    }
    const element = renderRow(row, draft, !!search.value || !collapsed.has(row), expand, () => {
      windowed.set(visible, false);
      windowed.focus(at, "input");
    });
    element.dataset.index = String(at);
    return element;
  });
  search.addEventListener("input", () => {
    visible = visibleRows(rows, collapsed, search.value);
    windowed.set(visible, true);
  });
  search.addEventListener("keydown", (e) => {
    if (e.isComposing || (e.key !== "ArrowDown" && e.key !== "Enter")) return;
    e.preventDefault();
    const q = search.value.trim().toLocaleLowerCase(UI_LOCALE);
    const first = visible.findIndex((r) => (r.path || r.label).toLocaleLowerCase(UI_LOCALE).includes(q));
    if (e.key === "Enter" && visible[first]) draft.quick(visible[first]);
    else windowed.focus(first);
  });
  list.addEventListener("keydown", (e) => {
    if (!(e.target instanceof HTMLElement)) return;
    const at = Number(e.target.closest<HTMLElement>(".location-row")?.dataset.index);
    const moves: Record<string, number> = { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: visible.length - 1 };
    const next = moves[e.key];
    if (next === undefined) return;
    e.preventDefault();
    if (next < 0) search.focus();
    else windowed.focus(next, e.target instanceof HTMLInputElement ? "input" : ".menu-item");
  });
  windowed.set(visible, true);
  return list;
}

export function locationList(ctx: Ctx, field: Field, index: Trees, commit: Commit) {
  const label = t(field === "owner" ? "searchOrganizations" : "searchFolders");
  const search = h("input", { type: "search", placeholder: label, "aria-label": label, spellcheck: false, autocomplete: "off" });
  const draft = selection(field, index, commit);
  const list = treeList(field === "owner" ? ownerRows(index) : folderRows(index), search, draft);
  const clear = iconButton("close", t("clearSearch"), () => {
    search.value = "";
    search.dispatchEvent(new Event("input"));
    search.focus();
  }, { class: "icon-btn sm", hidden: true });
  search.addEventListener("input", () => { clear.hidden = !search.value; });
  const manage = field === "folder" && iconButton("edit", t("manageFolders"), () => open(ctx, { kind: "folders" }), { class: "icon-btn sm" });
  const header = h("div", { class: "folder-search" }, h("div", { class: "search" }, icon("search"), search, clear), manage);
  const footer = h("div", { class: "location-actions" },
    h("button", { type: "button", class: "btn text small", onclick: () => { draft.clear(); search.dispatchEvent(new Event("input")); } }, t("clear")),
    h("button", { type: "button", class: "btn filled small", onclick: draft.apply }, t("applyFilters")));
  return [header, list, footer];
}

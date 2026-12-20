import type { VaultItem, VaultList } from "../shared/messages.ts";
import type { FilterView } from "../shared/filter-memory.ts";

export const emptyView = (): FilterView => ({ owner: [], folder: [], collection: [], kind: "", favorites: false, query: "" });
export const scopeKey = (ids: string[]) => JSON.stringify(ids.toSorted());

export interface Branch {
  id: string;
  name: string;
  path: string;
  org: string;
  parent?: Branch;
  children: Branch[];
  depth: number;
  readOnly?: boolean;
}

export interface Tree {
  nodes: Map<string, Branch>;
  roots: Branch[];
}

type Entry = { id: string; name: string; organizationId?: string; readOnly?: boolean; myItems?: true };

// A slash is hierarchical only where a parent exists. Keep orphaned paths readable.
// Collection paths are local to an organization. IDs, never names, drive selection.
export function makeTree(entries: Entry[], myItems: string): Tree {
  const nodes = new Map<string, Branch>();
  const roots: Branch[] = [];
  const paths = new Map<string, Branch>();
  const ordered = entries.toSorted((a, b) => a.name.length - b.name.length);
  for (const entry of ordered) {
    const { id, readOnly, organizationId: org = "" } = entry;
    const path = entry.myItems ? myItems : entry.name;
    const split = path.lastIndexOf("/");
    const parent = !entry.myItems && split > 0 ? paths.get(org + ":" + path.slice(0, split)) : undefined;
    const name = parent ? path.slice(split + 1) : path;
    const node: Branch = { id, org, path, name, readOnly, parent, children: [], depth: parent ? parent.depth + 1 : 0 };
    nodes.set(id, node);
    if (!entry.myItems) paths.set(org + ":" + path, node);
    (parent?.children ?? roots).push(node);
  }
  return { nodes, roots };
}

export function trees(list: VaultList | undefined, myItems: string) {
  return {
    folder: makeTree(list?.folders ?? [], myItems),
    collection: makeTree(list?.collections ?? [], myItems),
  };
}

export type Trees = ReturnType<typeof trees>;

function expanded(ids: string[], tree: Tree) {
  const all = new Set(ids);
  if (!ids.length) return all;
  for (const node of tree.nodes.values()) {
    if (node.parent && all.has(node.parent.id)) all.add(node.id);
  }
  return all;
}

export function predicate(view: FilterView, index: Trees) {
  const owners = new Set(view.owner);
  const folders = expanded(view.folder, index.folder);
  const collections = expanded(view.collection, index.collection);
  const limited = new Set(view.collection.map((id) => index.collection.nodes.get(id)?.org));
  return (item: VaultItem) =>
    (!owners.size || owners.has(item.organizationId || "personal")) &&
    (!folders.size || folders.has(item.folderId || "none")) &&
    (!limited.has(item.organizationId) || !!item.collectionIds?.some((id) => collections.has(id)));
}

// Count a shared item once even if it belongs to two children of the same parent.
export function countBranches(items: VaultItem[], field: "folder" | "collection", tree: Tree) {
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const item of items) {
    seen.clear();
    const ids = field === "folder" ? [item.folderId || "none"] : item.collectionIds ?? [];
    for (const id of ids) {
      let key: string | undefined = id;
      while (key && !seen.has(key)) {
        seen.add(key);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        key = tree.nodes.get(key)?.parent?.id;
      }
    }
  }
  return counts;
}

export function reconcile(view: FilterView, list: VaultList, index: Trees): void {
  const orgs = list.organizations ?? [];
  const valid = new Set(orgs.map((o) => o.id));
  if (orgs.length) valid.add("personal");
  view.owner = view.owner.filter((id) => valid.has(id));
  const owners = new Set(view.owner);
  view.folder = view.folder.filter((id) => id === "none" || index.folder.nodes.has(id));
  view.collection = view.collection.filter((id) => {
    const node = index.collection.nodes.get(id);
    return node && valid.has(node.org) && (!owners.size || owners.has(node.org));
  });
  const { kind } = view;
  if ((kind === "trash" || kind === "archive") && !list[kind].length) view.kind = "";
}

export function switchScope(view: FilterView, saved: Map<string, FilterView>, owner: string[]): FilterView {
  const key = scopeKey(owner);
  if (key === scopeKey(view.owner)) return view;
  saved.set(scopeKey(view.owner), view);
  // Narrowing All items for the first time keeps the filters that produced the counts.
  const initial = view.owner.length ? emptyView() : view;
  const next = saved.get(key) ?? { ...initial, owner, collection: [] };
  saved.delete(key);
  return next;
}

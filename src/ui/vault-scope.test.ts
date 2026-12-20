import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultItem, VaultList } from "../shared/messages.ts";
import { countBranches, emptyView, predicate, reconcile, switchScope, trees } from "./vault-scope.ts";

const list: VaultList = {
  folders: [{ id: "sub", name: "Work/API" }, { id: "f", name: "Work" }, { id: "x", name: "Workshops" }],
  organizations: [{ id: "a", name: "A" }, { id: "b", name: "B" }],
  collections: [
    { id: "root", name: "Dev", organizationId: "a", readOnly: false },
    { id: "one", name: "Dev/One", organizationId: "a", readOnly: true },
    { id: "two", name: "Dev/Two", organizationId: "a", readOnly: false },
    { id: "other", name: "Dev/One", organizationId: "b", readOnly: true },
    { id: "mine", name: "email", organizationId: "a", readOnly: false, myItems: true },
  ],
  items: [], archive: [], trash: [],
};
const index = trees(list, "My Items");
const item: VaultItem = { id: "1", name: "test", type: 2, sub: "", uris: [], favorite: false, readOnly: true, hasTotp: false };
const items = [
  { ...item, organizationId: "a", folderId: "sub", collectionIds: ["one", "two"] },
  { ...item, organizationId: "b", folderId: "x", collectionIds: ["other"] },
  { ...item, organizationId: "a", collectionIds: ["mine"] },
  item,
];

test("folder selection includes descendants, not similarly named folders", () => {
  const view = { ...emptyView(), folder: ["f", "none"] };
  assert.deepEqual(items.map(predicate(view, index)), [true, false, true, true]);
  assert.equal(countBranches(items, "folder", index.folder).get("f"), 1);
});

test("collection paths stay in their organization and a shared child counts once", () => {
  const view = { ...emptyView(), owner: ["a"], collection: ["root"] };
  assert.deepEqual(items.map(predicate(view, index)), [true, false, false, false]);
  assert.equal(countBranches(items, "collection", index.collection).get("root"), 1);
  assert.equal(index.collection.nodes.get("mine")?.name, "My Items");
  assert.equal(index.collection.nodes.get("other")?.parent, undefined);
});

test("an entire second vault and personal items can be combined with selected collections", () => {
  const view = { ...emptyView(), owner: ["a", "b", "personal"], collection: ["one", "two"] };
  assert.deepEqual(items.map(predicate(view, index)), [true, true, false, true]);
  assert.deepEqual(items.map(predicate({ ...view, folder: ["x"] }, index)), [false, true, false, false]);
});

test("changes in membership and deleted folders or collections prune only stale choices", () => {
  const view = { ...emptyView(), owner: ["a", "gone"], collection: ["other", "one", "gone"], folder: ["x", "gone"], kind: "archive" };
  reconcile(view, list, index);
  assert.deepEqual(view, { ...emptyView(), owner: ["a"], collection: ["one"], folder: ["x"] });
});

test("each vault combination has its own search and filters regardless of selection order", () => {
  const saved = new Map<string, ReturnType<typeof emptyView>>();
  const a = { ...emptyView(), owner: ["a", "b"], query: "portal", folder: ["x"] };
  const b = switchScope(a, saved, ["personal"]);
  assert.equal(b.query, "");
  b.query = "another";
  assert.deepEqual(switchScope(b, saved, ["b", "a"]), a);
});

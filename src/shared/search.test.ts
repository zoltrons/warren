import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultItem } from "./messages.ts";
import { byRelevance, duplicateGroups, duplicateIds, folded, matchesQuery, parseQuery, type Searchable } from "./search.ts";

const item = (over: Partial<Searchable> = {}): Searchable => folded({ name: "GitHub", sub: "ada@example.com", uris: ["https://github.com/login"], folder: "Work", type: ["login"], flags: ["favorite"], ...over });
const find = (q: string, i = item()) => matchesQuery(parseQuery(q), i);

test("plain words must all match; quotes keep a phrase together", () => {
  assert.equal(find("github ada"), true);
  assert.equal(find("github nope"), false);
  assert.equal(find('"ada@example"'), true);
  assert.equal(find('"git hub"'), false);
  assert.equal(find(""), true);
});

test("qualifiers look at one field", () => {
  assert.equal(find("title:git"), true);
  assert.equal(find("username:git"), false);
  assert.equal(find("domain:github.com"), true);
  assert.equal(find("domain:login"), false); // the path is not the host
  assert.equal(find("email:example"), true);
  assert.equal(find("folder:work"), true);
  assert.equal(find("type:log"), true);
  assert.equal(find("is:favorite"), true);
  assert.equal(find("is:weak"), false);
});

test("a leading dash excludes", () => {
  assert.equal(find("github -work"), true); // 'work' is not in the name, username or url
  assert.equal(find("github -ada"), false);
  assert.equal(find("-title:hub"), false);
});

test("unknown prefixes stay plain text", () => {
  assert.deepEqual(parseQuery("https://github"), [{ not: false, value: "https://github" }]);
  assert.equal(find("https://github"), true);
});

test("search folds case, accents and the Turkish dotted and dotless i", () => {
  const bank = item({ name: "İstanbul Bank", sub: "zürich@example.com" });
  assert.equal(find("istanbul", bank), true);
  assert.equal(find("ISTANBUL", bank), true);
  assert.equal(find("zurich", bank), true);
  assert.equal(find("ankara", bank), false);
});

test("search results lead with the best name matches, ties in the given order", () => {
  const names = ["My GitHub", "Gitea", "Digital", "Bank", "GitHub"].map((name) => ({ name }));
  assert.deepEqual(byRelevance(names, "git").map((x) => x.name), ["Gitea", "GitHub", "My GitHub", "Digital", "Bank"]);
});

test("duplicates share a site and a username; other types and other users are not", () => {
  const l = (id: string, sub: string, uri: string, type = 1) => ({ id, type, sub, uris: [uri] });
  const ids = duplicateIds([l("a", "Ada", "https://www.github.com/login"), l("b", "ada", "github.com"), l("c", "bob", "github.com"), l("d", "ada", "github.com", 2), l("e", "", "")]);
  assert.deepEqual([...ids].toSorted(), ["a", "b"]);
  // The site is the first website, after an app's id.
  const app = { id: "f", type: 1, sub: "ada", uris: ["androidapp://com.github.android", "https://github.com"] };
  assert.deepEqual([...duplicateIds([l("a", "Ada", "https://github.com"), app])].toSorted(), ["a", "f"]);
});

test("services on two ports of one server are not duplicates", () => {
  const l = (id: string, uri: string) => ({ id, type: 1, sub: "admin", uris: [uri] });
  assert.equal(duplicateIds([l("a", "http://192.168.1.5:8080"), l("b", "http://192.168.1.5:9000")]).size, 0);
});

test("only duplicates of one owner that the user may change and delete are offered to merge", () => {
  const l = (id: string, rest: Partial<VaultItem> = {}): VaultItem => ({ id, type: 1, name: id, sub: "ada", uris: ["https://x.test"], favorite: false, readOnly: false, hasTotp: false, ...rest });
  const org = { organizationId: "o", collectionIds: ["c1"] };
  const groups = duplicateGroups([
    l("a"), l("b"), l("c", { readOnly: true }), l("d", { canDelete: false }), l("e", { hidesPassword: true }),
    l("f", org), l("g", org), l("h", { ...org, collectionIds: ["c2"] }),
  ]);
  assert.deepEqual(groups.map((g) => g.map((i) => i.id)), [["a", "b"], ["f", "g"]]);
  // Merging keeps one username: only its case may differ, and a missing one says nothing about the account.
  const merged = (one: string, two: string) => duplicateGroups([l("a", { sub: one }), l("b", { sub: two })]).length === 1;
  assert.deepEqual([merged("Ada", "ada"), merged("ayşe", "ayse"), merged("", "")], [true, false, false]);
});

test("a pasted address matches the site, not the whole text", () => {
  assert.deepEqual(parseQuery("https://www.GitHub.com/login?return_to=x"), [{ not: false, field: "domain", value: "github.com" }]);
  assert.ok(matchesQuery(parseQuery("https://github.com/settings/keys"), item()));
});

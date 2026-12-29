// Pure parts of the worker's vault (the rest needs the crypto core with a session).
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Psl } from "../autofill/match.ts";
import { b64u } from "../shared/url.ts";
import { putCipher, store } from "./store-state.ts";
import { listVault, loginMatch, passkeyAssert, passkeyCreate, passkeyStale, sendEdit, summary, withAuthType } from "./vault.ts";

test("vault ownership follows an item through moves, archive and trash without changing general summaries", () => {
  const saved = { ...store };
  try {
    Object.assign(store, { ciphers: new Map(), archive: new Map(), trash: new Map() });
    const login = { id: "1", type: 1, name: "Portal", login: { password: "shared" } };
    putCipher(login);
    assert.equal(listVault()?.items[0]?.organizationId, undefined);
    const shared = { ...login, OrganizationId: "org" };
    putCipher(shared);
    putCipher({ ...login, id: "2", name: "Second" });
    assert.equal(listVault()?.items[0]?.organizationId, "org");
    assert.equal(listVault()?.items[0]?.reused, 2);
    assert.equal(summary({ ...login, organizationId: "org" }).organizationId, undefined);
    putCipher({ ...shared, archivedDate: "2026-01-01" });
    assert.equal(listVault()?.archive[0]?.organizationId, "org");
    assert.equal(listVault()?.items[0]?.reused, undefined);
    putCipher({ ...shared, deletedDate: "2026-01-02" });
    assert.equal(listVault()?.trash[0]?.organizationId, "org");
    assert.equal(listVault()?.archive.length, 0);
  } finally {
    Object.assign(store, saved);
  }
});

test("a send edit replaces stored fields in any casing and never sends the stored password hash back", () => {
  const stored = { Id: "s", Key: "wrapped", Name: "old", Text: { Text: "old", Hidden: false }, Password: "server-hash" };
  assert.deepEqual(sendEdit(stored, { id: "s", name: "new", text: { text: "new", hidden: true } }), {
    Key: "wrapped",
    id: "s",
    name: "new",
    text: { text: "new", hidden: true },
  });
  assert.deepEqual(sendEdit({ password: "server-hash", key: "k" }, { password: "typed" }), { key: "k", password: "typed" });
  // Only Hide text changed: the stored text (another app may have just changed it) stays.
  assert.deepEqual(sendEdit(stored, { id: "s", name: "old", text: { hidden: true } }).text, { text: "old", hidden: true });
  assert.deepEqual(sendEdit({ ...stored, Text: { Text: "old", Hidden: true } }, { id: "s", name: "old", text: { text: "new" } }).text, { text: "new", hidden: true });
});

test("a send save carries the authType the server applies: typed password, else the server's own, else open", () => {
  const at = (send: Record<string, unknown>, cur?: Record<string, unknown>) => withAuthType(send, cur).authType;
  assert.equal(at({ name: "n" }), 2);
  assert.equal(at({ name: "n", emails: "one@example.org,two@example.org" }), 0);
  const protectedSend = { authType: 1, password: "hash" };
  const changed = sendEdit(protectedSend, { emails: "a@b.test" });
  assert.deepEqual(withAuthType(changed, protectedSend), { authType: 0, emails: "a@b.test" });
  const restricted = { authType: 0, Emails: "a@b.test" };
  assert.deepEqual(withAuthType(sendEdit(restricted, { password: "new" }), restricted), { authType: 1, password: "new" });
  assert.equal(at({ name: "n", password: "typed" }), 1);
  // A password added on edit to an open send: the stored authType 2 must not win.
  assert.equal(at(sendEdit({ authType: 2, key: "k" }, { password: "typed" }), { authType: 2 }), 1);
  assert.equal(at({ name: "n" }, { Password: "server-hash", authType: 1 }), 1);
  assert.equal(at({ name: "n" }, { authType: 0, emails: "a@b.c" }), 0);
  // Email verification without emails refuses every recipient: an edit must not open it.
  assert.equal(at({ name: "n" }, { authType: 0, emails: null }), 0);
  assert.equal(at({ name: "n" }, { Password: "server-hash" }), 1);
  // Remove password on an edit: open, unless a new one was typed.
  assert.equal(withAuthType({ name: "n" }, { Password: "server-hash", authType: 1 }, true).authType, 2);
  assert.equal(withAuthType({ name: "n", password: "typed" }, { authType: 1 }, true).authType, 1);
  assert.deepEqual(withAuthType({ AuthType: 2, password: "p" }), { password: "p", authType: 1 });
});

test("passkeys: the worker checks the RP ID against the origin before it signs or creates", async () => {
  // Needs dist/psl.json (node tools/fetch-psl.mjs), asked for next to the bundle like in the extension.
  globalThis.fetch = (async () => new Response(readFileSync(new URL("../../dist/psl.json", import.meta.url)))) as typeof fetch;
  await assert.rejects(passkeyAssert({ itemId: "item", credentialId: "cred", rpId: "bank.test", origin: "https://evil.test", challenge: "Y2g", uv: false }), /SecurityError/);
  const user = { id: "dQ", name: "u", displayName: "u" };
  await assert.rejects(passkeyCreate({ origin: "https://evil.test", rpId: "bank.test", rpName: "b", challenge: "Y2g", user, discoverable: true, uv: false }), /SecurityError/);
});

test("passkeys: a site signal names only its own disowned credentials and never another site's", async () => {
  globalThis.fetch = (async () => new Response(readFileSync(new URL("../../dist/psl.json", import.meta.url)))) as typeof fetch;
  // Credential ids as the Bitwarden model stores them (UUID), as the page sees them (base64url of the 16 bytes).
  const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const wire = (n: number) => b64u(Uint8Array.fromHex(uuid(n).replace(/-/g, "")));
  const item = (id: string, n: number, rpId: string, userHandle: string) => [id, { id, type: 1, login: { fido2Credentials: [{ credentialId: uuid(n), rpId, userHandle }] } }] as const;
  store.ciphers = new Map([item("a", 1, "bank.test", "dQ"), item("b", 2, "bank.test", "dQ"), item("c", 3, "other.test", "dQ"), item("d", 4, "bank.test", "eA")]);
  const base = { rpId: "bank.test", origin: "https://bank.test" };
  assert.deepEqual(await passkeyStale({ ...base, unknown: wire(1) }), { stale: ["a"], accepted: [] });
  assert.deepEqual(await passkeyStale({ ...base, unknown: wire(3) }), { stale: [], accepted: [] });
  assert.deepEqual(await passkeyStale({ ...base, userHandle: "dQ", accepted: [wire(2)] }), { stale: ["a"], accepted: ["b"] });
  assert.deepEqual(await passkeyStale({ ...base, userHandle: "dQ", accepted: [wire(1), wire(2)] }), { stale: [], accepted: ["a", "b"] });
  await assert.rejects(passkeyStale({ rpId: "bank.test", origin: "https://evil.test", unknown: wire(1) }), /SecurityError/);
  store.ciphers = undefined;
});

test("delete and restore grants are independent of edit and fall back on older servers", () => {
  const rights = (c: Record<string, unknown>) => {
    const item = summary({ id: "x", type: 2, name: "note", ...c });
    return [item.readOnly, item.canDelete, item.canRestore];
  };
  assert.deepEqual(rights({ edit: false, permissions: { delete: true, restore: true } }), [true, true, true]);
  assert.deepEqual(rights({ edit: true, permissions: { delete: false, restore: true } }), [false, false, true]);
  assert.deepEqual(rights({ edit: false, permissions: { Delete: true, Restore: false } }), [true, true, false]);
  assert.deepEqual(rights({ edit: false }), [true, false, false]);
  assert.deepEqual(rights({}), [false, true, true]);
  assert.deepEqual(rights({ failed: true, permissions: { delete: true } }), [true, false, false]);
});

test("an undecryptable item is read-only, so its empty placeholder is never saved over the real item", () => {
  assert.equal(summary({ id: "x", type: 0, name: "", failed: true }).readOnly, true);
  assert.equal(summary({ id: "y", type: 2, name: "n", edit: true }).readOnly, false);
});

test("a login matched only through an equivalent domain is flagged, and a regex hit does not clear the flag", () => {
  const psl = new Psl(["test"]);
  const login = (...uris: { uri: string; match: number | null }[]) => ({ id: "g", type: 1, name: "g", login: { uris } });
  const page = new URL("https://video.test/");
  const opts = { pageBase: "video.test", equiv: new Set(["mail.test"]) };
  assert.equal(loginMatch(login({ uri: "https://mail.test", match: null }), page, psl, 0, opts)?.equivOnly, true);
  // The server made a second URI a catch-all regex: still only an equivalent-domain match for automatic fills.
  assert.equal(loginMatch(login({ uri: "https://mail.test", match: null }, { uri: ".*", match: 4 }), page, psl, 0, opts)?.equivOnly, true);
  assert.equal(loginMatch(login({ uri: "https://video.test", match: null }), page, psl, 0, opts)?.equivOnly, undefined);
});

test("a login matched only by a regular-expression URI is flagged: its match type is not encrypted", () => {
  const psl = new Psl(["test"]);
  const login = (...uris: { uri: string; match: number | null }[]) => ({ id: "b", type: 1, name: "bank", login: { uris } });
  const evil = new URL("https://evil.test/#https://bank.test");
  // The server flipped the bank's URI to a regex: it now matches any page that contains it.
  assert.equal(loginMatch(login({ uri: "https://bank.test", match: 4 }), evil, psl, 0)?.regexOnly, true);
  // A URI that matches on its own (domain) keeps the item fillable.
  const both = login({ uri: "https://bank.test", match: 4 }, { uri: "bank.test", match: null });
  assert.equal(loginMatch(both, new URL("https://bank.test/login"), psl, 0)?.regexOnly, undefined);
  assert.equal(loginMatch(login({ uri: "bank.test", match: null }), evil, psl, 0), undefined);
  // A null match falls back to the user's default: a regular-expression default is as unanchored.
  assert.equal(loginMatch(login({ uri: "https://bank.test", match: null }), evil, psl, 4)?.regexOnly, true);
});

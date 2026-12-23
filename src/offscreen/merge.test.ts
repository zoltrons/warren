import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeLogins } from "./merge.ts";

type Json = Record<string, unknown>;
const NOW = "2026-12-01T00:00:00.000Z";
const login = (id: string, l: Json, rest: Json = {}): Json => ({ id, type: 1, name: id, revisionDate: `rev-${id}`, login: { username: "ada", ...l }, ...rest });

test("merging duplicates keeps the chosen password and loses nothing the copies hold", () => {
  const a = login("a", { password: "new", uris: [{ uri: "https://x.test", match: 3 }] }, { notes: "one", fields: [{ name: "pin", value: "1", type: 1 }] });
  const b = login(
    "b",
    { password: "old", totp: "SEED", uris: [{ uri: "https://x.test", match: null }, { uri: "https://y.test", match: null }], fido2Credentials: [{ credentialId: "c1", keyValue: "K" }] },
    { notes: "two", folderId: "f", favorite: true, reprompt: 1, fields: [{ name: "pin", value: "1", type: 1 }, { name: "pin", value: "2", type: 1 }], passwordHistory: [{ password: "older", lastUsedDate: "2025-01-01" }] },
  );
  const c = login("c", { password: "new", totp: "OTHER" }, { notes: "two" });
  const m = mergeLogins([a, b, c], NOW) as any;
  assert.equal(m.id, "a");
  assert.equal(m.login.password, "new");
  assert.equal(m.login.totp, "SEED");
  assert.deepEqual(m.login.uris, [{ uri: "https://x.test", match: 3 }, { uri: "https://y.test", match: null }]);
  assert.deepEqual(m.login.fido2Credentials, [{ credentialId: "c1", keyValue: "K" }]);
  assert.deepEqual(m.passwordHistory, [{ password: "old", lastUsedDate: NOW }, { password: "older", lastUsedDate: "2025-01-01" }]);
  assert.deepEqual([m.notes, m.folderId, m.favorite, m.reprompt], ["one\n\ntwo", "f", true, 1]);
  assert.deepEqual(m.fields.map((f: Json) => [f.name, f.value]), [["pin", "1"], ["pin", "2"], ["TOTP", "OTHER"]]);
  // Merged again after the copies could not be trashed: nothing doubles.
  const again = mergeLogins([m, b, c], NOW) as any;
  assert.deepEqual([again.notes, again.fields.length, again.login.uris.length, again.passwordHistory.length], [m.notes, 3, 2, 2]);
});

test("a note that is only part of another copy's text is kept", () => {
  const m = mergeLogins([login("a", {}, { notes: "Recovery code 123456" }), login("b", {}, { notes: "1234" })]);
  assert.equal(m?.notes, "Recovery code 123456\n\n1234");
});

test("the merged login replaces the copy with attachments; the chosen one's name and password still win", () => {
  const m = mergeLogins([login("a", { password: "new" }), login("b", { password: "old" }, { attachments: [{ id: "f1" }] })], NOW) as any;
  assert.deepEqual([m.id, m.revisionDate, m.name, m.login.password, m.attachments.length], ["b", "rev-b", "a", "new", 1]);
});

test("copies with different passkeys, or attachments on two of them, are not merged; one passkey imported twice is", () => {
  const passkey = (id: string, credentialId: string) => login(id, { fido2Credentials: [{ credentialId }] });
  assert.equal(mergeLogins([passkey("a", "1"), passkey("b", "2")]), undefined);
  assert.ok(mergeLogins([passkey("a", "1"), passkey("b", "1")]));
  const file = (id: string) => login(id, {}, { attachments: [{ id: "f" }] });
  assert.equal(mergeLogins([file("a"), file("b")]), undefined);
});

test("every replaced password is kept, however many copies there are; older history only fills up to five", () => {
  const history = (id: string) => ({ passwordHistory: [{ password: `old-${id}`, lastUsedDate: "2025-01-01" }] });
  const passwords = (ids: string[]) => {
    const m = mergeLogins(ids.map((id) => login(id, { password: id }, history(id))), NOW) as any;
    return m.passwordHistory.map((h: Json) => h.password);
  };
  assert.deepEqual(passwords(["a", "b", "c", "d", "e", "f", "g"]), ["b", "c", "d", "e", "f", "g"]);
  assert.deepEqual(passwords(["a", "b"]), ["b", "old-a", "old-b"]);
});

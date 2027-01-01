// Multi-step login account tracking: narrowing follow-up password/OTP steps to the chosen account.
import "../shared/uint8-polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultItem } from "../shared/messages.ts";
import { i18n } from "./i18n-stub.test.ts";

const session: Record<string, unknown> = {};
const local: Record<string, unknown> = {};
const area = (data: Record<string, unknown>) => ({
  get: async (key: string | null) => (key === null ? { ...data } : { [key]: data[key] }),
  set: async (values: Record<string, unknown>) => void Object.assign(data, structuredClone(values)),
  remove: async (keys: string | string[]) => {
    for (const k of [keys].flat()) delete data[k];
  },
});

const realFetch = globalThis.fetch;
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  runtime: { getURL: (p: string) => `chrome-extension://warren/${p}` },
  storage: { session: area(session), local: area(local) },
};
globalThis.fetch = (async (u: string) =>
  String(u).endsWith("psl.json") ? new Response(JSON.stringify(["test", "com"])) : realFetch(u)) as typeof fetch;

const { lockEpoch } = await import("./lock.ts");
const { narrowForStep, rememberLoginStep, rememberTypedIdentifier } = await import("./login-step.ts");
const { clearPendingSaves, clearTabState } = await import("./store.ts");

const item = (id: string, sub: string, name = "Example"): VaultItem => ({
  id, type: 1, name, sub, uris: ["https://example.test"], favorite: false, readOnly: false,
  canDelete: true, canRestore: true, hasTotp: true,
});

const accounts = [
  item("a1", "alice@example.test", "Alice"),
  item("b1", "bob@example.test", "Bob Personal"),
  item("b2", "bob@example.test", "Bob Work"),
];

test("rememberLoginStep narrows to the exact chosen item on the same origin and across same-site subdomains", async () => {
  await clearTabState(1);
  await rememberLoginStep(1, "https://login.example.test/step1", "b2", "bob@example.test", lockEpoch());
  assert.deepEqual((await narrowForStep(1, "https://login.example.test/step2", accounts)).map((i) => i.id), ["b2"]);
  assert.deepEqual((await narrowForStep(1, "https://auth.example.test/password", accounts)).map((i) => i.id), ["b2"]);
  // Different site or protocol downgrade must not narrow.
  assert.deepEqual((await narrowForStep(1, "https://other.test/password", accounts)).map((i) => i.id), ["a1", "b1", "b2"]);
  assert.deepEqual((await narrowForStep(1, "http://login.example.test/password", accounts)).map((i) => i.id), ["a1", "b1", "b2"]);
});

test("rememberTypedIdentifier keeps exact itemId when username matches, and switches when user types another", async () => {
  await clearTabState(2);
  await rememberLoginStep(2, "https://example.test/step1", "b2", "bob@example.test", lockEpoch());
  // Submitting the filled username keeps the exact itemId even when two items share bob@example.test.
  await rememberTypedIdentifier(2, "https://example.test/step1", "BOB@example.test");
  assert.deepEqual((await narrowForStep(2, "https://example.test/step2", accounts)).map((i) => i.id), ["b2"]);
  // User changes the field to alice@example.test before clicking Next: itemId is dropped and alice matches.
  await rememberTypedIdentifier(2, "https://example.test/step1", "alice@example.test");
  assert.deepEqual((await narrowForStep(2, "https://example.test/step2", accounts)).map((i) => i.id), ["a1"]);
  // Typing a username shared by two items narrows to those two (not all three).
  await rememberTypedIdentifier(2, "https://example.test/step1", "bob@example.test");
  assert.deepEqual((await narrowForStep(2, "https://example.test/step2", accounts)).map((i) => i.id), ["b1", "b2"]);
});

test("expired step or unmatched username falls back to all matches instead of an empty list", async () => {
  await clearTabState(3);
  await rememberTypedIdentifier(3, "https://example.test/step1", "unknown@example.test");
  assert.deepEqual((await narrowForStep(3, "https://example.test/step2", accounts)).map((i) => i.id), ["a1", "b1", "b2"]);

  session["step:3"] = { url: "https://example.test/step1", itemId: "b2", username: "bob@example.test", at: Date.now() - 10 * 60_000 };
  assert.deepEqual((await narrowForStep(3, "https://example.test/step2", accounts)).map((i) => i.id), ["a1", "b1", "b2"]);
});

test("step survives lock, is cleared on logout and tab close, and ignores writes from a stale lock epoch", async () => {
  await clearTabState(4);
  await rememberLoginStep(4, "https://example.test/step1", "a1", "alice@example.test", lockEpoch() - 1);
  assert.equal(session["step:4"], undefined, "stale epoch must not write step");

  await rememberLoginStep(4, "https://example.test/step1", "a1", "alice@example.test", lockEpoch());
  await clearPendingSaves(false);
  assert.ok(session["step:4"], "lock keeps step");
  await clearPendingSaves(true);
  assert.equal(session["step:4"], undefined, "logout clears step");

  await rememberLoginStep(4, "https://example.test/step1", "a1", "alice@example.test", lockEpoch());
  await clearTabState(4);
  assert.equal(session["step:4"], undefined, "tab close clears step");
});

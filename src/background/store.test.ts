import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const session: Record<string, unknown> = {};
const local: Record<string, unknown> = {};
const area = (data: Record<string, unknown>) => ({
  // Real storage calls are async, so overlapping read-then-write calls can interleave.
  get: async (key: string | null) => {
    await new Promise((r) => setTimeout(r));
    return key === null ? { ...data } : { [key]: data[key] };
  },
  set: async (values: Record<string, unknown>) => {
    await new Promise((r) => setTimeout(r));
    Object.assign(data, values);
  },
  remove: async (keys: string[]) => {
    for (const k of keys) delete data[k];
  },
});
(globalThis as { chrome?: unknown }).chrome = {
  i18n, storage: { session: area(session), local: area(local) } };

const { clearPendingSaves, getSettings, updateSession } = await import("./store.ts");

test("overlapping session writes keep every change", async () => {
  await updateSession({ unlocked: true });
  await Promise.all([updateSession({ unlocked: false }), updateSession({ accessToken: "t" })]);
  assert.deepEqual(session.session, { unlocked: false, accessToken: "t" });
});

test("a failed write does not block the next one", async () => {
  const set = (globalThis as any).chrome.storage.session.set;
  (globalThis as any).chrome.storage.session.set = async () => {
    throw new Error("quota");
  };
  await assert.rejects(updateSession({ accessToken: "lost" }));
  (globalThis as any).chrome.storage.session.set = set;
  assert.equal((await updateSession({ accessToken: "kept" })).accessToken, "kept");
});

test("clearPendingSaves removes only waiting logins", async () => {
  Object.assign(session, { "save:1": {}, "save:2": {}, "inline:1": {} });
  await clearPendingSaves();
  assert.deepEqual(Object.keys(session).sort(), ["inline:1", "session"]);
});

test("the removed 10 and 20 second clipboard delays become 30 seconds", async () => {
  for (const old of ["tenSeconds", "twentySeconds"]) {
    local.settings = { clearClipboardDelay: old };
    assert.equal((await getSettings()).clearClipboardDelay, "thirtySeconds");
  }
  local.settings = { clearClipboardDelay: "oneMinute" };
  assert.equal((await getSettings()).clearClipboardDelay, "oneMinute");
});

test("overlapping settings writes keep every change, and never store the never-save list", async () => {
  const { updateSettings } = await import("./store.ts");
  local.settings = {};
  await Promise.all([updateSettings(() => ({ favicons: false })), updateSettings(() => ({ autosubmit: true }))]);
  const saved = local.settings as Record<string, unknown>;
  assert.equal(saved.favicons, false);
  assert.equal(saved.autosubmit, true);
  assert.equal("neverSave" in saved, false);
});

test("the refresh token is on disk only sealed with the user key, and not at all with 'log out'", async () => {
  // The crypto worker, scripted: "encrypts" by base64 with a marker; fails while `locked`.
  let locked = false;
  const enc = (s: string) => `2.${Buffer.from(s).toString("base64")}`;
  const dec = (s: string) => (s.startsWith("2.") ? Buffer.from(s.slice(2), "base64").toString() : "");
  (globalThis as any).chrome.offscreen = { hasDocument: async () => true };
  (globalThis as any).chrome.runtime = {
    sendMessage: async ({ req }: { req: { op: string; values: string[] } }) =>
      locked ? { ok: false, error: "locked" } : { ok: true, value: req.values.map(req.op === "encryptText" ? enc : dec) },
  };
  const { relocateRefreshToken } = await import("./account.ts");
  const account = () => local.account as Record<string, unknown>;
  // Clear text from an older build: sealed, never left in clear.
  local.account = { email: "a@b.c", refreshToken: "rt" };
  session.session = { unlocked: true };
  local.settings = { timeoutAction: "lock" };
  await relocateRefreshToken();
  assert.equal(account().refreshToken, undefined);
  assert.equal(dec(account().refreshTokenEnc as string).includes("rt"), true);
  // After a restart: locked, nothing in memory, the sealed copy cannot be opened.
  session.session = { unlocked: false };
  locked = true;
  await assert.rejects(relocateRefreshToken(), /Unlock/);
  // Unlocked again: the sealed copy opens and comes back to memory.
  session.session = { unlocked: true };
  locked = false;
  await relocateRefreshToken();
  assert.equal((session.session as Record<string, unknown>).refreshToken, "rt");
  // "Log out": memory only.
  local.settings = { timeoutAction: "logout" };
  await relocateRefreshToken();
  assert.equal(account().refreshToken, undefined);
  assert.equal(account().refreshTokenEnc, undefined);
  assert.equal((session.session as Record<string, unknown>).refreshToken, "rt");
  // Back to "lock" while locked: cannot seal, so nothing goes to disk in clear.
  local.settings = { timeoutAction: "lock" };
  locked = true;
  await relocateRefreshToken();
  assert.equal(account().refreshToken, undefined);
  assert.equal(account().refreshTokenEnc, undefined);
  locked = false;
  session.session = {};
});

test("a missing refresh token logs out only when it was meant to be in memory", async () => {
  const { auth } = await import("./account.ts");
  (globalThis as any).chrome.alarms = { clear: async () => true };
  (globalThis as any).chrome.scripting = { unregisterContentScripts: async () => undefined };
  (globalThis as any).chrome.offscreen.hasDocument = async () => false;
  (globalThis as any).chrome.tabs = { query: async () => [] };
  local.server = { url: "https://vault.example", version: "1", name: "t" };
  local.account = { email: "a@b.c" };
  session.session = { unlocked: true };
  local.settings = { timeoutAction: "lock" };
  await assert.rejects(auth(), /log in again/);
  assert.ok(local.account, "an account without a stored token (lock action) must stay");
  local.settings = { timeoutAction: "logout" };
  await assert.rejects(auth(), /log in again/);
  assert.equal(local.account, undefined);
});

test("extractEquivalentDomains drops app URIs before capping and skips excluded global groups", async () => {
  const { extractEquivalentDomains } = await import("./store.ts");
  const appNoise = Array.from({ length: 80 }, (_, i) => `androidapp://com.example.app${i}`);
  const out = extractEquivalentDomains({
    equivalentDomains: [["Example.COM.", "Example.NET"]],
    globalEquivalentDomains: [
      { excluded: true, domains: ["ignored1.com", "ignored2.com"] },
      { excluded: false, domains: [...appNoise, "google.com", "youtube.com", "iosapp://com.google.ios"] },
    ],
  });
  assert.deepEqual(out, [["example.com", "example.net"], ["google.com", "youtube.com"]]);
});

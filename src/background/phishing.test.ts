import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";

const local: Record<string, unknown> = { settings: { phishingWarnings: true } };
const session: Record<string, unknown> = {};
const area = (data: Record<string, unknown>) => ({
  get: async (k: string) => (k in data ? { [k]: data[k] } : {}),
  set: async (o: Record<string, unknown>) => void Object.assign(data, o),
  remove: async (k: string | string[]) => void [k].flat().forEach((x) => delete data[x]),
});
const notes: unknown[] = [];
const updates: { tabId: number; url: string }[] = [];
const noop = () => undefined;
let onSettings: ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) | undefined;
(globalThis as { chrome?: unknown }).chrome = {
  storage: { local: area(local), session: area(session), onChanged: { addListener: (f: typeof onSettings) => void (onSettings = f) } },
  tabs: { onUpdated: { addListener: noop }, update: async (tabId: number, p: { url: string }) => void updates.push({ tabId, url: p.url }) },
  i18n: { getMessage: (k: string) => k },
  notifications: { create: async (n: unknown) => void notes.push(n) },
  alarms: { onAlarm: { addListener: noop }, get: async () => ({}), create: noop },
  runtime: {
    getURL: (p: string) => `chrome-extension://warren/${p}`,
    // The crypto worker: the vault holds microsoft.com, and the lookalike check answers like the real one.
    sendMessage: async ({ req }: { req: { op: string; url?: string } }) => {
      if (req.op === "checkLookalike" && req.url?.includes("rnicrosoft")) return { ok: true, value: { kind: "lookalike", similarTo: "microsoft.com" } };
      if (req.op === "checkLookalike" && req.url?.includes("microsofd")) return { ok: true, value: { kind: "lookalike", similarTo: "microsoft.com", near: true } };
      return { ok: true, value: null };
    },
  },
  offscreen: { hasDocument: async () => true },
};
const hosts = Array.from({ length: 1_200 }, (_, i) => `phish${i}.example`).join("\n");
let served = `${hosts}\nlogin-bank.test\n`;
let fetches = 0;
globalThis.fetch = (async () => (fetches++, new Response(served))) as typeof fetch;
const { checkNavigation, dropPhishList, refreshPhishList } = await import("./phishing.ts");

test("phishing: a listed site's tab goes to the warning, once a day at most, and an allowed host passes", async () => {
  await refreshPhishList();
  await refreshPhishList();
  assert.equal(fetches, 1, "once a day");
  assert.equal(await checkNavigation(7, "https://login-bank.test/signin?x=1"), true);
  assert.deepEqual(updates.at(-1), { tabId: 7, url: `chrome-extension://warren/phishing.html#${encodeURIComponent("https://login-bank.test/signin?x=1")}` });
  assert.equal(await checkNavigation(7, "https://bank.test/"), false);
  assert.equal(await checkNavigation(7, "chrome://settings"), false);
  session.phishAllowed = ["login-bank.test"];
  assert.equal(await checkNavigation(7, "https://login-bank.test/"), false);
});

test("phishing: a truncated download keeps the stored list, and the setting off stops checks and drops the list", async () => {
  const before = local.phishList;
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 86_400_000; // two days later
  served = "just.one.host\n";
  try {
    await assert.rejects(refreshPhishList(), /too few hosts/);
  } finally {
    Date.now = realNow;
  }
  assert.equal((local.phishList as { data: string }).data, (before as { data: string }).data);
  delete session.phishAllowed;
  local.settings = { phishingWarnings: false };
  assert.equal(await checkNavigation(7, "https://login-bank.test/"), false);
  await dropPhishList();
  assert.equal(local.phishList, undefined);
});

test("lookalike: while unlocked, a site imitating a vault site brings up a notification, and its tab never moves", async () => {
  local.settings = {};
  session.session = { unlocked: true };
  const moved = updates.length;
  const visit = async (url: string) => {
    notes.length = 0;
    assert.equal(await checkNavigation(3, url), false);
    return notes.length;
  };
  local.settings = { lookalikeWarnings: false };
  assert.equal(await visit("https://rnicrosoft.com/login"), 0);
  local.settings = {};
  session.session = { unlocked: false };
  assert.equal(await visit("https://rnicrosoft.com/login"), 0);
  session.session = { unlocked: true };
  assert.equal(await visit("https://rnicrosoft.com/login"), 1);
  assert.equal(await visit("https://rnicrosoft.com/next"), 0, "once per host");
  assert.equal(await visit("https://microsoft.com/"), 0);
  assert.equal(await visit("https://microsofd.com/"), 0, "one letter off may be a real brand: the popup's hint only");
  assert.equal(updates.length, moved);
});

test("phishing: turning the setting off drops the list, also when the saved settings predate it (on by default)", async () => {
  local.phishList = { at: 1, data: "" };
  onSettings?.({ settings: { oldValue: { theme: "dark" }, newValue: { theme: "dark", phishingWarnings: false } } }, "local");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(local.phishList, undefined);
});

// Guided password change: which page may get the login's current password (pendingFor).
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const session: Record<string, unknown> = {};
const noop = async () => undefined;
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  alarms: { create: noop, clear: noop },
  storage: {
    session: {
      get: async (key: string) => ({ [key]: session[key] }),
      set: async (values: Record<string, unknown>) => void Object.assign(session, structuredClone(values)),
      remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete session[k]; },
    },
  },
};

const { pendingFor } = await import("./change-password.ts");

const start = (tabId: number, at = Date.now()) => {
  session[`change:${tabId}`] = { itemId: "item-1", host: "example.com", https: true, at };
};

test("the login's own https host gets the change", async () => {
  start(1);
  assert.deepEqual((await pendingFor(1, new URL("https://example.com/settings/password")))?.itemId, "item-1");
});

test("an http page never gets an https login's password", async () => {
  start(2);
  assert.equal(await pendingFor(2, new URL("http://example.com/settings/password")), undefined);
});

test("after landing on one host, a sibling subdomain gets nothing", async () => {
  start(3);
  assert.ok(await pendingFor(3, new URL("https://accounts.example.com/change")), "the first page of the site pins the host");
  assert.equal(await pendingFor(3, new URL("https://blog.example.com/post")), undefined);
  assert.ok(await pendingFor(3, new URL("https://example.com/password")), "the login's own host still counts");
});

test("a redirect that first leaves the site, or lands in clear text, leaves only the login's own host", async () => {
  for (const [tab, first] of [[4, "https://evil.test/example.com"], [6, "http://accounts.example.com/change"]] as const) {
    start(tab);
    assert.equal(await pendingFor(tab, new URL(first)), undefined);
    assert.equal(await pendingFor(tab, new URL("https://blog.example.com/post")), undefined, "a subdomain reached from there");
    assert.ok(await pendingFor(tab, new URL("https://example.com/password")));
  }
});

test("an expired change is forgotten", async () => {
  start(5, Date.now() - 11 * 60_000);
  assert.equal(await pendingFor(5, new URL("https://example.com/settings/password")), undefined);
  assert.equal(session["change:5"], undefined);
});

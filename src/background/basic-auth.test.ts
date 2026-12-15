// HTTP Basic Auth resolver: HTTPS/loopback main-frame/same-origin only, no proxy/cross-origin leaks, no 401 retry loops.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultItem } from "../shared/messages.ts";
import { i18n } from "./i18n-stub.test.ts";

let unlocked = true;
let settings: Record<string, unknown> = { basicAuth: true, defaultUriMatch: 0 };
let matched: VaultItem[] = [];
const secrets: Record<string, { username: string; password: string }> = {};
const sessionData: Record<string, unknown> = {};
const noop = async () => undefined;

(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  storage: {
    session: {
      get: async (k: string | null) => (k === null ? { ...sessionData } : { [k]: k === "session" ? { unlocked } : sessionData[k] }),
      set: async (v: Record<string, unknown>) => void Object.assign(sessionData, structuredClone(v)),
      remove: async (k: string | string[]) => { for (const key of [k].flat()) delete sessionData[key]; },
    },
    local: { get: async (k: string) => (k === "settings" ? { settings } : {}), set: noop, remove: noop },
  },
  alarms: { create: noop, clear: noop },
  permissions: { contains: async () => true, remove: async () => true },
  offscreen: { hasDocument: async () => unlocked },
  runtime: {
    sendMessage: async (msg: { req?: { op: string; id?: string } }) => {
      const op = msg.req?.op;
      if (op === "vaultLoaded") return { ok: true, value: true };
      if (op === "matchUri") return { ok: true, value: matched };
      if (op === "fillData") return { ok: true, value: secrets[msg.req?.id ?? ""] ?? { username: "", password: "" } };
      return { ok: true, value: null };
    },
  },
};

const { pickBasicAuthLogin, resetBasicAuthAttempts, resolveBasicAuth } = await import("./basic-auth.ts");

const item = (over: Partial<VaultItem> & { id: string }): VaultItem => ({
  type: 1, name: "Router", sub: "admin", uris: ["https://nas.local"], favorite: false, readOnly: false, hasTotp: false, ...over,
});

test("single HTTPS main_frame match answers once and stops concurrent or repeated 401 loops", async () => {
  resetBasicAuthAttempts();
  unlocked = true;
  settings = { basicAuth: true, defaultUriMatch: 0 };
  matched = [item({ id: "1" })];
  secrets["1"] = { username: "admin", password: "s3cret" };

  // Two parallel challenges on the same realm: only the first answers.
  const [first, parallel] = await Promise.all([
    resolveBasicAuth({ requestId: "r1", url: "https://nas.local/admin", type: "main_frame", realm: "Admin" }),
    resolveBasicAuth({ requestId: "r2", url: "https://nas.local/admin", type: "main_frame", realm: "Admin" }),
  ]);
  assert.deepEqual(first, { authCredentials: { username: "admin", password: "s3cret" } });
  assert.deepEqual(parallel, {});
  assert.deepEqual(await resolveBasicAuth({ requestId: "r3", url: "https://nas.local/admin", type: "main_frame", realm: "Admin" }), {});
});

test("cross-origin subresources/iframes, proxies, remote HTTP, reprompt, regex-only, and ambiguous matches are refused", async () => {
  resetBasicAuthAttempts();
  matched = [item({ id: "1" })];
  secrets["1"] = { username: "admin", password: "pw" };

  // Untrusted site embedding a local or intranet frame/image must never get credentials.
  assert.deepEqual(await resolveBasicAuth({ requestId: "x1", url: "http://127.0.0.1:8080/admin", type: "sub_frame", initiator: "https://evil.test" }), {});
  assert.deepEqual(await resolveBasicAuth({ requestId: "x2", url: "https://nas.local/action", type: "image", initiator: "https://evil.test" }), {});
  // Same-origin subresource is allowed.
  assert.deepEqual(
    await resolveBasicAuth({ requestId: "s1", url: "https://nas.local/api", type: "xmlhttprequest", initiator: "https://nas.local" }),
    { authCredentials: { username: "admin", password: "pw" } },
  );

  resetBasicAuthAttempts();
  assert.deepEqual(await resolveBasicAuth({ requestId: "p1", url: "https://nas.local/", type: "main_frame", isProxy: true }), {});
  assert.deepEqual(await resolveBasicAuth({ requestId: "h1", url: "http://nas.local/", type: "main_frame" }), {});
  assert.deepEqual(await resolveBasicAuth({ requestId: "l1", url: "http://127.0.0.1:8080/", type: "main_frame" }), { authCredentials: { username: "admin", password: "pw" } });

  resetBasicAuthAttempts();
  matched = [item({ id: "r", reprompt: true }), item({ id: "x", regexOnly: true }), item({ id: "e", equivOnly: true })];
  assert.deepEqual(await resolveBasicAuth({ requestId: "g1", url: "https://nas.local/", type: "main_frame" }), {});

  assert.equal(pickBasicAuthLogin([item({ id: "a" }), item({ id: "b" })], {}), undefined);
  assert.equal(pickBasicAuthLogin([item({ id: "a" }), item({ id: "b" })], { b: 500 })?.id, "b");
});

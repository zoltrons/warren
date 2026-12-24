// Related origins (WebAuthn L3): what one site asked about must not show in how fast another gets its answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const noop = async () => undefined;
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  runtime: { getURL: (p: string) => `ext:${p}` },
  storage: { session: { get: async () => ({}), set: noop, remove: noop }, local: { get: async () => ({}), set: noop, remove: noop } },
  alarms: { create: noop, clear: noop },
};
const asked: { url: string; cache?: RequestCache }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (url.endsWith("psl.json")) return new Response(JSON.stringify(["test"]));
  asked.push({ url, cache: init?.cache });
  return new Response(JSON.stringify({ origins: ["https://a.test", "https://b.test"] }), { headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;
const { resolveRpId } = await import("./passkey-rp.ts");

test("each origin asks for an RP ID itself, past the browser's cache, and then keeps its own answer", async () => {
  for (const origin of ["https://a.test", "https://b.test", "https://a.test"]) assert.deepEqual(await resolveRpId("login.test", origin), { ok: true, relatedOrigin: true });
  assert.deepEqual(asked, Array.from({ length: 2 }, () => ({ url: "https://login.test/.well-known/webauthn", cache: "no-store" })));
});

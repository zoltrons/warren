// Organization keys from the server: the first one stays, and the user hears of another one once.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const area = (data: Record<string, unknown>) => ({
  get: async (k: string) => ({ [k]: structuredClone(data[k]) }),
  set: async (v: object) => void Object.assign(data, structuredClone(v)),
});
const local: Record<string, unknown> = { server: { url: "https://vault.test" }, account: { email: "a@b.test" } };
const session: Record<string, unknown> = {};
(globalThis as { chrome?: unknown }).chrome = { i18n, storage: { local: area(local), session: area(session) }, notifications: { create: async () => "" } };
const { changeOwnPin, forgetOrgPins, noteOrgKeys, orgPins, rememberKey } = await import("./account-pins.ts");
const id = await rememberKey("keys|https://vault.test", "a@b.test");
const notices = () => ((session.session as { notices?: { org: string }[] } | undefined)?.notices ?? []).map((n) => n.org);

test("a changed organization key is told once, also after the notice was dismissed, and forgotten at the user's logout", async () => {
  local.accountPins = { [id]: { key: "pk", version: 0 } };
  await noteOrgKeys({ pins: { o1: "2.first" }, changed: [] });
  assert.deepEqual(await orgPins(), { o1: "2.first" });
  await noteOrgKeys({ pins: { o1: "2.first" }, changed: ["o1"] }, [{ id: "O1", name: "Team" }]);
  assert.deepEqual(notices(), ["Team"]);
  session.session = {}; // dismissed; the worker loads the vault again
  await noteOrgKeys({ pins: { o1: "2.first" }, changed: ["o1"] }, [{ id: "O1", name: "Team" }]);
  assert.deepEqual(notices(), []);
  await changeOwnPin((pin) => ({ ...pin, types: { t: 1 } }));
  await forgetOrgPins();
  assert.deepEqual(local.accountPins, { [id]: { key: "pk", version: 0, types: { t: 1 } } });
});

test("two changes at the same time both stay", async () => {
  local.accountPins = { [id]: { key: "pk", version: 0 } };
  await Promise.all([noteOrgKeys({ pins: { o1: "2.a" } }), changeOwnPin((pin) => ({ ...pin, types: { t: 1 } })), noteOrgKeys({ pins: { o2: "2.b" } })]);
  const { orgs, types } = (local.accountPins as Record<string, { orgs: object; types: object }>)[id]!;
  assert.deepEqual([orgs, types], [{ o1: "2.a", o2: "2.b" }, { t: 1 }]);
});

import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const local: Record<string, unknown> = { server: { url: "https://vault.test" }, account: { email: "a@b.test" } };
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  storage: { local: { get: async (k: string) => ({ [k]: local[k] }), set: async (v: object) => void Object.assign(local, structuredClone(v)) } },
};
const { rememberKey } = await import("./account-pins.ts");
const { asSent, dropRetyped, keepTypes } = await import("./item-types.ts");
local.accountPins = { [await rememberKey("keys|https://vault.test", "a@b.test")]: { key: "pk", version: 0 } };

const login = { id: "a", type: 1, key: "2.login" };
const card = { Id: "b", Type: 3, Key: "2.login" };

test("a login the server sends again as a card is not taken", () => {
  assert.deepEqual(keepTypes([card, login]).kept, [login], "also when both come at the first sync");
  assert.deepEqual(keepTypes([{ ...login, type: 3 }], { "2.login": 1 }).kept, []);
  const copies = [login, { ...login, id: "c" }];
  assert.deepEqual(keepTypes(copies).kept, copies, "an imported backup repeats keys, not types");
  const keyless = [{ id: "d", type: 1 }, { id: "e", type: 3 }];
  assert.deepEqual(keepTypes(keyless).kept, keyless);
});

test("nor after syncs that left the login out", async () => {
  await dropRetyped([login]);
  assert.deepEqual(await dropRetyped([]), []);
  assert.deepEqual(await dropRetyped([card]), []);
  assert.deepEqual(asSent({ type: 1, key: "2.new" }, { id: "n", Type: 3, key: "2.new" }), { id: "n", key: "2.new", type: 1 });
});

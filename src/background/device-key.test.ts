import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// The browser's cookie store, as far as the device key uses it.
const jar = new Map<string, chrome.cookies.Cookie>();
let refuse = false;
let failRead = false;
(globalThis as { chrome?: unknown }).chrome = {
  cookies: {
    get: async ({ name }: { name: string }) => {
      if (failRead) throw new Error("cookie store busy");
      return jar.get(name) ?? null;
    },
    set: async (d: { name: string; value: string; expirationDate: number }) => {
      if (refuse) return null;
      const c = { ...d, domain: "warren.invalid" } as unknown as chrome.cookies.Cookie;
      jar.set(d.name, c);
      return c;
    },
  },
};
const { isDeviceSealed, openForDevice, sealForDevice } = await import("./device-key.ts");

test("device key: sealed values open on this device, for their own purpose only, and read as absent once it is gone", async () => {
  // Two first uses at once share one key.
  const [a, b] = await Promise.all([sealForDevice("2.pinkey", "pin"), sealForDevice("tok", "remember")]);
  assert.ok(isDeviceSealed(a) && !a.includes("pinkey"));
  assert.equal(await openForDevice(a, "pin"), "2.pinkey");
  assert.equal(await openForDevice(b, "remember"), "tok");
  assert.equal(await openForDevice(a, "remember"), undefined);
  // A value from before device sealing passes as is.
  assert.equal(await openForDevice("2.legacy", "pin"), "2.legacy");
  // The cookie nearly expired: using it pushes it out again.
  const c = jar.get("device-key");
  assert.ok(c);
  jar.set("device-key", { ...c, expirationDate: Date.now() / 1000 + 10 });
  assert.equal(await openForDevice(a, "pin"), "2.pinkey");
  assert.ok((jar.get("device-key")?.expirationDate ?? 0) > Date.now() / 1000 + 300 * 86_400);
  // Browser data cleared: absent, and a new key does not open the old values.
  jar.clear();
  assert.equal(await openForDevice(a, "pin"), undefined);
  await sealForDevice("x", "pin");
  assert.equal(await openForDevice(a, "pin"), undefined);
  // A failed read is not "no key": the key is never replaced over it, and the value reads as "not now".
  const kept = await sealForDevice("v", "pin");
  failRead = true;
  await assert.rejects(sealForDevice("w", "pin"));
  assert.equal(await openForDevice(kept, "pin"), undefined);
  failRead = false;
  assert.equal(await openForDevice(kept, "pin"), "v");
  // Cookies refused: nothing is sealed under a key the browser would not keep.
  jar.clear();
  refuse = true;
  await assert.rejects(sealForDevice("x", "pin"), /did not keep/);
  refuse = false;
});

test("the device key is the only cookie Warren touches: no other file calls chrome.cookies", () => {
  const src = new URL("../", import.meta.url);
  const users = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .filter((f) => readFileSync(new URL(f, src), "utf8").includes("chrome.cookies"));
  assert.deepEqual(users, ["background/device-key.ts"]);
});

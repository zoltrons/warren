// Org policy enforcement in lock.ts and store.ts: maxTimeoutMinutes caps autoLockMinutes (including -1) and timeoutAction overrides lock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const local: Record<string, unknown> = {};
const session: Record<string, unknown> = {};
let lastAlarm: { name: string; delayInMinutes?: number } | undefined;

const area = (data: Record<string, unknown>) => ({
  get: async (k: string | null) => (k === null ? { ...data } : { [k]: data[k] }),
  set: async (v: Record<string, unknown>) => void Object.assign(data, structuredClone(v)),
  remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete data[k]; },
});

(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  storage: { local: area(local), session: area(session) },
  alarms: {
    create: async (name: string, info: { delayInMinutes?: number }) => { lastAlarm = { name, ...info }; },
    clear: async () => true,
  },
  tabs: { query: async () => [] },
  offscreen: { hasDocument: async () => false },
};

const { touchAutoLock } = await import("./lock.ts");
const { effectiveTimeoutAction } = await import("./store.ts");

test("touchAutoLock clamps autoLockMinutes (including -1 restart) to org maxTimeoutMinutes and effectiveTimeoutAction honors org logout", async () => {
  local.settings = { autoLockMinutes: -1, timeoutAction: "lock" };
  local.orgPolicy = { maxTimeoutMinutes: 10, timeoutAction: "logout" };

  await touchAutoLock();
  assert.equal(lastAlarm?.delayInMinutes, 10);
  assert.equal(await effectiveTimeoutAction(), "logout");

  // Immediate org cap (0 min) clamps to the MV3 minimum alarm delay (0.5 min) rather than ignoring 0.
  local.settings = { autoLockMinutes: 60, timeoutAction: "lock" };
  local.orgPolicy = { maxTimeoutMinutes: 0, timeoutAction: "lock" };
  await touchAutoLock();
  assert.equal(lastAlarm?.delayInMinutes, 0.5);
  assert.equal(await effectiveTimeoutAction(), "lock");
});

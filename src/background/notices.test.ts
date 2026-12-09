// In-app notices: newest first, capped, dismissed one at a time or all at once; and the background checks name only
// what is new since the last one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

let session: Record<string, unknown> = {};
const cleared: string[] = [];
const created: string[] = [];
const noop = async () => undefined;
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  alarms: { create: noop, clear: noop, onAlarm: { addListener: noop } },
  runtime: { getURL: (p: string) => p, onMessage: { addListener: noop } },
  storage: {
    session: { get: async () => ({ ...session }), set: async (v: Record<string, unknown>) => void Object.assign(session, v) },
    local: { get: async () => ({}), set: noop, remove: noop },
    onChanged: { addListener: noop },
  },
  notifications: { create: async (id: string) => void created.push(id), clear: async (id: string) => void cleared.push(id) },
};

const { addNotice, alertCounts, dismissNotice, MAX_NOTICES, NOTICE_PREFIX, withNotice } = await import("./notices.ts");
const { dueChecks, EMERGENCY_EVERY, emergencyNews, LEAK_EVERY, leakNews } = await import("./watch.ts");

test("notices: newest first, capped", () => {
  let list: Parameters<typeof withNotice>[0] = [];
  for (let i = 0; i < MAX_NOTICES + 5; i++) list = withNotice(list, { kind: "exposed", itemIds: [String(i)], id: String(i), at: i });
  assert.equal(list.length, MAX_NOTICES);
  assert.equal(list[0]?.id, String(MAX_NOTICES + 4));
});

test("notices: added to the session with a system notification, dismissed one by one or all at once", async () => {
  session = {};
  await addNotice({ kind: "passkeyUpgraded", itemId: "i1", rpId: "example.com" }, { title: "t", message: "m" });
  await addNotice({ kind: "emergency", who: "a@example.com", waitDays: 7 });
  const s = (await chrome.storage.session.get("session")).session as { notices: { id: string; kind: string }[] };
  assert.deepEqual(s.notices.map((n) => n.kind), ["emergency", "passkeyUpgraded"]);
  assert.deepEqual(created, [NOTICE_PREFIX + s.notices[1]?.id]); // only the one asked for
  assert.deepEqual(alertCounts({ unlocked: true, notices: s.notices as never }), { notices: 2 });
  const left = await dismissNotice(s.notices[1]?.id);
  assert.deepEqual(left.map((n) => n.kind), ["emergency"]);
  assert.ok(cleared.includes(NOTICE_PREFIX + s.notices[1]?.id));
  assert.deepEqual(await dismissNotice(undefined), []);
  assert.equal("notices" in ((await chrome.storage.session.get("session")).session as object), false);
});

test("watch: an emergency request counts once, and again when started anew", () => {
  const g = (id: string, status: 0 | 1 | 2 | 3 | 4, at?: string) => ({ id, status, type: 0 as const, waitTimeDays: 7, ...(at ? { recoveryInitiatedDate: at } : {}) });
  const first = emergencyNews([g("a", 3, "d1"), g("b", 2)], []);
  assert.deepEqual(first.fresh.map((x) => x.id), ["a"]);
  assert.deepEqual(emergencyNews([g("a", 3, "d1")], first.keys).fresh, []);
  assert.deepEqual(emergencyNews([g("a", 3, "d2")], first.keys).fresh.map((x) => x.id), ["a"]);
});

test("watch: the breach check never runs with the setting off (only then do hash prefixes leave the device)", () => {
  const never = { leakAt: 0, exposed: [], emergencyAt: 0, seen: [] };
  const now = 10 * LEAK_EVERY;
  assert.deepEqual(dueChecks(never, now, false), { emergency: true, leaks: false });
  assert.deepEqual(dueChecks(never, now, true), { emergency: true, leaks: true });
  const recent = { ...never, leakAt: now - LEAK_EVERY + 1, emergencyAt: now - EMERGENCY_EVERY + 1 };
  assert.deepEqual(dueChecks(recent, now, true), { emergency: false, leaks: false });
});

test("watch: only newly exposed items are news", () => {
  assert.deepEqual(leakNews(["a", "b"], ["b", "c"]), ["c"]);
  assert.deepEqual(leakNews([], []), []);
});

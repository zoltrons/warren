// Vault writes against a lock, two syncs out of order, and a replacing passkey save the server answered no one.
// Runs the real vault.ts / passkey.ts / account.ts / lock.ts / store.ts against an in-memory chrome, a scripted
// crypto worker and a fetch whose answers the test gives by hand.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const session: Record<string, unknown> = {};
const local: Record<string, unknown> = {};
const area = (data: Record<string, unknown>) => ({
  get: async (key: string | null) => (key === null ? { ...data } : { [key]: data[key] }),
  set: async (values: Record<string, unknown>) => void Object.assign(data, structuredClone(values)),
  remove: async (keys: string | string[]) => {
    for (const k of [keys].flat()) delete data[k];
  },
  setAccessLevel: async () => undefined,
});

let offscreen = true;
/** Worker ops as they arrive; ops the test holds back (until the promise settles) or answers differently. */
const ops: string[] = [];
/** The last request of each op, as the worker got it. */
const lastReq: Record<string, { input?: Record<string, unknown>; ciphers?: unknown[] }> = {};
const hold: Record<string, Promise<unknown>> = {};
const reply: Record<string, unknown> = {};
/** Ops the worker refuses. */
const fail = new Set<string>();
const noop = async () => undefined;
/** The passkey approval window's url: it carries the request id. */
let windowUrl = "";
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  storage: { session: area(session), local: area(local) },
  alarms: { create: noop, clear: noop },
  notifications: { clear: noop },
  tabs: { query: async () => [], sendMessage: noop, get: async () => ({ windowId: 1 }) },
  windows: { get: async () => ({}), create: async ({ url }: { url: string }) => ((windowUrl = url), { id: 9 }), remove: noop, update: noop },
  scripting: { unregisterContentScripts: noop },
  offscreen: {
    Reason: { WORKERS: "WORKERS", CLIPBOARD: "CLIPBOARD" },
    hasDocument: async () => offscreen,
    createDocument: async () => void (offscreen = true),
    closeDocument: async () => void (offscreen = false),
  },
  runtime: {
    id: "warren",
    getURL: (path: string) => `chrome-extension://warren/${path}`,
    // The crypto worker, scripted: one login with a passkey, replaced by a new one.
    sendMessage: async ({ req }: { req: { op: string; ids?: string[]; input?: Record<string, unknown> } }) => {
      ops.push(req.op);
      lastReq[req.op] = req;
      await hold[req.op];
      if (fail.has(req.op)) return { ok: false, error: "refused" };
      if (req.op in reply) return { ok: true, value: reply[req.op] };
      const value = (
        {
          vaultLoaded: true,
          matchUri: [{ id: "item-1", name: "a", sub: "u", hasPasskey: true }],
          cipherSummary: { id: "item-1" },
          passkeyCreate: { cipher: { id: "item-1", passkey: "new" }, response: { id: "cred-new" }, undo: { id: "item-1", passkey: "old" } },
          // The worker holds what the last sync loaded: the new passkey only once the server has it.
          passkeyCandidates: serverHasNew && req.ids?.includes("cred-new") ? [{ itemId: "item-1", credentialId: "cred-new" }] : [],
        } as Record<string, unknown>
      )[req.op];
      return { ok: true, value: value ?? null };
    },
  },
};

/** Every request that went out, and each one's answer, given by the test. */
const sent: { method: string; path: string; body: unknown }[] = [];
const waiting = new Map<string, ((r: Response | Error) => void)[]>();
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const path = new URL(url).pathname;
  // The suffix list the passkey RP ID check reads (background/passkey.ts): not a server request.
  if (path === "/psl.json") return new Response(JSON.stringify(["com"]));
  sent.push({ method: init?.method ?? "GET", path, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body });
  const r = await new Promise<Response | Error>((resolve) => waiting.set(path, [...(waiting.get(path) ?? []), resolve]));
  if (r instanceof Error) throw r;
  return r;
}) as typeof fetch;
function drainWaiting() {
  for (const list of waiting.values()) for (const resolve of list) resolve(new Error("test cleanup"));
  waiting.clear();
}
after(drainWaiting);
async function arrived(path: string) {
  for (let i = 0; i < 200 && !waiting.get(path)?.length; i++) await new Promise((r) => setTimeout(r, 5));
}
async function answer(path: string, body: unknown | Error) {
  await arrived(path);
  const next = waiting.get(path)?.shift();
  assert.ok(next, `no request to ${path}`);
  next(body instanceof Error || body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}
const syncBody = (ciphers: unknown[]) => ({ ciphers, folders: [], profile: {} });

let serverHasNew = false;
local.server = { url: "https://vault.test" };
local.account = { email: "a@b.test", userId: "user-a", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k" };
session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };

const { ensureLoaded, putCipher, sync } = await import("./vault.ts");
const { longNotesError } = await import("./vault-io.ts");
const { breachEmails } = await import("./watch.ts");
const { clearClipboard } = await import("./clipboard.ts");
const { dropLoginRequest, loginPasskeyAdd, loginPasskeyList, loginPasskeyRemove } = await import("./account.ts");
const { clearStaleNotices } = await import("./notices.ts");
const { coreAlive, coreCall } = await import("./core.ts");
const { lockEpoch, lockNow, newOwner } = await import("./lock.ts");
const { addGeneratorHistory, resealLegacy } = await import("./seal.ts");
const { ApiError } = await import("../transport/http.ts");
const { onPasskeyPort, passkeyDecision, passkeyPrompt, rememberFill, resumePasskeys } = await import("./passkey.ts");
const { curveInput, markStaleCandidates, withChosenAlg } = await import("./passkey-rp.ts");
const { setTabState } = await import("./store.ts");

test("a save a lock overtook while the account and token were read is never sent", async () => {
  const saving = putCipher({ name: "2.enc" });
  void lockNow(); // lands while the save still reads the account and the token
  await assert.rejects(saving, /locked meanwhile/);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(!sent.some((r) => r.path.startsWith("/api/ciphers")), "the cipher never went out");
});

test("two syncs answered in reverse order keep the newer one", async () => {
  offscreen = true;
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  const older = sync(true);
  await answer("/api/accounts/revision-date", 1);
  await arrived("/api/sync");
  const newer = sync(true);
  await answer("/api/accounts/revision-date", 2);
  // The older request is still out when the newer one is answered and stored.
  await new Promise((r) => setTimeout(r, 10));
  waiting.get("/api/sync")!.reverse(); // answer the newer request first
  await answer("/api/sync", syncBody([{ id: "newer" }]));
  await newer;
  await answer("/api/sync", syncBody([{ id: "older" }]));
  await older;
  assert.deepEqual((local.vault as { ciphers: unknown[] }).ciphers, [{ id: "newer" }]);
});

test("a replacing passkey save without an answer puts the old passkey back once the server has the new one", async () => {
  local.vault = { revision: 2, ciphers: [], folders: [], sends: [], orgKeys: {}, collections: [], orgs: [] };
  const posted: unknown[] = [];
  const listeners: ((m: unknown) => void)[] = [];
  onPasskeyPort({
    sender: { id: "warren", tab: { id: 1, url: "https://a.test/" }, frameId: 0, origin: "https://a.test" },
    onDisconnect: { addListener: () => undefined },
    onMessage: { addListener: (l: (m: unknown) => void) => listeners.push(l) },
    postMessage: (m: unknown) => posted.push(m),
    disconnect: () => undefined,
  } as unknown as chrome.runtime.Port);
  const user = { id: "dQ", name: "u", displayName: "u" };
  listeners[0]!({ kind: "create", options: { rpName: "a", user, challenge: "Y2hhbGxlbmdl", exclude: [], discoverable: true, algs: [-7], userVerification: "discouraged" } });
  for (let i = 0; i < 200 && !windowUrl; i++) await new Promise((r) => setTimeout(r, 5));
  const id = new URL(windowUrl, "chrome-extension://warren/").searchParams.get("passkey")!;

  sent.length = 0;
  const deciding = passkeyDecision(id, "use", "item-1", undefined, true);
  // The server takes the replacement, but its answer never arrives.
  await answer("/api/ciphers/item-1", new TypeError("network down"));
  serverHasNew = true;
  await answer("/api/accounts/revision-date", 3);
  await answer("/api/sync", syncBody([{ id: "item-1", revisionDate: "rev-3" }]));
  await answer("/api/ciphers/item-1", { id: "item-1", revisionDate: "rev-4" });
  await deciding;

  const puts = sent.filter((r) => r.path === "/api/ciphers/item-1");
  assert.equal(puts.length, 2, "the replacement, then the undo");
  assert.equal((puts[1]!.body as { passkey?: string }).passkey, "old");
  assert.equal((puts[1]!.body as { lastKnownRevisionDate?: string }).lastKnownRevisionDate, "rev-3");
  assert.deepEqual(Object.keys(posted.at(-1) as object), ["error"], "the site gets no credential");
});

test("passkeys: only our content script in a web page's top frame gets a port served", () => {
  for (const sender of [
    { id: "warren", tab: { id: 1 }, frameId: 2, origin: "https://a.test" }, // a subframe
    { id: "warren", tab: { id: 1 }, frameId: 0, origin: "chrome-extension://warren" },
    { id: "other", tab: { id: 1, url: "https://a.test/" }, frameId: 0, origin: "https://a.test" },
    { id: "warren", frameId: 0, origin: "https://a.test" }, // no tab
  ]) {
    let disconnected = false;
    let listening = false;
    onPasskeyPort({
      sender,
      onDisconnect: { addListener: () => (listening = true) },
      onMessage: { addListener: () => (listening = true) },
      postMessage: () => undefined,
      disconnect: () => (disconnected = true),
    } as unknown as chrome.runtime.Port);
    assert.ok(disconnected && !listening, JSON.stringify(sender));
  }
});

test("passkeys: a subframe with missing or forged ancestors (or a top frame claiming ancestors) is disconnected", () => {
  const cases = [
    { sender: { id: "warren", tab: { id: 1, url: "https://top.test/" }, frameId: 2, origin: "https://sub.test" }, ancestors: [] },
    { sender: { id: "warren", tab: { id: 1, url: "https://top.test/" }, frameId: 2, origin: "https://sub.test" }, ancestors: ["https://spoof.test"] },
    { sender: { id: "warren", tab: { id: 1, url: "https://top.test/" }, frameId: 0, origin: "https://top.test" }, ancestors: ["https://top.test"] },
  ];
  for (const { sender, ancestors } of cases) {
    let disconnected = false;
    let onMsg: ((m: unknown) => void) | undefined;
    onPasskeyPort({
      sender,
      onDisconnect: { addListener: () => undefined },
      onMessage: { addListener: (l: (m: unknown) => void) => (onMsg = l) },
      postMessage: () => undefined,
      disconnect: () => (disconnected = true),
    } as unknown as chrome.runtime.Port);
    assert.ok(onMsg, "valid sender attached listener");
    onMsg({ kind: "get", conditional: false, ancestors, options: { challenge: "Y2hhbGxlbmdl", allow: [] } });
    assert.equal(disconnected, true, JSON.stringify({ frameId: sender.frameId, ancestors }));
  }
});

/** Holds worker op `op` until the returned function is called. */
function holdOp(op: string): () => void {
  let release!: () => void;
  hold[op] = new Promise<void>((r) => (release = r)).finally(() => delete hold[op]);
  return release;
}
async function opArrived(op: string) {
  for (let i = 0; i < 200 && !ops.includes(op); i++) await new Promise((r) => setTimeout(r, 5));
}
const cache = (revision: number) => ({ revision, ciphers: [], folders: [], sends: [], orgKeys: {}, collections: [], orgs: [] });

test("collections_v2 revocation drops the cipher from disk and the worker even if the refresh fails", async () => {
  const { setCollections } = await import("./vault.ts");
  const keep = { id: "keep" };
  local.vault = { ...cache(5), ciphers: [keep, { Id: "item-1" }] };
  reply.listVault = { items: [], folders: [], archive: [], trash: [] };
  try {
    const result = setCollections("item-1", ["other"]);
    await answer("/api/ciphers/item-1/collections_v2", { Unavailable: true, Cipher: null });
    await answer("/api/accounts/revision-date", new Error("offline"));
    assert.equal((await result).collectionUnavailable, true);
    assert.deepEqual(local.vault, { ...cache(0), ciphers: [keep] });
    assert.deepEqual(lastReq.loadVault?.ciphers, [keep]);
  } finally {
    delete reply.listVault;
  }
});

test("a stored vault reaches the worker with nothing read in between: the popup asks for the list on the store", async () => {
  const { local: disk } = chrome.storage as unknown as { local: ReturnType<typeof area> };
  const real = { ...disk };
  const order: string[] = [];
  disk.get = (key) => (order.push("read"), real.get(key));
  disk.set = async (values) => (await real.set(values), "vault" in values ? void order.push("stored") : undefined);
  const stopped = { push: (op: string) => (op === "loadVault" ? order.push("sent") : 0) };
  const push = ops.push.bind(ops);
  ops.push = (op: string) => (stopped.push(op), push(op));
  local.vault = cache(5);
  try {
    const syncing = sync(true);
    await answer("/api/accounts/revision-date", 6);
    await answer("/api/sync", syncBody([{ id: "a", type: 1, key: "2.a" }]));
    await syncing;
    assert.equal(order[order.indexOf("stored") + 1], "sent", order.join(" "));
  } finally {
    Object.assign(disk, real);
    ops.push = push;
  }
});

test("a save the server took is no failure when remembering its key fails: a retry would save it twice", async () => {
  const { rememberKey } = await import("./account-pins.ts");
  const { local: disk } = chrome.storage as unknown as { local: ReturnType<typeof area> };
  const real = disk.set;
  local.vault = cache(5);
  local.accountPins = { [await rememberKey("keys|https://vault.test", "a@b.test")]: { key: "pk", version: 0 } };
  let refused = 0;
  disk.set = async (values) => { if ("accountPins" in values) { refused++; throw new Error("disk full"); } return real(values); };
  try {
    const saving = putCipher({ type: 1, name: "n", key: "2.fresh" });
    await answer("/api/ciphers", { id: "new", type: 1, key: "2.fresh" });
    assert.equal((await saving).id, "new");
    assert.equal(refused, 1);
    assert.deepEqual((local.vault as { ciphers: { id: string }[] }).ciphers.map((c) => c.id), ["new"]);
  } finally {
    disk.set = real;
    delete local.accountPins;
  }
});

test("a sync a lock overtook while the server answered writes no cache", async () => {
  local.vault = cache(5);
  session.session = { ...(session.session as object), unlocked: true };
  offscreen = true;
  const syncing = sync(true);
  await answer("/api/accounts/revision-date", 6);
  await arrived("/api/sync");
  await lockNow();
  await answer("/api/sync", syncBody([{ id: "item-9" }]));
  await assert.rejects(syncing, /locked meanwhile/);
  assert.equal((local.vault as { revision: number }).revision, 5);
});

test("an unlocked sync whose vault load fails leaves the cache asking for a full sync again", async () => {
  local.vault = cache(5);
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  offscreen = true;
  fail.add("loadVault");
  const syncing = sync(true);
  await answer("/api/accounts/revision-date", 7);
  await answer("/api/sync", syncBody([{ id: "item-7" }]));
  await assert.rejects(syncing, /refused/);
  fail.delete("loadVault");
  assert.equal((local.vault as { revision: number }).revision, 0, "the next sync(false) must not stop at revision 7");
});

test("a vault load a lock overtook never reaches the new worker", async () => {
  local.vault = cache(5);
  offscreen = true;
  ops.length = 0;
  reply.vaultLoaded = false;
  const release = holdOp("vaultLoaded");
  const loading = ensureLoaded();
  await opArrived("vaultLoaded");
  await lockNow();
  release();
  await assert.rejects(loading, /locked meanwhile/);
  delete reply.vaultLoaded;
  assert.ok(!ops.includes("loadVault"), "the cache went into a worker started after the lock");
});

test("a passkey a lock overtook while the worker made it is never saved", async () => {
  session.session = { ...(session.session as object), unlocked: true };
  offscreen = true;
  windowUrl = "";
  const listeners: ((m: unknown) => void)[] = [];
  onPasskeyPort({
    sender: { id: "warren", tab: { id: 1, url: "https://a.test/" }, frameId: 0, origin: "https://a.test" },
    onDisconnect: { addListener: () => undefined },
    onMessage: { addListener: (l: (m: unknown) => void) => listeners.push(l) },
    postMessage: () => undefined,
    disconnect: () => undefined,
  } as unknown as chrome.runtime.Port);
  const user = { id: "dQ", name: "u", displayName: "u" };
  listeners[0]!({ kind: "create", options: { rpName: "a", user, challenge: "Y2hhbGxlbmdl", exclude: [], discoverable: true, algs: [-7], userVerification: "discouraged" } });
  for (let i = 0; i < 200 && !windowUrl; i++) await new Promise((r) => setTimeout(r, 5));
  const id = new URL(windowUrl, "chrome-extension://warren/").searchParams.get("passkey")!;

  const release = holdOp("passkeyCreate");
  sent.length = 0;
  const deciding = passkeyDecision(id, "use", "item-1", undefined, true);
  await opArrived("passkeyCreate");
  await lockNow();
  release();
  const saves = () => sent.filter((r) => r.path.startsWith("/api/ciphers"));
  // A save that went out waits for an answer that never comes: stop at whichever happens first.
  const sentOne = async () => {
    for (let i = 0; i < 200 && !saves().length; i++) await new Promise((r) => setTimeout(r, 5));
  };
  await Promise.race([deciding, sentOne()]);
  assert.deepEqual(saves(), [], "the passkey went to the server after the lock");
});

test("a passkey call the page aborts before it is registered opens no window and blocks no later call", async () => {
  const port = () => {
    const posted: unknown[] = [];
    const on: { message?: (m: unknown) => void; disconnect?: () => void } = {};
    onPasskeyPort({
      sender: { id: "warren", tab: { id: 2, url: "https://a.test/" }, frameId: 0, origin: "https://a.test" },
      onDisconnect: { addListener: (l: () => void) => (on.disconnect = l) },
      onMessage: { addListener: (l: (m: unknown) => void) => (on.message = l) },
      postMessage: (m: unknown) => posted.push(m),
      disconnect: () => undefined,
    } as unknown as chrome.runtime.Port);
    return { posted, on };
  };
  const user = { id: "dQ", name: "u", displayName: "u" };
  const call = { kind: "create", options: { rpName: "a", user, challenge: "Y2hhbGxlbmdl", exclude: [], discoverable: true, algs: [-7], userVerification: "discouraged" } };
  windowUrl = "";
  const first = port();
  first.on.message!(call);
  // The relay's abort, then its disconnect, while handle() still reads the account.
  first.on.message!({ abort: true });
  first.on.disconnect!();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(windowUrl, "", "no approval window for a settled call");
  assert.deepEqual(first.posted, []);

  const second = port();
  second.on.message!(call);
  for (let i = 0; i < 200 && !windowUrl; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(windowUrl, "the next call in that tab is served");
  second.on.disconnect!();
});

/** A port from the top frame of https://a.test in `tabId`, and what was posted to it. */
function pagePort(tabId: number) {
  const posted: unknown[] = [];
  let message: ((m: unknown) => void) | undefined;
  onPasskeyPort({
    sender: { id: "warren", tab: { id: tabId, url: "https://a.test/" }, frameId: 0, origin: "https://a.test" },
    onDisconnect: { addListener: () => undefined },
    onMessage: { addListener: (l: (m: unknown) => void) => (message = l) },
    postMessage: (m: unknown) => posted.push(m),
    disconnect: () => undefined,
  } as unknown as chrome.runtime.Port);
  return { posted, send: (m: unknown) => message!(m) };
}

const unlock = () => {
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  offscreen = true;
};

test("two conditional creates at once after one fill make one passkey", async () => {
  unlock();
  await rememberFill(3, "https://a.test", "item-1");
  ops.length = 0;
  const call = { kind: "create", conditional: true, options: { rpName: "a", user: { id: "dQ", name: "u", displayName: "u" }, challenge: "Y2hhbGxlbmdl", exclude: [], discoverable: true, algs: [-7], userVerification: "preferred" } };
  const [a, b] = [pagePort(3), pagePort(3)];
  a.send(call);
  b.send(call);
  for (let i = 0; i < 200 && a.posted.length + b.posted.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ops.filter((o) => o === "passkeyCreate").length, 1);
});

test("a sync redraws a passkey menu only when its passkeys changed, not when their order did", async () => {
  unlock();
  const tabs = (globalThis as unknown as { chrome: { tabs: { sendMessage: unknown } } }).chrome.tabs;
  const original = tabs.sendMessage;
  let redraws = 0;
  tabs.sendMessage = async (_tab: number, m: { type: string }) => void (redraws += Number(m.type === "passkeyAvailable"));
  const passkey = (n: string) => ({ itemId: `item-${n}`, credentialId: `cred-${n}`, userName: n, name: "a" });
  reply.passkeyCandidates = [passkey("one"), passkey("two")];
  const port = pagePort(4);
  try {
    port.send({ kind: "get", conditional: true, options: { challenge: "Y2hhbGxlbmdl", allow: [], userVerification: "preferred" } });
    for (let i = 0; i < 200 && !redraws; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(redraws, 1, "the waiting request is announced once");
    reply.passkeyCandidates = [passkey("two"), passkey("one")];
    await resumePasskeys();
    assert.equal(redraws, 1);
    reply.passkeyCandidates = [passkey("two"), passkey("one"), passkey("three")];
    await resumePasskeys();
    assert.equal(redraws, 2);
  } finally {
    port.send({ abort: true }); // ends its wait, whose timer would keep the test process alive
    delete reply.passkeyCandidates;
    tabs.sendMessage = original;
  }
});

test("a page renaming its account in a loop gets only a few saves", async () => {
  unlock();
  ops.length = 0;
  reply.passkeyDetails = [];
  for (let i = 0; i < 6; i++) pagePort(4).send({ kind: "details", options: { user: { id: "dQ", name: `n${i}`, displayName: "n" } } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ops.filter((o) => o === "passkeyDetails").length, 3);
});

test("past the e-mail cap the breach answer says not every address was checked", async () => {
  unlock();
  const emails = Array.from({ length: 41 }, (_, i) => `u${i}@b.test`);
  const done = breachEmails(emails);
  for (let i = 0; i < 40; i++) await answer("/api/hibp/breach", []);
  assert.deepEqual(await done, { results: [], stopped: true });
  const few = breachEmails(emails.slice(0, 2));
  for (let i = 0; i < 2; i++) await answer("/api/hibp/breach", []);
  assert.deepEqual(await few, { results: [] });
});

test("a save the server refuses as out of date syncs the newer copy and says so", async () => {
  drainWaiting(); // settle requests earlier tests left unanswered so http.ts stall timers clear immediately
  await new Promise((r) => setTimeout(r, 0)); // flush their rejection handlers before setting up this test's state
  local.vault = cache(5);
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  offscreen = true;
  const saving = putCipher({ id: "item-1", name: "2.enc", lastKnownRevisionDate: "old" });
  const refusal = { message: "The client copy of this cipher is out of date. Resync the client and try again.", validationErrors: null };
  await answer("/api/ciphers/item-1", new Response(JSON.stringify(refusal), { status: 400, headers: { "content-type": "application/json" } }));
  await answer("/api/accounts/revision-date", 9);
  await answer("/api/sync", syncBody([{ id: "item-1", revisionDate: "new" }]));
  await assert.rejects(saving, (e: { code?: string }) => e.code === "conflict");
  assert.equal((local.vault as { revision: number }).revision, 9, "the newer copy was synced");
});

test("an import refused over long notes names those items; any other refusal stays the server's", () => {
  const long = [{ index: 1, name: "Big note" }, { index: 4, name: "Long too" }];
  const refused = new ApiError(400, { message: "The model state is invalid.", validationErrors: { "Ciphers[1].Notes": ["too long"], "Ciphers[2].Name": ["required"] } }, "The model state is invalid.");
  const e = longNotesError(refused, long);
  assert.ok(e?.message.includes("Big note") && !e.message.includes("Long too"), e?.message);
  // A server with the raised limit refused something else: no long-note error.
  assert.equal(longNotesError(new ApiError(400, { validationErrors: { "Ciphers[2].Name": ["required"] } }, "x"), long), undefined);
  assert.equal(longNotesError(new Error("offline"), long), undefined);
  assert.equal(longNotesError(refused, []), undefined);
});

test("a clipboard clear while locked closes its document, unless an unlock began on it meanwhile", async () => {
  const before = session.session;
  session.session = { unlocked: false }; // locked, no login waiting: the earlier tests leave an unlocked one
  offscreen = false;
  await clearClipboard();
  assert.equal(offscreen, false, "the clear closes the document it opened");
  // The unlock's first call lands while the clear is still out: the clear must leave the document to it.
  let release!: () => void;
  hold.clearClipboard = new Promise<void>((r) => (release = r));
  const clearing = clearClipboard();
  await new Promise((r) => setTimeout(r, 0));
  const unlocking = coreCall({ op: "vaultLoaded" });
  release();
  await Promise.all([clearing, unlocking]);
  delete hold.clearClipboard;
  assert.equal(offscreen, true, "the clear closed the document under an unlock");
  // An unlock that began first, while the document was still being created (hasDocument false): still running.
  offscreen = false;
  let finish!: () => void;
  hold.vaultLoaded = new Promise<void>((r) => (finish = r));
  const early = coreCall({ op: "vaultLoaded" });
  await clearClipboard();
  assert.equal(offscreen, true, "the clear closed the document under an unlock that began before it");
  finish();
  await early;
  delete hold.vaultLoaded;
  // One that already finished holds the keys: the session says unlocked.
  offscreen = false;
  const saved = session.session;
  session.session = { unlocked: true };
  await clearClipboard();
  session.session = saved;
  assert.equal(offscreen, true, "the clear closed the document of an unlocked vault");
  session.session = before;
});

test("a conditional passkey request delayed by ROR validation never aborts a newer request in the same frame", async () => {
  const before = session.session;
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  offscreen = true;
  const open = () => {
    const posted: unknown[] = [];
    const on: { message?: (m: unknown) => void; disconnect?: () => void } = {};
    onPasskeyPort({
      sender: { id: "warren", tab: { id: 77, url: "https://a.test/" }, frameId: 0, origin: "https://a.test" },
      onDisconnect: { addListener: (l: () => void) => (on.disconnect = l) },
      onMessage: { addListener: (l: (m: unknown) => void) => (on.message = l) },
      postMessage: (m: unknown) => posted.push(m),
      disconnect: () => undefined,
    } as unknown as chrome.runtime.Port);
    return { posted, on };
  };
  const a = open();
  a.on.message!({ kind: "get", conditional: true, options: { rpId: "other.com", challenge: "Y2hhbGxlbmdl", allow: [], userVerification: "preferred" } });
  await arrived("/.well-known/webauthn");
  // B registers and disconnects (clearing the map entry), then C registers before slow ROR request A finishes.
  const b = open();
  b.on.message!({ kind: "get", conditional: true, options: { rpId: "a.test", challenge: "Y2hhbGxlbmdl", allow: [], userVerification: "preferred" } });
  await new Promise((r) => setTimeout(r, 20));
  b.on.disconnect?.();
  const c = open();
  c.on.message!({ kind: "get", conditional: true, options: { rpId: "a.test", challenge: "Y2hhbGxlbmdl", allow: [], userVerification: "preferred" } });
  await new Promise((r) => setTimeout(r, 20));
  await answer("/.well-known/webauthn", { origins: ["https://a.test"] });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(a.posted, [{ error: { name: "AbortError", message: "This passkey request was replaced by a newer one" } }]);
  assert.deepEqual(c.posted, [], "third conditional request C must stay alive after B disconnected");
  c.on.disconnect?.();
  session.session = before;
});

test("ensureLoaded reloads the vault after the offscreen document is replaced without a lock", async () => {
  const before = session.session;
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  local.vault = cache(5);
  offscreen = true;
  reply.vaultLoaded = true;
  await ensureLoaded();
  // Offscreen document dies without lockNow() advancing lockEpoch(), then a later unlock creates a fresh document.
  offscreen = false;
  assert.equal(await coreAlive(), false);
  reply.vaultLoaded = false;
  ops.length = 0;
  await coreCall({ op: "unlock", handle: 1, protectedUserKey: "2.k|k|k" }); // recreates offscreen doc
  assert.equal(offscreen, true);
  await ensureLoaded();
  delete reply.vaultLoaded;
  assert.ok(ops.includes("loadVault"), "ensureLoaded must reload the cached vault into the new offscreen document");
  session.session = before;
});

test("a new passkey is ES384 only when the site accepts it and the server turned on p384-passkeys", async () => {
  const create = (algs: (-7 | -35)[]) =>
    ({ kind: "create", options: { rpName: "a", user: { id: "dQ", name: "u", displayName: "u" }, challenge: "Yw", exclude: [], discoverable: true, userVerification: "preferred", algs } }) as const;
  const chosen = async (algs: (-7 | -35)[], config?: unknown) => {
    const r = withChosenAlg(create(algs));
    if (config !== undefined) await answer("/api/config", config);
    return (await r)?.options.algs;
  };
  const sentBefore = sent.length;
  assert.deepEqual(await chosen([-7]), [-7]);
  assert.equal(sent.length, sentBefore, "no ES384 offered: the server is not asked");
  assert.deepEqual(await chosen([-7, -35], { featureStates: { "p384-passkeys": true } }), [-35]);
  assert.deepEqual(await chosen([-35, -7], { featureStates: {} }), [-7]);
  assert.deepEqual(await chosen([-7, -35], new Error("offline")), [-7]);
  assert.equal(await chosen([-35], { featureStates: { "p384-passkeys": false } }), undefined, "ES384 only, flag off: the browser's");
  assert.deepEqual(curveInput(create([-35])), { p384: true });
  assert.deepEqual(curveInput(create([-7])), {});
});

const upgradeCall = (algs: (-7 | -35)[]) => ({
  kind: "create", conditional: true,
  options: { rpName: "a", user: { id: "dQ", name: "u", displayName: "u" }, challenge: "Y2hhbGxlbmdl", exclude: [], discoverable: true, userVerification: "preferred", algs },
});

test("a conditional create Warren would refuse asks the server nothing, however often a page sends it", async () => {
  unlock();
  await setTabState("filled", 6, undefined);
  const before = sent.length;
  const pages = Array.from({ length: 5 }, () => pagePort(6));
  for (const p of pages) p.send(upgradeCall([-35]));
  const answered = () => pages.filter((p) => p.posted.length).length;
  for (let i = 0; i < 200 && answered() < 5; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(answered(), 5, "every call answered");
  assert.deepEqual(sent.slice(before).map((r) => r.path), [], "no /api/config (or any) request");
});

test("an automatic upgrade on a site that accepts ES384 makes a P-384 passkey when the flag is on", async () => {
  unlock();
  await rememberFill(7, "https://a.test", "item-1");
  delete lastReq.passkeyCreate;
  pagePort(7).send(upgradeCall([-7, -35]));
  await answer("/api/config", { featureStates: { "p384-passkeys": true } });
  for (let i = 0; i < 200 && !lastReq.passkeyCreate; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(lastReq.passkeyCreate?.input?.p384, true);
});

test("a passkey made in the approval window is P-384 when the site accepts ES384 and the flag is on", async () => {
  unlock();
  windowUrl = "";
  delete lastReq.passkeyCreate;
  pagePort(8).send({ ...upgradeCall([-35]), conditional: false });
  await answer("/api/config", { featureStates: { "p384-passkeys": true } });
  for (let i = 0; i < 200 && !windowUrl; i++) await new Promise((r) => setTimeout(r, 5));
  const id = new URL(windowUrl, "chrome-extension://warren/").searchParams.get("passkey")!;
  void passkeyDecision(id, "use").catch(() => undefined); // its save is left unanswered: only the worker's input matters
  for (let i = 0; i < 200 && !lastReq.passkeyCreate; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(lastReq.passkeyCreate?.input?.p384, true);
});

test("two generator history adds at once keep both values", async () => {
  offscreen = true;
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  delete local.genHistory;
  reply.encryptText = ["2.enc|enc|enc"];
  try {
    // The new-password shortcut pressed twice: neither call is in the router's queue.
    await Promise.all([addGeneratorHistory("first"), addGeneratorHistory("second")]);
  } finally {
    delete reply.encryptText;
  }
  assert.equal((local.genHistory as unknown[]).length, 2);
});

test("re-padding old history after an unlock keeps a value added meanwhile", async () => {
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  local.genHistory = [{ date: 1, value: "2.old|old|old" }];
  reply.decryptText = ["old plain value"]; // written before padding existed
  reply.encryptText = ["2.enc|enc|enc"];
  // Like chrome.storage: a read answers with the value at the time it was asked, a moment later.
  const storage = (globalThis as unknown as { chrome: { storage: { local: { get: (k: string | null) => Promise<unknown> } } } }).chrome.storage.local;
  const get = storage.get;
  storage.get = async (k) => {
    const v = await get(k);
    await new Promise((r) => setTimeout(r, 10));
    return v;
  };
  try {
    await Promise.all([addGeneratorHistory("new"), resealLegacy()]);
  } finally {
    storage.get = get;
    delete reply.decryptText;
    delete reply.encryptText;
  }
  assert.equal((local.genHistory as unknown[]).length, 2, "the new value survives the re-padding");
});

test("a history add whose account logged out meanwhile writes nothing", async () => {
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  delete local.genHistory;
  reply.encryptText = ["2.enc|enc|enc"];
  let release = () => undefined as void;
  hold.encryptText = new Promise<void>((r) => (release = r));
  try {
    const adding = addGeneratorHistory("value of the old account");
    for (let i = 0; i < 200 && !ops.includes("encryptText"); i++) await new Promise((r) => setTimeout(r, 5));
    newOwner(); // logout: the account goes, and with it its history
    release();
    await assert.rejects(adding, (e: { code?: string }) => e.code === "sessionExpired");
  } finally {
    delete hold.encryptText;
    delete reply.encryptText;
  }
  assert.equal(local.genHistory, undefined);
});

test("re-padding whose account logged out between its read and its write puts nothing back", async () => {
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  local.genHistory = [{ date: 1, value: "2.old|old|old" }];
  reply.decryptText = ["old plain value"];
  reply.encryptText = ["2.enc|enc|enc"];
  // Like chrome.storage: a read answers with the value at the time it was asked, a moment later.
  const storage = (globalThis as unknown as { chrome: { storage: { local: { get: (k: string | null) => Promise<unknown> } } } }).chrome.storage.local;
  const get = storage.get;
  let reads = 0;
  try {
    let release = () => undefined as void;
    hold.encryptText = new Promise<void>((r) => (release = r));
    const seen = ops.length;
    const resealing = resealLegacy();
    for (let i = 0; i < 200 && !ops.slice(seen).includes("encryptText"); i++) await new Promise((r) => setTimeout(r, 5));
    storage.get = async (k) => {
      const v = await get(k);
      if (k === "genHistory") reads++;
      await new Promise((r) => setTimeout(r, 10));
      return v;
    };
    release();
    for (let i = 0; i < 200 && !reads; i++) await new Promise((r) => setTimeout(r, 1));
    newOwner(); // logout, between the re-padding's read and its write
    delete local.genHistory;
    await resealing.catch(() => undefined);
  } finally {
    storage.get = get;
    delete hold.encryptText;
    delete reply.decryptText;
    delete reply.encryptText;
  }
  assert.equal(local.genHistory, undefined);
});

test("login requests dropped at once are all gone", async () => {
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000, loginRequests: ["a", "b"] };
  await Promise.all([dropLoginRequest("a"), dropLoginRequest("b")]);
  assert.deepEqual((session.session as { loginRequests?: string[] }).loginRequests, []);
});

test("immediate UI with password: true offers direct password logins and returns a password credential on pick", async () => {
  unlock();
  windowUrl = "";
  reply.passkeyCandidates = [];
  reply.matchUri = [
    { id: "direct-1", type: 1, name: "Direct Login", sub: "alice", uris: ["https://a.test"], favorite: false, readOnly: false, hasTotp: false },
    { id: "regex-1", type: 1, name: "Regex Login", sub: "bob", uris: ["https://a.test"], favorite: false, readOnly: false, hasTotp: false, regexOnly: true },
    { id: "equiv-1", type: 1, name: "Equiv Login", sub: "carol", uris: ["https://other.test"], favorite: false, readOnly: false, hasTotp: false, equivOnly: true },
    { id: "nopw-1", type: 1, name: "No PW", sub: "dave", uris: ["https://a.test"], favorite: false, readOnly: false, hasTotp: false, noPassword: true },
  ];
  reply.fillData = { username: "alice", password: "s3cret-password" };
  try {
    const port = pagePort(21);
    port.send({ kind: "get", conditional: false, immediate: true, password: true, options: { challenge: "Y2hhbGxlbmdl", allow: [], userVerification: "preferred" } });
    for (let i = 0; i < 200 && !windowUrl; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(windowUrl, "chooser window opens when direct password login matches");
    const id = new URL(windowUrl, "chrome-extension://warren/").searchParams.get("passkey")!;
    const prompt = await passkeyPrompt(id);
    assert.deepEqual(prompt.passwords, [{ itemId: "direct-1", name: "Direct Login", userName: "alice" }]);
    await assert.rejects(passkeyDecision(id, "password", "regex-1"), { code: "invalid" });
    reply.cipherSummary = { id: "direct-1", reprompt: true };
    await assert.rejects(passkeyDecision(id, "password", "direct-1"), { code: "reprompt" });
    delete reply.cipherSummary;
    await passkeyDecision(id, "password", "direct-1");
    assert.deepEqual(port.posted, [{ password: { id: "alice", password: "s3cret-password", name: "Direct Login" } }]);

    // Cross-origin iframe: never offers saved passwords even when immediate + password: true.
    windowUrl = "";
    const framedPosted: unknown[] = [];
    let framedMsg: ((m: unknown) => void) | undefined;
    onPasskeyPort({
      sender: { id: "warren", tab: { id: 23, url: "https://top.test/" }, frameId: 2, origin: "https://a.test" },
      onDisconnect: { addListener: () => undefined },
      onMessage: { addListener: (l: (m: unknown) => void) => (framedMsg = l) },
      postMessage: (m: unknown) => framedPosted.push(m),
      disconnect: () => undefined,
    } as unknown as chrome.runtime.Port);
    framedMsg!({ kind: "get", conditional: false, immediate: true, password: true, ancestors: ["https://top.test"], options: { challenge: "Y2hhbGxlbmdl", allow: [], userVerification: "preferred" } });
    for (let i = 0; i < 200 && !framedPosted.length; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(framedPosted, [{ fallback: true }]);
    assert.equal(windowUrl, "", "cross-origin iframe must not open a password chooser");
  } finally {
    delete reply.cipherSummary;
    delete reply.passkeyCandidates;
    delete reply.matchUri;
    delete reply.fillData;
  }
});

test("clearStaleNotices keeps notices for RP IDs still present on the item", async () => {
  session.session = {
    ...(session.session as object),
    notices: [
      { id: "n1", at: 1, kind: "passkeyStale", itemId: "item-1", rpId: "a.test" },
      { id: "n2", at: 2, kind: "passkeyStale", itemId: "item-1", rpId: "b.test" },
    ],
  };
  await clearStaleNotices(["item-1"], undefined, new Set(["b.test"]));
  const left = (session.session as { notices?: { id: string }[] }).notices ?? [];
  assert.deepEqual(left.map((n) => n.id), ["n2"]);
});

test("login passkey metadata records backup eligibility on add, prunes on list, and returns signal info on remove", async () => {
  unlock();
  delete local.private;
  // Pass-through seal/unseal for private.ts in this mock worker.
  const origSend = (globalThis as unknown as { chrome: { runtime: { sendMessage: unknown } } }).chrome.runtime.sendMessage;
  const rt = (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: { req: { op: string; values?: string[] } }) => Promise<unknown> } } }).chrome.runtime;
  rt.sendMessage = async (m) => {
    if (m.req.op === "encryptText" || m.req.op === "decryptText") return { ok: true, value: m.req.values ?? [] };
    if (m.req.op === "passkeyKeySet") return { ok: true, value: { encryptedUserKey: "u", encryptedPublicKey: "p", encryptedPrivateKey: "k" } };
    if (m.req.op === "prepareKey") return { ok: true, value: 1 };
    if (m.req.op === "authHash") return { ok: true, value: "hash" };
    return (origSend as (arg: unknown) => Promise<unknown>)(m);
  };
  try {
    const adding = loginPasskeyAdd(lockEpoch(), {
      token: "t",
      name: "My Key",
      prf: "cA",
      backupEligible: true,
      deviceResponse: { id: "Y3JlZDE", rawId: "Y3JlZDE", type: "public-key", response: { attestationObject: "YQ", clientDataJSON: "Yg" } },
    });
    await answer("/api/webauthn", { id: "pk-1", name: "My Key", prfStatus: 0 });
    await adding;

    const listing = loginPasskeyList();
    await answer("/api/webauthn", { data: [{ id: "pk-1", name: "My Key", prfStatus: 0 }, { id: "pk-other", name: "Other", prfStatus: 0 }] });
    assert.deepEqual(await listing, [
      { id: "pk-1", name: "My Key", prfStatus: 0, backupEligible: true },
      { id: "pk-other", name: "Other", prfStatus: 0 },
    ]);

    const removingKnown = loginPasskeyRemove(lockEpoch(), "pk-1", "pw");
    await answer("/api/webauthn/pk-1/delete", {});
    assert.deepEqual(await removingKnown, { rpId: "vault.test", credentialId: "Y3JlZDE" });

    const removingUnknown = loginPasskeyRemove(lockEpoch(), "pk-other", "pw");
    await answer("/api/webauthn/pk-other/delete", {});
    assert.equal(await removingUnknown, undefined);
  } finally {
    rt.sendMessage = origSend as typeof rt.sendMessage;
    delete local.private;
  }
});

test("stale passkey signals add a notice, deprioritize without hiding, and clear when re-accepted", async () => {
  unlock();
  session.session = { ...(session.session as object), notices: [] };
  reply.passkeyStale = { stale: ["item-a"], accepted: [] };
  try {
    const p1 = pagePort(22);
    p1.send({ kind: "signal", options: { rpId: "a.test", unknown: "Y3JlZA" } });
    for (let i = 0; i < 200 && !p1.posted.length; i++) await new Promise((r) => setTimeout(r, 5));
    const notices1 = (session.session as { notices?: { kind: string; itemId: string; rpId: string }[] }).notices ?? [];
    assert.equal(notices1.filter((n) => n.kind === "passkeyStale" && n.itemId === "item-a").length, 1);

    const ordered = await markStaleCandidates(
      [
        { itemId: "item-a", name: "Old", userName: "u1", credentialId: "c1" },
        { itemId: "item-b", name: "Active", userName: "u2", credentialId: "c2" },
      ],
      "a.test",
    );
    assert.deepEqual(ordered.map((c) => [c.itemId, Boolean(c.stale)]), [["item-b", false], ["item-a", true]]);

    reply.passkeyStale = { stale: [], accepted: ["item-a"] };
    const p2 = pagePort(22);
    p2.send({ kind: "signal", options: { rpId: "a.test", user: "dQ", accepted: ["Y3JlZA"] } });
    for (let i = 0; i < 200 && !p2.posted.length; i++) await new Promise((r) => setTimeout(r, 5));
    const notices2 = (session.session as { notices?: { kind: string; itemId: string }[] }).notices ?? [];
    assert.equal(notices2.filter((n) => n.kind === "passkeyStale" && n.itemId === "item-a").length, 0, "re-accepted credential clears stale notice");
  } finally {
    delete reply.passkeyStale;
  }
});

// Last: it logs the account out.
test("a sync with the account's KDF changed on another device logs out; the same KDF keeps the session", async () => {
  offscreen = true;
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  const withKdf = (kdf: object) => ({ ...syncBody([]), userDecryption: { masterPasswordUnlock: { kdf } } });
  const same = sync(true);
  await answer("/api/accounts/revision-date", 10);
  await answer("/api/sync", withKdf({ kdfType: 0, iterations: 600_000, memory: null, parallelism: null }));
  await same;
  assert.ok(local.account, "an unchanged KDF keeps the account");

  const changed = sync(true);
  await answer("/api/accounts/revision-date", 11);
  await answer("/api/sync", withKdf({ kdfType: 1, iterations: 3, memory: 64, parallelism: 4 }));
  await assert.rejects(changed, (e: { code?: string }) => e.code === "sessionExpired");
  assert.equal(local.account, undefined, "logged out");
  assert.equal(local.vault, undefined, "the vault cache went with it");
});

test("item and TOTP reads stop at the summary until confirmation", async () => {
  const { readItemSecret } = await import("./vault.ts");
  reply.cipherSummary = { id: "flagged", Reprompt: 1 };
  const start = ops.length;
  try {
    for (const op of ["getCipher", "totp"] as const) {
      await assert.rejects(readItemSecret(op, "flagged"), { code: "reprompt" });
    }
    assert.deepEqual(ops.slice(start), ["cipherSummary", "cipherSummary"]);
  } finally {
    delete reply.cipherSummary;
  }
});

test("a lock suppresses delayed read replies but preserves committed write outcomes", async () => {
  const { replyToRequest, requestMode } = await import("./reply.ts");
  const replies: unknown[] = [];
  const finish = async () => { await lockNow(); return "result"; };
  for (const type of ["getItem", "exportVault", "emergencyItem", "saveSend", "deleteSend", "saveItem"] as const) {
    const mode = requestMode(type);
    if (type !== "getItem" && type !== "saveItem") assert.equal(mode, "queuedRead");
    const run = replyToRequest(finish, mode !== "write", (r) => replies.push(r));
    await run();
  }
  assert.equal(replies.length, 6);
  for (const result of replies.slice(0, -1)) {
    assert.ok(result && typeof result === "object" && "code" in result);
    assert.equal(result.code, "sessionExpired");
    assert.ok(!("data" in result));
  }
  assert.deepEqual(replies.at(-1), { ok: true, data: "result" });
});

test("a sync runs beside the queue: a server that never answers must not hold up a fill or a save", async () => {
  const { requestMode } = await import("./reply.ts");
  assert.equal(requestMode("sync"), "parallel");
  assert.equal(requestMode("fill"), "write");
});

test("a lock cancels queued reads before the handler starts", async () => {
  const { replyToRequest } = await import("./reply.ts");
  let started = false;
  const replies: unknown[] = [];
  const queued = replyToRequest(async () => { started = true; }, true, (r) => replies.push(r));
  await lockNow();
  await queued();
  assert.equal(started, false);
  assert.equal(replies.length, 1);
  assert.partialDeepStrictEqual(replies[0], { ok: false, code: "sessionExpired" });
});

test("offline: a save the server could not be reached for waits, shows at once, and the next sync sends it once", async () => {
  const { saveEncrypted } = await import("./vault.ts");
  offscreen = true;
  session.session = { unlocked: true, accessToken: "token", accessExpiresAt: Date.now() + 3_600_000 };
  local.vault = { revision: 5, ciphers: [{ id: "srv", name: "2.old", revisionDate: "r1" }], folders: [], sends: [], orgKeys: {}, collections: [], orgs: [] };
  delete local.outbox;
  local.server = { url: "https://vault.test" };
  local.account = { email: "a@b.test", userId: "user-a", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k" };
  const saving = saveEncrypted({ id: "srv", name: "2.new", lastKnownRevisionDate: "r1" });
  await answer("/api/ciphers/srv", new TypeError("Failed to fetch"));
  await saving;
  assert.deepEqual((local.outbox as { id: string }[]).map((q) => q.id), ["srv"]);
  assert.match(String(local.outboxOwner), /^[0-9a-f]{64}$/, "whose saves they are, without naming the account");
  assert.partialDeepStrictEqual((local.vault as { ciphers: unknown[] }).ciphers, [{ id: "srv", name: "2.new", revisionDate: "r1" }]);
  assert.partialDeepStrictEqual(lastReq.upsertCipher, { cipher: { id: "srv", name: "2.new" } });

  // The revision did not move, yet the waiting save makes the sync fetch, send it and fetch again.
  const before = sent.length;
  const syncing = sync(false);
  await answer("/api/accounts/revision-date", 5);
  await answer("/api/sync", syncBody([{ id: "srv", name: "2.old", revisionDate: "r1" }]));
  await answer("/api/ciphers/srv", { id: "srv", name: "2.new", revisionDate: "r2" });
  await answer("/api/accounts/revision-date", 6);
  await answer("/api/sync", syncBody([{ id: "srv", name: "2.new", revisionDate: "r2" }]));
  await syncing;
  const puts = sent.slice(before).filter((r) => r.method === "PUT");
  assert.deepEqual(puts.map((r) => r.body), [{ id: "srv", name: "2.new", lastKnownRevisionDate: "r1", encryptedFor: "user-a" }]);
  assert.deepEqual(local.outbox, []);
  assert.deepEqual((local.vault as { ciphers: unknown[] }).ciphers, [{ id: "srv", name: "2.new", revisionDate: "r2" }]);
});

test("offline: an editor still holding a sent item's made-up id saves to the server's id", async () => {
  const { saveEncrypted, save } = await import("./vault.ts");
  local.vault = cache(5);
  delete local.outbox;
  delete local.outboxIds;
  const creating = saveEncrypted({ name: "2.made" });
  await answer("/api/ciphers", new TypeError("Failed to fetch"));
  await creating;
  const madeUp = (local.outbox as { id: string }[])[0]?.id ?? "";
  assert.ok(madeUp, "queued under a made-up id");

  const syncing = sync(false);
  await answer("/api/accounts/revision-date", 5);
  await answer("/api/sync", syncBody([]));
  await answer("/api/ciphers", { id: "srv-new", name: "2.made", revisionDate: "r1" });
  await answer("/api/accounts/revision-date", 6);
  await answer("/api/sync", syncBody([{ id: "srv-new", name: "2.made", revisionDate: "r1" }]));
  await syncing;
  assert.deepEqual(local.outboxIds, { [madeUp]: "srv-new" });

  // The editor opened while offline saves with the id it was given.
  reply.prepareSave = { id: "srv-new", name: "2.edit", lastKnownRevisionDate: "r1" };
  try {
    const saving = save({ id: madeUp, name: "edit" });
    await answer("/api/ciphers/srv-new", { id: "srv-new", name: "2.edit", revisionDate: "r2" });
    await saving;
    assert.equal((lastReq.prepareSave as { item?: { id?: string } }).item?.id, "srv-new");
  } finally {
    delete reply.prepareSave;
  }
});

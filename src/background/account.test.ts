// Races between a lock (or an account change) and work already in flight: the lock and the newer account win.
// Runs the real account.ts / lock.ts / store.ts against an in-memory chrome, a scripted offscreen worker and a
// fetch whose answers the test releases by hand.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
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

let offscreen = false;
/** The worker refuses every PIN while set. */
let wrongPin = false;
/** A lock closes the worker while it checks the PIN: it answers "locked". */
let lockMidPin = false;
/** The keys the worker says it opened (account_identity, api.rs). */
let identity = { key: "pk-a", version: 0 };
let holdPinProtect: (() => void) | undefined;
let pinProtectDeferred = false;
const coreOps: string[] = [];
const coreReqs: Record<string, Record<string, unknown>> = {};
/** The browser's cookie store: the OS-protected device key (device-key.ts). */
const jar = new Map<string, unknown>();
const noop = async () => undefined;
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  storage: { session: area(session), local: area(local) },
  alarms: { create: noop, clear: noop },
  tabs: { query: async () => [], sendMessage: noop, remove: noop },
  scripting: { unregisterContentScripts: noop },
  cookies: {
    get: async ({ name }: { name: string }) => jar.get(name) ?? null,
    set: async (c: { name: string }) => (jar.set(c.name, c), c),
  },
  offscreen: {
    Reason: { WORKERS: "WORKERS", CLIPBOARD: "CLIPBOARD" },
    hasDocument: async () => offscreen,
    createDocument: async () => void (offscreen = true),
    closeDocument: async () => void (offscreen = false),
  },
  runtime: {
    // The crypto worker, scripted: every op succeeds.
    sendMessage: async ({ req }: { req: { op: string } }) => {
      coreOps.push(req.op);
      coreReqs[req.op] = req;
      if (req.op === "unlockPin" && wrongPin) return { ok: false, error: "wrong PIN" };
      if (req.op === "unlockPin" && lockMidPin) return (await lockNow(), { ok: false, error: "locked" });
      if (req.op === "pinProtect" && pinProtectDeferred) {
        await new Promise<void>((r) => { holdPinProtect = r; });
        return { ok: true, value: "2.armed-pin" };
      }
      const mockValue = (): unknown => {
        if (req.op === "accountIdentity") return identity;
        if (req.op === "prepareKey") return { handle: 1, authHash: "hash" };
        if (req.op === "encryptText" || req.op === "decryptText") return (req as { values?: string[] }).values;
        return req.op === "pinProtect" ? "2.armed-pin" : null;
      };
      return { ok: true, value: mockValue() };
    },
  },
};

/** fetch answers per path, released by the test: each request waits for `answer(path, ...)`. */
const waiting = new Map<string, ((r: Response | Error) => void)[]>();
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  const r = await new Promise<Response | Error>((resolve) => waiting.set(path, [...(waiting.get(path) ?? []), resolve]));
  if (r instanceof Error) throw r;
  return r;
}) as typeof fetch;
/** Resolves once a request to `path` is out. */
async function arrived(path: string) {
  for (let i = 0; i < 200 && !waiting.get(path)?.length; i++) await new Promise((r) => setTimeout(r, 5));
}
async function answer(path: string, body: unknown, status = 200) {
  await arrived(path);
  const next = waiting.get(path)?.shift();
  assert.ok(next, `no request to ${path}`);
  next(body instanceof Error ? body : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

const jwt = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub, email: "a@b.test" })).toString("base64url")}.s`;
const tokens = (sub: string, refresh: string) => ({ access_token: jwt(sub), expires_in: 3600, refresh_token: refresh, Key: "2.k|k|k" });
const KDF = { kdf: 0, kdfIterations: 600_000 };

const { auth, checkDeviceLogin, confirmReprompt, finishSso, login, logout, outboxOwnerOf, unlock, unlockWithBiometric, unlockWithPin } = await import("./account.ts");
const { lockNow } = await import("./lock.ts");
const { repromptGranted } = await import("./reprompt.ts");

local.server = { url: "https://vault.test" };

test("a lock while a login waits for the server: the login does not unlock the vault", async () => {
  const running = login("a@b.test", "pw");
  await answer("/identity/accounts/prelogin", KDF);
  await lockNow(); // e.g. the system locked the screen
  await answer("/identity/connect/token", tokens("user-a", "r1"));
  await assert.rejects(running, /locked meanwhile/);
  assert.equal((session.session as { unlocked?: boolean }).unlocked, false);
  assert.equal(offscreen, false, "the worker that took the keys is gone again");
});

test("a login nothing interrupts unlocks", async () => {
  const running = login("a@b.test", "pw");
  await answer("/identity/accounts/prelogin", KDF);
  await answer("/identity/connect/token", tokens("user-a", "r1"));
  await running;
  assert.equal((session.session as { unlocked?: boolean }).unlocked, true);
  const account = local.account as { refreshToken?: string; refreshTokenEnc?: string };
  assert.equal(account.refreshToken, undefined, "no clear-text refresh token on disk");
  assert.ok(account.refreshTokenEnc, "the refresh token is sealed with the user key");
});

test("a lock while the master password is being checked: no re-prompt grant", async () => {
  const running = confirmReprompt("cipher-1", "pw");
  await lockNow();
  // The vault is locked, but the check was already on its way.
  await answer("/api/accounts/verify-password", null);
  await assert.rejects(running, /locked meanwhile/);
  assert.equal(repromptGranted("cipher-1"), false);
});

test("a server that lowers the KDF gets no password hash", async () => {
  await lockNow();
  coreOps.length = 0;
  const running = login("a@b.test", "pw");
  await answer("/identity/accounts/prelogin", { kdf: 0, kdfIterations: 5000 });
  await assert.rejects(running, /too weak/);
  assert.ok(!coreOps.includes("prepareKey"), "no key derived, no hash made");
});

test("an unlock that a lock overtakes during its first read does not unlock", async () => {
  const account = local.account;
  local.biometric = { email: "a@b.test", credentialId: "c", prfSalt: "s", protectedUserKey: "2.k|k|k", createdAt: 0 };
  for (const start of [() => unlock("pw"), () => unlockWithBiometric("prf")]) {
    await lockNow();
    const running = start();
    // The lock comes while the unlock still reads the account: it must own the epoch from before that read.
    await lockNow();
    await assert.rejects(running, /locked meanwhile/);
    assert.equal((session.session as { unlocked?: boolean }).unlocked, false);
    assert.equal(offscreen, false);
  }
  assert.equal(local.account, account);
});

/** The account that logs in after a logout: what a login stores. */
function accountB() {
  local.account = { email: "b@b.test", userId: "user-b", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k" };
  session.session = { unlocked: false, accessToken: "token-b", accessExpiresAt: Date.now() + 3_600_000, refreshToken: "refresh-b" };
}

test("a refresh answer for an account that was replaced meanwhile is dropped", async () => {
  session.session = { ...(session.session as object), accessToken: "old", accessExpiresAt: 0, refreshToken: "refresh-a" };
  const refreshing = auth();
  await arrived("/identity/connect/token");
  // Another account logs in while the refresh is out (every switch begins with a logout).
  await logout();
  accountB();
  await answer("/identity/connect/token", tokens("user-a", "refresh-a2"));
  await assert.rejects(refreshing, /account changed/);
  assert.equal((session.session as { refreshToken?: string }).refreshToken, "refresh-b");
  assert.equal((session.session as { accessToken?: string }).accessToken, "token-b");
});

test("a refused refresh for a replaced account does not log the new one out", async () => {
  session.session = { ...(session.session as object), accessExpiresAt: 0 };
  const refreshing = auth();
  await arrived("/identity/connect/token");
  await logout();
  accountB();
  session.session = { ...(session.session as object), refreshToken: "refresh-c" };
  await answer("/identity/connect/token", { error: "invalid_grant" }, 400);
  await assert.rejects(refreshing);
  assert.ok(local.account, "still logged in");
  assert.equal((session.session as { refreshToken?: string }).refreshToken, "refresh-c");
});

test("a refresh refused by a proxy in front of the server (not JSON) keeps the account", async () => {
  accountB();
  session.session = { ...(session.session as object), accessExpiresAt: 0 };
  const refreshing = auth();
  await answer("/identity/connect/token", "<html>401 Authorization Required</html>", 401);
  await assert.rejects(refreshing);
  assert.ok(local.account, "still logged in");
  // Control: the server's own refusal ends the session.
  const again = auth();
  await answer("/identity/connect/token", { error: "invalid_grant" }, 400);
  await assert.rejects(again, /session expired/);
  assert.equal(local.account, undefined);
});

test("a server and a token are only handed out together, for one account", async () => {
  accountB();
  const reading = auth();
  // Logged out (and maybe pointed at another server) between reading the server and the token.
  void logout();
  await assert.rejects(reading, /account changed/);
});

test("an SSO callback that comes after a logout logs nobody in", async () => {
  await logout();
  session.session = { unlocked: false, sso: { state: "st:clientId=browser", verifier: "v", expiresAt: Date.now() + 60_000 } };
  await logout(); // e.g. the user gave up on SSO and logged out
  await finishSso("https://vault.test/sso-connector.html?code=c&state=st%3AclientId%3Dbrowser", 1);
  assert.equal(local.account, undefined);
  assert.match(String((session.session as { ssoError?: string }).ssoError), /expired/);
});

test("a lock that came while a login read the server ends that login", async () => {
  await logout();
  local.server = { url: "https://vault.test" };
  const running = login("a@b.test", "pw");
  void lockNow(); // lands while the login still reads the server
  await assert.rejects(running, /locked meanwhile/);
  assert.equal(waiting.get("/identity/accounts/prelogin")?.length ?? 0, 0, "nothing was sent");
});

test("an account stored with a too weak KDF sends no hash to confirm the master password", async () => {
  accountB();
  (local.account as { kdf: { iterations: number } }).kdf.iterations = 5000; // stored by a build before the floor
  coreOps.length = 0;
  await assert.rejects(confirmReprompt("cipher-1", "pw"), /too weak/);
  assert.ok(!coreOps.includes("prepareKey"));
});

test("a lock whose bookkeeping fails still shuts the worker down", async () => {
  offscreen = true;
  const set = chrome.storage.session.set;
  chrome.storage.session.set = async () => {
    throw new Error("quota");
  };
  try {
    await assert.rejects(lockNow(), /quota/);
  } finally {
    chrome.storage.session.set = set;
  }
  assert.equal(offscreen, false, "the worker and its keys are gone");
});

test("Duo: only Duo's authorize endpoint is opened, and the challenge carries its URL", async () => {
  const { duoUrl } = await import("./account.ts");
  const { parseTwoFactorChallenge } = await import("../transport/auth.ts");
  const ok = "https://api-1a2b3c.duosecurity.com/oauth/v1/authorize?client_id=x&request=y";
  assert.equal(duoUrl(ok), ok);
  for (const bad of [
    "http://api-1a2b3c.duosecurity.com/oauth/v1/authorize",
    "https://api-1a2b3c.duosecurity.com.evil.test/oauth/v1/authorize",
    "https://user:pw@api-1a2b3c.duosecurity.com/oauth/v1/authorize",
    "https://api-1a2b3c.duosecurity.com:8443/oauth/v1/authorize",
    "https://api-1a2b3c.duosecurity.com/elsewhere",
    "https://evil.test/oauth/v1/authorize",
  ])
    assert.throws(() => duoUrl(bad), /not Duo/);
  const c = parseTwoFactorChallenge({ TwoFactorProviders: [0, 6], TwoFactorProviders2: { "6": { AuthUrl: ok }, "0": null } });
  assert.deepEqual(c?.duo, { provider: 6, url: ok });
  assert.equal(parseTwoFactorChallenge({ TwoFactorProviders: [2], TwoFactorProviders2: { "2": {} } })?.duo, undefined);
});

test("Duo: the result is taken only from our tab, on the server's own connector page", async () => {
  const { duoTabUpdated } = await import("./account.ts");
  local.server = { url: "https://vault.example.test/vw" };
  const sess = () => (session.session ?? {}) as { duo?: unknown; ssoError?: string };
  session.session = { ...sess(), duo: { tabId: 7, provider: 2, remember: false } };
  const ok = "https://vault.example.test/vw/duo-redirect-connector.html?client=browser&code=c&state=s";
  // Another tab, another page, a missing state: ignored, the prompt keeps waiting.
  for (const [tab, url] of [
    [8, ok],
    [7, "https://vault.example.test/vw/elsewhere?code=c&state=s"],
    [7, "https://vault.example.test/vw/duo-redirect-connector.html?client=browser&code=c"],
  ] as const) {
    await duoTabUpdated(tab, url);
    assert.ok(sess().duo, `${tab} ${url}`);
  }
  // The connector on another address (DOMAIN differs): not used, but the popup is told why.
  await duoTabUpdated(7, "https://evil.test/vw/duo-redirect-connector.html?client=browser&code=c&state=s");
  assert.equal(sess().duo, undefined);
  assert.match(String(sess().ssoError), /DOMAIN/);
  session.session = { ...sess(), ssoError: undefined, duo: { tabId: 7, provider: 2, remember: false } };
  // The right page ends the wait; without a pending login the failure is kept for the popup.
  await duoTabUpdated(7, ok);
  assert.equal(sess().duo, undefined);
  assert.ok(sess().ssoError);
  delete sess().ssoError;
  delete local.server;
});

// ---------- KDF floor (SECURITY.md invariant 7a) ----------

const argon2 = (memory: number, iterations: number) => ({ kdf: 1, kdfIterations: iterations, kdfMemory: memory, kdfParallelism: 4 });
const tokenKdf = (k: { kdf: number; kdfIterations: number; kdfMemory?: number; kdfParallelism?: number }) => ({
  Kdf: k.kdf,
  KdfIterations: k.kdfIterations,
  KdfMemory: k.kdfMemory,
  KdfParallelism: k.kdfParallelism,
});
const ssoJwt = (email: string) => `h.${Buffer.from(JSON.stringify({ sub: "user-f", email })).toString("base64url")}.s`;
async function ssoLogin(email: string, kdf: ReturnType<typeof argon2> | typeof KDF) {
  await logout();
  local.server = { url: "https://vault.test" };
  session.session = { unlocked: false, sso: { state: "kdf", verifier: "v", expiresAt: Date.now() + 60_000 } };
  const done = finishSso("https://vault.test/sso-connector.html?code=c&state=kdf", 1);
  await answer("/identity/connect/token", { access_token: ssoJwt(email), expires_in: 3600, refresh_token: "rs", Key: "2.k|k|k", ...tokenKdf(kdf) });
  await answer("/identity/accounts/prelogin", kdf);
  await done;
}

test("KDF floor: a server that lowers it below what this account used here gets no hash, also after a logout", async () => {
  await logout();
  local.server = { url: "https://vault.test" };
  const first = login("floor@b.test", "pw");
  await answer("/identity/accounts/prelogin", argon2(64, 3));
  await answer("/identity/connect/token", tokens("user-f", "rf"));
  await first;
  await logout();
  coreOps.length = 0;
  const second = login("floor@b.test", "pw");
  await answer("/identity/accounts/prelogin", argon2(19, 2)); // above the fixed minimum, below this account's floor
  await assert.rejects(second, /much weaker/);
  assert.ok(!coreOps.includes("prepareKey"), "no key derived, no hash made");
});

test("KDF floor: a token response that lowers the KDF stores no account", async () => {
  await logout();
  const running = login("token@b.test", "pw");
  await answer("/identity/accounts/prelogin", KDF);
  await answer("/identity/connect/token", { ...tokens("user-t", "rt"), ...tokenKdf({ kdf: 0, kdfIterations: 5000 }) });
  await assert.rejects(running, /too weak/);
  assert.equal(local.account, undefined);
});

test("KDF floor: an SSO login whose server lowers the KDF stores no account", async () => {
  await ssoLogin("sso@b.test", { kdf: 0, kdfIterations: 5000 });
  assert.equal(local.account, undefined);
  assert.match(String((session.session as { ssoError?: string }).ssoError), /too weak/);
});

test("KDF floor: kept per account whatever case the server writes the email in", async () => {
  // floor@b.test has an Argon2id 64 MiB x 3 floor from the first KDF test.
  await ssoLogin(" Floor@b.test", argon2(19, 2));
  assert.equal(local.account, undefined, "an Argon2id 19 MiB x 2 KDF was stored for an account seen with 64 MiB x 3");
  assert.match(String((session.session as { ssoError?: string }).ssoError), /much weaker/);
});

test("PIN-only: wrong PINs are counted on disk, so a browser restart does not reset the cap", async () => {
  local.account = { email: "p@b.test", userId: "user-p", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k", protectedPin: "2.p|p|p", pinKey: "2.pk|pk|pk" };
  session.session = { unlocked: false };
  wrongPin = true;
  for (let i = 1; i <= 4; i++) {
    await assert.rejects(unlockWithPin("00000000a"), /Wrong PIN/);
    session.session = { unlocked: false }; // a browser restart empties the session
    assert.equal((local.account as { pinAttempts?: number }).pinAttempts, i);
  }
  await assert.rejects(unlockWithPin("00000000a"), /Too many wrong PINs/);
  assert.equal(local.account, undefined, "logged out at the fifth");
  wrongPin = false;
});

test("a lock while the PIN is checked is not a wrong PIN: no attempt counted", async () => {
  local.account = { email: "p@b.test", userId: "user-p", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k", protectedPin: "2.p|p|p", pinKey: "2.pk|pk|pk" };
  session.session = { unlocked: false };
  lockMidPin = true;
  try {
    await assert.rejects(unlockWithPin("4826"), /locked meanwhile/);
  } finally {
    lockMidPin = false;
  }
  assert.equal((local.account as { pinAttempts?: number }).pinAttempts, undefined);
});

test("unlock does not wait for PIN Argon2id, and a lock drops stale background PIN arming without disturbing a later unlock", async () => {
  local.account = { email: "bio@b.test", userId: "user-bio", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k", protectedPin: "4826" };
  local.biometric = { email: "bio@b.test", credentialId: "cred", prfSalt: "salt", protectedUserKey: "2.b|b|b", createdAt: 1 };
  session.session = { unlocked: false };
  coreOps.length = 0;
  pinProtectDeferred = true;
  holdPinProtect = undefined;
  try {
    await unlockWithBiometric("prf-output");
    assert.equal((session.session as { unlocked?: boolean }).unlocked, true);
    assert.equal((session.session as { pin?: unknown }).pin, undefined, "unlock returned before pinProtect finished");
    for (let i = 0; i < 50 && !holdPinProtect; i++) await new Promise((r) => setTimeout(r, 2));
    assert.ok(holdPinProtect, "background pinProtect started");
    // Lock and unlock again while the first pinProtect is still in flight.
    await lockNow();
    pinProtectDeferred = false;
    await unlockWithBiometric("prf-output");
    holdPinProtect(); // release the stale first pinProtect
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((session.session as { unlocked?: boolean }).unlocked, true, "stale pinProtect did not lock the new session");
    assert.equal((session.session as { pin?: { key?: string } }).pin?.key, "2.armed-pin", "new session armed its own PIN");
  } finally {
    pinProtectDeferred = false;
    holdPinProtect?.();
  }
});

test("limited sign-in storage clears every remembered login and rejects persistent PINs", async () => {
  const { setSignInStorage, setPin } = await import("./account.ts");
  local.account = { email: "a@b.test", pinKey: "wrapped" };
  local.rememberTokens = { a: "first", b: "second" };
  await assert.rejects(setSignInStorage(true), /Turn off PIN/);
  assert.deepEqual(local.rememberTokens, { a: "first", b: "second" });
  await setPin();
  const storage = chrome.storage.local;
  const original = storage.set;
  try {
    storage.set = async () => { throw new Error("quota"); };
    await assert.rejects(setSignInStorage(true), /quota/);
    assert.deepEqual(local.rememberTokens, { a: "first", b: "second" });
  } finally {
    storage.set = original;
  }
  await setSignInStorage(true);
  assert.deepEqual(local.rememberTokens, {});
  await assert.rejects(setPin("session-test", true), /Limit sign-in storage/);
  await assert.rejects(setPin("12345"), /at least 6/);
  await setPin("123456");
  assert.equal((local.account as { pinKey?: string }).pinKey, undefined);
  const running = login("a@b.test", "pw");
  await answer("/identity/accounts/prelogin", KDF);
  await answer("/identity/connect/token", { ...tokens("user-a", "r1"), TwoFactorToken: "unsolicited" });
  await running;
  assert.deepEqual(local.rememberTokens, {});
  await setSignInStorage(false);
  assert.deepEqual(local.rememberTokens, {});
});

test("PIN-only: the key on disk is sealed with the device key, and a lost device key falls back to the master password", async () => {
  const { setPin } = await import("./account.ts");
  local.account = { email: "p@b.test", userId: "user-p", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k" };
  local.settings = {};
  session.session = { unlocked: true };
  await setPin("correct-horse-9", true);
  const onDisk = String((local.account as { pinKey?: string }).pinKey);
  assert.ok(onDisk.startsWith("d1.") && !onDisk.includes("armed-pin"), "never the PIN-wrapped key itself");
  session.session = { unlocked: false }; // a browser restart
  await unlockWithPin("correct-horse-9");
  assert.equal(coreReqs.unlockPin?.protectedUserKey, "2.armed-pin");
  // Cleared browser data took the device key: the master password, not a wrong-PIN count.
  jar.clear();
  session.session = { unlocked: false };
  await assert.rejects(unlockWithPin("correct-horse-9"), /master password/i);
  assert.equal((local.account as { pinKey?: string }).pinKey, onDisk, "kept: the next unlock seals it again");
  assert.equal((local.account as { pinAttempts?: number }).pinAttempts, undefined);
  await unlock("master password");
  for (let i = 0; i < 100 && (local.account as { pinKey?: string }).pinKey === onDisk; i++) await new Promise((r) => setTimeout(r, 5));
  const resealed = String((local.account as { pinKey?: string }).pinKey);
  assert.ok(resealed !== onDisk && resealed.startsWith("d1."), "PIN-only is back, under the new device key");
  session.session = { unlocked: false };
  await unlockWithPin("correct-horse-9");
  assert.equal(coreReqs.unlockPin?.protectedUserKey, "2.armed-pin");
});

/** Logs in to a@b.test as `sub`, whose user key wraps the private key `privateKey`. */
async function logInWith(sub: string, privateKey: string) {
  const running = login("a@b.test", "pw");
  await answer("/identity/accounts/prelogin", KDF);
  await answer("/identity/connect/token", { ...tokens(sub, "r1"), PrivateKey: privateKey });
  await running;
}

test("offline saves outlive a logout nobody chose, and wait for that account and user key only", async () => {
  local.server = { url: "https://vault.test" };
  const queue = [{ id: "made-up", create: true, enc: { name: "2.n" }, at: 1 }];
  const waitFor = async (userId: string, encryptedPrivateKey: string) => {
    local.outbox = queue;
    local.outboxOwner = await outboxOwnerOf("https://vault.test", { userId, encryptedPrivateKey, protectedUserKey: "2.k|k|k" });
  };
  await waitFor("user-a", "2.priv");
  await logout(); // the timeout action, or a session the server ended
  assert.deepEqual(local.outbox, queue);
  assert.equal(local.vault, undefined);
  await logInWith("user-a", "2.priv");
  assert.deepEqual(local.outbox, queue, "the same account sends them at its next sync");

  await logout();
  await logInWith("user-b", "2.priv");
  assert.equal(local.outbox, undefined, "another account never gets them");

  await waitFor("user-a", "2.priv");
  await logout();
  await logInWith("user-a", "2.rotated");
  assert.equal(local.outbox, undefined, "encrypted with a user key the account no longer has");

  await waitFor("user-a", "2.priv");
  await logout(true);
  assert.deepEqual([local.outbox, local.outboxOwner], [undefined, undefined], "the user's own logout, which said so");
});

test("log in with device: a connection lost after the approval keeps the request for the next check", async () => {
  await logout();
  const deviceLogin = { email: "a@b.test", id: "req", accessCode: "code", fingerprint: "f", expiresAt: Date.now() + 60_000 };
  session.session = { unlocked: false, deviceLogin };
  const approved = { id: "req", publicKey: "k", key: "4.key", creationDate: "2026-12-23", requestApproved: true };
  const lost = checkDeviceLogin();
  await answer("/api/auth-requests/req/response", approved);
  await answer("/identity/accounts/prelogin", new TypeError("Failed to fetch"));
  await assert.rejects(lost, { name: "NetworkError" });
  assert.deepEqual((session.session as { deviceLogin?: unknown }).deviceLogin, deviceLogin);

  const again = checkDeviceLogin();
  await answer("/api/auth-requests/req/response", approved);
  await answer("/identity/accounts/prelogin", KDF);
  await answer("/identity/connect/token", tokens("user-a", "r1"));
  await again;
  const now = session.session as { unlocked?: boolean; deviceLogin?: unknown };
  assert.deepEqual([now.unlocked, now.deviceLogin], [true, undefined]);
});

test("log in with device: only with the keys a secret of the user's opened here before", async () => {
  const attempt = async () => {
    session.session = { unlocked: false, deviceLogin: { email: "a@b.test", id: "req", accessCode: "code", fingerprint: "f", expiresAt: Date.now() + 60_000 } };
    const checking = checkDeviceLogin();
    await answer("/api/auth-requests/req/response", { id: "req", publicKey: "k", key: "4.key", creationDate: "2026-12-23", requestApproved: true });
    await answer("/identity/accounts/prelogin", KDF);
    await answer("/identity/connect/token", tokens("user-a", "r1"));
    return checking;
  };
  const isOpen = () => (session.session as { unlocked?: boolean }).unlocked === true;
  try {
    await logout();
    const pins = local.accountPins;
    for (const key of ["pk-server", ""]) {
      identity = { key, version: 0 };
      coreOps.length = 0;
      await assert.rejects(attempt(), /other account keys/);
      assert.ok(coreOps.includes("lock") && !isOpen(), "the planted key is dropped");
    }
    assert.deepEqual(local.accountPins, pins);
    identity = { key: "pk-a", version: 0 };
    delete local.accountPins;
    await assert.rejects(attempt(), /master password here once/);
    assert.ok(!isOpen());
  } finally {
    identity = { key: "pk-a", version: 0 };
  }
});

test("an account seen as V2 is not opened as V1 again, not even with the master password", async () => {
  const email = "v2@b.test";
  local.account = { email, userId: "user-v2", kdf: { type: 0, iterations: 600_000, memory: 0, parallelism: 0 }, protectedUserKey: "2.k|k|k" };
  try {
    identity = { key: "pk-v2", version: 2 };
    session.session = {};
    await unlock("pw");
    await lockNow();
    identity = { key: "pk-v2", version: 0 }; // the answer the server kept from before the upgrade
    await assert.rejects(unlock("pw"), /other account keys/);
    assert.notEqual((session.session as { unlocked?: boolean }).unlocked, true);
    assert.ok(!JSON.stringify(local.accountPins).includes("b.test"), "no email on disk");
  } finally {
    identity = { key: "pk-a", version: 0 };
  }
});

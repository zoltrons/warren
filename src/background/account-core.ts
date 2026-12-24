// Core account primitives: KDF floor guard, token refresh/auth, unlock tail, PIN arming, and logout.
import { KDF_ARGON2ID, PIN_KDF, TWO_FACTOR } from "../shared/constants.ts";
import type { CoreRequest, KdfParams } from "../shared/messages.ts";
import {
  accountKeysOf,
  jwtSubject,
  passwordToken,
  refreshToken,
  type TokenResponse,
  toTokens,
  TwoFactorRequired,
} from "../transport/auth.ts";
import { ApiError } from "../transport/http.ts";
import { verifyPassword } from "../transport/vault.ts";
import { coreAlive, coreCall } from "./core.ts";
import { isDeviceSealed, openForDevice, sealForDevice } from "./device-key.ts";
import { UserError, msg } from "./errors.ts";
import { forgetOrgPins, guardAccountKeys, rememberKey } from "./account-pins.ts";
import { ARGON2_MIN, kdfDowngrade, kdfText, PBKDF2_MIN, pinOnlyStrong, raiseFloor, tooWeak } from "./kdf.ts";
import { assertEpoch, assertOwner, lockEpoch, lockNow, newOwner, ownerEpoch, touchAutoLock } from "./lock.ts";
import { migratePrivate } from "./private.ts";
import { stopPush } from "./push.ts";
import { grantReprompt } from "./reprompt.ts";
import { BLOCK, resealLegacy, seal, unseal } from "./seal.ts";
import {
  type Account,
  clearPendingSaves,
  effectiveTimeoutAction,
  getDeviceId,
  getLocal,
  getSession,
  getSettings,
  type PendingOpener,
  removeLocal,
  setLocal,
  updateSession,
} from "./store.ts";

export const PENDING_TTL_MS = 10 * 60_000;
export const PENDING_ALARM = "pendingLogin";
export const SSO_SCRIPT = "warren-sso-callback";

export interface Prepared {
  handle: number;
  authHash: string;
}

export type Opener =
  | PendingOpener
  | { kind: "passkey"; prf: string; keySetPrivateKey: string; keySetUserKey: string };

/**
 * A 2FA "remember me" token is only valid for the server that issued it, so it is stored per server:
 * changing the configured server (or pointing at another one) must never replay it there.
 */
export { rememberKey } from "./account-pins.ts";

/**
 * Whose offline saves (outbox.ts) wait on disk: the server, the account and its user key, hashed so nothing names the
 * account after a logout. The wrapped private key changes when the user key does (a rotation), and a save encrypted with
 * the old key must never reach the server.
 */
export const outboxOwnerOf = (base: string, a: Pick<Account, "userId" | "encryptedPrivateKey" | "protectedUserKey">): Promise<string> =>
  rememberKey(`outbox|${base}`, `${a.userId ?? ""}|${a.encryptedPrivateKey ?? a.protectedUserKey}`);

/** At a login: never show a previous account's cache. Offline saves stay only when this very account made them. */
export async function dropCache(base: string, account: Account): Promise<void> {
  const mine = (await getLocal("outboxOwner")) === (await outboxOwnerOf(base, account));
  await removeLocal("vault", "outboxIds", "syncedAt", "orgPolicy", ...(mine ? [] : (["outbox", "outboxOwner"] as const)));
}

export async function requireServer(): Promise<string> {
  const server = await getLocal("server");
  if (!server) throw new UserError("wrongPhase", msg("errNoServerConfigured"));
  return server.url;
}

export const prepareKey = (email: string, password: string, kdf: KdfParams) =>
  coreCall<Prepared>({ op: "prepareKey", email, password, kdf });

/**
 * Every KDF from the server passes here before a hash made with it is sent or stored: see kdf.ts. Keyed like
 * rememberTokens, so the floor outlives a logout without leaving the email on disk.
 */
export async function guardKdf(serverUrl: string, email: string, kdf: KdfParams): Promise<KdfParams> {
  if (tooWeak(kdf)) {
    throw new UserError(
      "badServer",
      msg("errKdfTooWeak", kdfText(kdf), String(PBKDF2_MIN), String(ARGON2_MIN.memory), String(ARGON2_MIN.iterations)),
    );
  }
  const key = await rememberKey(`kdf|${serverUrl}`, email);
  const floors = (await getLocal("kdfFloors")) ?? {};
  if (kdfDowngrade(kdf, floors[key])) throw new UserError("badServer", msg("errTheServerAsksForA"));
  await setLocal("kdfFloors", { ...floors, [key]: raiseFloor(kdf, floors[key]) });
  return kdf;
}

export function kdfFromToken(t: TokenResponse, fallback: KdfParams): KdfParams;
export function kdfFromToken(t: TokenResponse): KdfParams | undefined;
export function kdfFromToken(t: TokenResponse, fallback?: KdfParams): KdfParams | undefined {
  if (t.Kdf === undefined || t.KdfIterations === undefined) return fallback;
  const argon = t.Kdf === KDF_ARGON2ID;
  return {
    type: t.Kdf,
    iterations: t.KdfIterations,
    memory: argon ? (t.KdfMemory ?? 0) : 0,
    parallelism: argon ? (t.KdfParallelism ?? 0) : 0,
  };
}

function openerCoreRequest(via: Opener, protectedUserKey: string, encryptedPrivateKey: string | undefined): CoreRequest {
  switch (via.kind) {
    case "device": return { op: "authRequestUnlock", key: via.key, encryptedPrivateKey };
    case "passkey": return { op: "unlockPasskey", prf: via.prf, keySetPrivateKey: via.keySetPrivateKey, keySetUserKey: via.keySetUserKey, encryptedPrivateKey };
    case "password": return { op: "unlock", handle: via.handle, protectedUserKey, encryptedPrivateKey };
  }
}

/**
 * Runs `write` if no lock came since `epoch` (lockEpoch() from before the first await), in the same tick as the
 * check, so none can slip in between. One a lock overtook locks again instead, dropping the keys it may have loaded
 * into a fresh worker, and throws once that lock is done (the next request in the queue then starts clean).
 */
export async function checkEpoch(epoch: number): Promise<void>;
export async function checkEpoch<T>(epoch: number, write: () => Promise<T>): Promise<T>;
export async function checkEpoch<T>(epoch: number, write?: () => Promise<T>): Promise<T | undefined> {
  if (lockEpoch() === epoch) return write?.();
  await lockNow();
  throw new UserError("sessionExpired", msg("errTheVaultWasLockedMeanwhile"));
}

export function mapLoginError(e: unknown): never {
  if (e instanceof UserError) throw e;
  if (e instanceof ApiError && (e.status === 400 || e.status === 401))
    throw new UserError("badCredentials", e.message);
  throw e;
}

/**
 * A login begins with a lock and owns that lock's epoch, not a later one: a lock that comes while it runs ends it,
 * also one that came while it read the server (`before`: lockEpoch() from before that read).
 */
export async function loginLock(before: number): Promise<number> {
  const epoch = await lockNow();
  if (epoch !== before + 1) throw new UserError("sessionExpired", msg("errTheVaultWasLockedMeanwhile"));
  return epoch;
}

export interface LoginContext {
  base: string;
  email: string;
  kdf: KdfParams;
  via: Opener;
  epoch: number;
}

export async function completeLogin(ctx: LoginContext, t: TokenResponse): Promise<void> {
  await checkEpoch(ctx.epoch);
  if (!t.Key) throw new UserError("badServer", msg("errServerDidNotReturnAn"));
  const accountKdf = await guardKdf(ctx.base, ctx.email, kdfFromToken(t, ctx.kdf));
  try {
    await coreCall(openerCoreRequest(ctx.via, t.Key, accountKeysOf(t)));
  } catch (e) {
    throw new UserError("badServer", msg("errAccountKeyDecrypt", e instanceof Error ? e.message : String(e)));
  }
  await guardAccountKeys(ctx.base, ctx.email, ctx.via.kind !== "device");
  const tokens = toTokens(t);
  const account: Account = {
    email: ctx.email, userId: jwtSubject(t.access_token), kdf: accountKdf,
    protectedUserKey: t.Key, encryptedPrivateKey: accountKeysOf(t),
  };
  const owner = await checkEpoch(ctx.epoch, async () => {
    // Another account from here: a refresh, a sync or a hub begun for the one before must not write over this one.
    const mine = newOwner();
    await dropCache(ctx.base, account);
    return mine;
  });
  await checkEpoch(ctx.epoch, () => setLocal("account", account));
  await storeRefreshToken(tokens.refreshToken, owner);
  if (t.TwoFactorToken && !(await getSettings()).limitSignInStorage) await rememberToken(ctx, t.TwoFactorToken);
  await checkEpoch(ctx.epoch, () =>
    updateSession({
      unlocked: true, accessToken: tokens.accessToken, accessExpiresAt: tokens.expiresAt,
      pending: undefined, ssoError: undefined,
      sso: undefined, // an SSO login still waiting must not replace this account when its callback comes late
      pin: undefined,
    }),
  );
  await touchAutoLock(ctx.epoch);
}

/** Keeps a 2FA "remember me" token, sealed with the device key; none is kept when the browser refuses that key. */
async function rememberToken(ctx: { base: string; email: string }, token: string): Promise<void> {
  const sealed = await sealForDevice(token, "remember").catch(() => undefined);
  if (!sealed) return;
  const remember = (await getLocal("rememberTokens")) ?? {};
  await setLocal("rememberTokens", { ...remember, [await rememberKey(ctx.base, ctx.email)]: sealed });
}

/** This account's remember token, moved off the old key format and sealed for the device on the way. */
async function rememberedToken(ctx: { base: string; email: string }, key: string): Promise<string | undefined> {
  const tokens = (await getSettings()).limitSignInStorage ? {} : (await getLocal("rememberTokens")) ?? {};
  const legacy = `${ctx.base}|${ctx.email}`;
  if (tokens[legacy]) {
    tokens[key] ??= tokens[legacy];
    delete tokens[legacy];
    await setLocal("rememberTokens", tokens);
  }
  const stored = tokens[key];
  const remembered = stored === undefined ? undefined : await openForDevice(stored, "remember");
  // One from before device sealing: sealed now (a refusal to keep the device key leaves it as it was).
  if (remembered && stored && !isDeviceSealed(stored)) await rememberToken(ctx, remembered);
  return remembered;
}

/**
 * The token grant of a password or device login, with the 2FA "remember me" token when we have one. A 2FA
 * challenge becomes a pending login (resolves); any other failure is thrown.
 */
export async function passwordLogin(ctx: Omit<LoginContext, "via"> & { authHash: string; via: PendingOpener }): Promise<void> {
  const deviceId = await getDeviceId();
  const key = await rememberKey(ctx.base, ctx.email);
  const remembered = await rememberedToken(ctx, key);
  try {
    const t = await passwordToken(ctx.base, {
      email: ctx.email, authHash: ctx.authHash, deviceId,
      authRequest: ctx.via.kind === "device" ? ctx.via.id : undefined,
      ...(remembered ? { twoFactor: { provider: TWO_FACTOR.Remember, token: remembered, remember: false } } : {}),
    });
    await completeLogin(ctx, t);
  } catch (e) {
    if (!(e instanceof TwoFactorRequired)) throw e;
    await checkEpoch(ctx.epoch);
    if (remembered) {
      const all = (await getLocal("rememberTokens")) ?? {};
      delete all[key];
      await setLocal("rememberTokens", all);
    }
    const expiresAt = Date.now() + PENDING_TTL_MS;
    await checkEpoch(ctx.epoch, () => updateSession({ pending: { email: ctx.email, kdf: ctx.kdf, opener: ctx.via, challenge: e.challenge, expiresAt } }));
    await chrome.alarms.create(PENDING_ALARM, { when: expiresAt });
  }
}

export async function cancelTwoFactor(): Promise<void> {
  const { pending, deviceLogin, unlocked } = await getSession();
  await updateSession({ pending: undefined, deviceLogin: undefined });
  if (!(await coreAlive())) return;
  if (pending?.opener.kind === "password") await coreCall({ op: "freeKey", handle: pending.opener.handle }).catch(() => undefined);
  if ((deviceLogin || pending?.opener.kind === "device") && !unlocked) await coreCall({ op: "lock" }).catch(() => undefined);
}

/**
 * Optional hook run before background PIN arming so vault decryption (loadVault) and initial listing
 * never queue behind PIN_KDF's Argon2id in the single-threaded crypto worker.
 */
let afterUnlockWait: (() => Promise<void>) | undefined;
export const setAfterUnlockWait = (fn: () => Promise<void>): void => { afterUnlockWait = fn; };

export async function armPin(account: Account, pin: string, epoch: number): Promise<string> {
  const key = await coreCall<string>({ op: "pinProtect", pin, email: account.email, kdf: PIN_KDF });
  await checkEpoch(epoch, () => updateSession({ pin: { email: account.email, key, attempts: 0 } }));
  return key;
}

/** Background variant: silently abandons if a lock overtook `epoch` (never locks a newer session). */
async function armPinBackground(account: Account, pin: string, epoch: number): Promise<string | undefined> {
  if (lockEpoch() !== epoch) return undefined;
  const key = await coreCall<string>(
    { op: "pinProtect", pin, email: account.email, kdf: PIN_KDF },
    () => assertEpoch(epoch),
  );
  if (lockEpoch() !== epoch) return undefined;
  const fresh = await getLocal("account");
  if (lockEpoch() !== epoch || fresh?.email !== account.email || fresh.protectedPin !== account.protectedPin) return undefined;
  await updateSession({ pin: { email: account.email, key, attempts: 0 } });
  return key;
}

async function migrateDiskPinKey(account: Account, plain: string, epoch: number): Promise<boolean> {
  if (!account.pinKey) return false;
  if (!pinOnlyStrong(plain)) {
    // A PIN-only key set before the strength rule, behind a short number: works until restart only.
    if (!(await armPinBackground(account, plain, epoch))) return true;
    const fresh = await getLocal("account");
    if (lockEpoch() === epoch && fresh?.pinKey === account.pinKey) {
      const { pinKey: _, pinKdf: __, ...rest } = fresh;
      await setLocal("account", rest);
    }
    return true;
  }
  return resealDiskPinKey(account, account.pinKey, plain, epoch);
}

/**
 * A PIN-only key from an older build (through the account KDF, or not sealed for the device), or one whose device key
 * went with cleared browser data: wrapped again with PIN_KDF where needed, sealed with this device's key.
 */
async function resealDiskPinKey(account: Account, pinKey: string, plain: string, epoch: number): Promise<boolean> {
  const opened = await openForDevice(pinKey, "pin");
  const current = opened !== undefined && JSON.stringify(account.pinKdf) === JSON.stringify(PIN_KDF);
  if (current && isDeviceSealed(pinKey)) return false;
  const key = current ? opened : await armPinBackground(account, plain, epoch);
  if (!key) return true;
  const sealed = await sealForDevice(key, "pin");
  const fresh = await getLocal("account");
  if (lockEpoch() === epoch && fresh?.pinKey === pinKey) await setLocal("account", { ...fresh, pinKey: sealed, pinKdf: PIN_KDF });
  return true;
}

async function reconcilePinBackground(account: Account, epoch: number): Promise<void> {
  if (afterUnlockWait) {
    await afterUnlockWait().catch(() => undefined);
    // Let the popup's initial vaultList/pageMatches finish in the worker before Argon2id occupies it.
    await new Promise((r) => setTimeout(r, 50));
  }
  if (lockEpoch() !== epoch) return;
  const { pin } = await getSession();
  const [plain] = account.protectedPin ? await unseal([account.protectedPin]) : [];
  if (!plain || lockEpoch() !== epoch) return;
  if (await migrateDiskPinKey(account, plain, epoch)) return;
  if (!account.pinKey && pin?.email !== account.email) await armPinBackground(account, plain, epoch);
}

/** Shared tail of every unlock path (master password, PIN, biometrics). */
export async function afterUnlock(account: Account, epoch: number): Promise<void> {
  // Also the first unlock after an SSO login, whose keys came from the server.
  await guardAccountKeys(await requireServer(), account.email, true);
  await checkEpoch(epoch, () => updateSession({ unlocked: true }));
  await touchAutoLock(epoch);
  const { pin } = await getSession();
  if (pin?.attempts) await checkEpoch(epoch, () => updateSession({ pin: { ...pin, attempts: 0 } }));
  const counted = await getLocal("account");
  if (counted?.pinAttempts) {
    const { pinAttempts: _, ...rest } = counted;
    await checkEpoch(epoch, () => setLocal("account", rest));
  }
  // Older builds kept never-save hosts and fill stamps in clear text; a failed move is retried next unlock.
  await migratePrivate().catch(() => undefined);
  await resealLegacy().catch(() => undefined);
  // Seals a token that came while locked, and the clear-text one of older builds.
  await relocateRefreshToken().catch(() => undefined);
  // PIN arming/migration runs Argon2id (PIN_KDF): defer it behind vault loading so unlock feels instant.
  if (account.protectedPin) void reconcilePinBackground(account, epoch).catch(() => undefined);
}

/**
 * `dropUnsent`: the user's own logout, which said so. One nobody chose (the timeout action, a session the server ended,
 * wrong PINs) keeps the offline saves, encrypted as they are, for that account's next login (dropCache).
 */
export async function logout(dropUnsent = false): Promise<void> {
  newOwner();
  stopPush();
  await lockNow();
  if (dropUnsent) await forgetOrgPins();
  await removeLocal("account", "vault", "outboxIds", "syncedAt", "orgPolicy", "genHistory", "aliasSettings", "biometric", "private", "wordlist");
  if (dropUnsent) await removeLocal("outbox", "outboxOwner");
  await chrome.storage.local.remove("lastUsed"); // clear-text stamps of older builds
  await clearPendingSaves(true);
  // An SSO login still waiting for its callback ends here too: a late one must not log an account back in.
  await updateSession({ accessToken: undefined, accessExpiresAt: undefined, refreshToken: undefined, pin: undefined, loginRequests: undefined, notices: undefined, sso: undefined, resume: undefined });
  await chrome.scripting.unregisterContentScripts({ ids: [SSO_SCRIPT] }).catch(() => undefined);
}

/**
 * The token in memory (this browser session), else the disk copy, which only an unlocked vault can open: after a
 * restart a locked vault does not reach the server until the first unlock.
 */
async function currentRefreshToken(owner: number): Promise<string | undefined> {
  const s = await getSession();
  if (s.refreshToken) return s.refreshToken;
  const account = await getLocal("account");
  if (account?.refreshToken) return account.refreshToken; // clear text of older builds, sealed on the next unlock
  if (!account?.refreshTokenEnc) return undefined;
  if (!s.unlocked) throw new UserError("wrongPhase", msg("errUnlockToConnectToThe"));
  const [plain] = await unseal([account.refreshTokenEnc]);
  assertOwner(owner);
  if (plain) await updateSession({ refreshToken: plain });
  return plain || undefined;
}

/**
 * The token is always in memory (storage.session). On disk it is sealed with the user key, so a copied profile
 * cannot use it; with "log out" as the timeout action it is not on disk at all.
 */
export async function storeRefreshToken(token: string | undefined, owner: number): Promise<void> {
  const onDisk = Boolean(token) && (await effectiveTimeoutAction()) !== "logout";
  const [sealed] = onDisk && token ? await seal([token], BLOCK.secret).catch(() => [undefined]) : [undefined];
  const account = await getLocal("account");
  if (account) {
    const { refreshToken: _, refreshTokenEnc: previous, ...rest } = account;
    const enc = onDisk ? (sealed ?? previous) : undefined;
    assertOwner(owner);
    await setLocal("account", enc ? { ...rest, refreshTokenEnc: enc } : rest);
  }
  assertOwner(owner);
  await updateSession({ refreshToken: token });
}

/** After the timeout action changed: moves the token to where that action keeps it. */
export async function relocateRefreshToken(): Promise<void> {
  const owner = ownerEpoch();
  await storeRefreshToken(await currentRefreshToken(owner), owner);
}

/** The refresh in flight, if any, and whose. The server may rotate the refresh token, so concurrent refreshes share one. */
let refreshing: Promise<{ token: string; owner: number }> | undefined;

/**
 * The server and a valid access token for it (refreshed when it expires within a minute), read as one under
 * `owner` and checked against it: a token never goes to a server or account it was not issued for.
 */
export async function auth(owner = ownerEpoch()): Promise<{ base: string; token: string }> {
  const base = await requireServer();
  const s = await getSession();
  let token = s.accessToken;
  if (!token || (s.accessExpiresAt ?? 0) - 60_000 <= Date.now()) {
    refreshing ??= refreshAccessToken().finally(() => (refreshing = undefined));
    const r = await refreshing;
    assertOwner(owner, r.owner); // a refresh begun for an account before this one shares nothing with it
    token = r.token;
  }
  assertOwner(owner);
  return { base, token };
}

// Only the server's own (JSON) refusal ends the session: a proxy or auth gateway answering 401 with HTML keeps the account.
const isServerAuthRefusal = (e: unknown): boolean =>
  e instanceof ApiError && (e.status === 400 || e.status === 401) && typeof e.body === "object" && e.body !== null;

async function refreshAccessToken(): Promise<{ token: string; owner: number }> {
  const owner = ownerEpoch();
  const base = await requireServer();
  const current = await currentRefreshToken(owner);
  if (!current) {
    // Kept in memory only ("log out" timeout action) and gone with an extension update: the session is over.
    if ((await effectiveTimeoutAction()) === "logout" && (await getLocal("account")) && owner === ownerEpoch()) await logout();
    throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
  }
  let t: TokenResponse;
  try {
    // The server and the token read above belong to one account: never send a server another one's token.
    assertOwner(owner);
    t = await refreshToken(base, current);
  } catch (e) {
    if (isServerAuthRefusal(e) && owner === ownerEpoch()) {
      await logout();
      throw new UserError("sessionExpired", msg("errYourSessionExpiredPleaseLog"));
    }
    throw e;
  }
  assertOwner(owner);
  const tokens = toTokens(t);
  if (tokens.refreshToken && tokens.refreshToken !== current) await storeRefreshToken(tokens.refreshToken, owner);
  assertOwner(owner);
  await updateSession({ accessToken: tokens.accessToken, accessExpiresAt: tokens.expiresAt });
  return { token: tokens.accessToken, owner };
}

/** The master password's server hash with the token of the same account: a switch meanwhile sends nothing. */
export async function withPasswordHash(password: string): Promise<{ base: string; token: string; authHash: string }> {
  const owner = ownerEpoch();
  const account = await getLocal("account");
  if (!account) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
  // An account stored by a build before the KDF floor may still have one too weak to send a hash of (see guardKdf).
  if (tooWeak(account.kdf)) throw new UserError("badServer", msg("errKdfTooWeakToConfirm", kdfText(account.kdf)));
  const { handle, authHash } = await coreCall<Prepared>({ op: "prepareKey", email: account.email, password, kdf: account.kdf });
  await coreCall({ op: "freeKey", handle }).catch(() => undefined);
  return { ...(await auth(owner)), authHash };
}

/** Vaultwarden answers a wrong master password hash with 400. */
const wrongPassword = (e: unknown): never => {
  throw e instanceof ApiError && e.status === 400 ? new UserError("wrongPassword", msg("errWrongMasterPassword")) : e;
};

/** Confirms the master password with the server before a whole vault export or for `reprompt` items. */
export async function verifyMasterPassword(password: string): Promise<void> {
  const { base, token, authHash } = await withPasswordHash(password);
  await verifyPassword(base, token, authHash).catch(wrongPassword);
}

/** Grants one item's re-prompt after the master password checked out. */
export async function confirmReprompt(id: string, password: string): Promise<void> {
  const epoch = lockEpoch();
  await verifyMasterPassword(password);
  assertEpoch(epoch);
  grantReprompt(id);
}

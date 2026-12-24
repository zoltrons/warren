// Login, 2FA, Duo, master-password unlock, and PIN unlock. Re-exports core session and extra auth methods.
import { PIN_KDF, TWO_FACTOR } from "../shared/constants.ts";
import type { KdfParams } from "../shared/messages.ts";
import { passwordToken, prelogin, sendEmailLogin, TwoFactorRequired } from "../transport/auth.ts";
import { ApiError } from "../transport/http.ts";
import { CoreError, coreAlive, coreCall } from "./core.ts";
import { openForDevice, sealForDevice } from "./device-key.ts";
import { UserError, msg } from "./errors.ts";
import { PIN_MIN, PIN_ONLY_MIN, pinOnlyStrong, sameKdf } from "./kdf.ts";
import { assertEpoch, assertOwner, lockEpoch, ownerEpoch } from "./lock.ts";
import { BLOCK, seal } from "./seal.ts";
import { type Account, getDeviceId, getLocal, getSession, getSettings, setLocal, updateSession, updateSettings } from "./store.ts";
import {
  afterUnlock,
  armPin,
  cancelTwoFactor,
  checkEpoch,
  completeLogin,
  guardKdf,
  loginLock,
  logout,
  mapLoginError,
  passwordLogin,
  prepareKey,
  requireServer,
} from "./account-core.ts";

export { UserError };
export {
  auth,
  cancelTwoFactor,
  confirmReprompt,
  logout,
  outboxOwnerOf,
  PENDING_ALARM,
  relocateRefreshToken,
  requireServer,
  setAfterUnlockWait,
  verifyMasterPassword,
} from "./account-core.ts";
export {
  answerLoginRequest,
  checkDeviceLogin,
  dropLoginRequest,
  finishSso,
  loginPasskeyAdd,
  loginPasskeyCreateStart,
  loginPasskeyList,
  loginPasskeyRemove,
  loginRequests,
  passkeyLogin,
  passkeyLoginStart,
  removeBiometric,
  setBiometric,
  startDeviceLogin,
  startSso,
  unlockWithBiometric,
} from "./account-extra.ts";

export async function login(rawEmail: string, password: string): Promise<void> {
  const before = lockEpoch();
  const base = await requireServer();
  const email = rawEmail.trim().toLowerCase();
  if (!email || !password) throw new UserError("invalid", msg("errEmailAndMasterPasswordAre"));
  const epoch = await loginLock(before);
  const kdf = await guardKdf(base, email, await prelogin(base, email));
  const { handle, authHash } = await prepareKey(email, password, kdf);
  try {
    await passwordLogin({ base, email, kdf, authHash, via: { kind: "password", handle }, epoch });
  } catch (e) {
    // Only a live worker holds the handle: a lock that ended this login closed it, and a call would open a new one.
    if (await coreAlive()) await coreCall({ op: "freeKey", handle }).catch(() => undefined);
    mapLoginError(e);
  }
}

async function requirePending() {
  const { pending } = await getSession();
  if (!pending) throw new UserError("wrongPhase", msg("errNoLoginInProgress"));
  if (pending.expiresAt < Date.now()) {
    await cancelTwoFactor();
    throw new UserError("sessionExpired", msg("errTheLoginAttemptExpiredPlease"));
  }
  try {
    const authHash = pending.opener.kind === "device"
      ? pending.opener.accessCode
      : await coreCall<string>({ op: "authHash", handle: pending.opener.handle });
    return { pending, authHash };
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    await updateSession({ pending: undefined });
    throw new UserError("sessionExpired", msg("errTheLoginAttemptExpiredPlease"));
  }
}

const CHALLENGE_PROVIDERS = new Set<number>([TWO_FACTOR.WebAuthn, TWO_FACTOR.Duo, TWO_FACTOR.OrganizationDuo]);

export async function submitTwoFactor(provider: number, token: string, remember: boolean): Promise<void> {
  const epoch = lockEpoch();
  const base = await requireServer();
  const { pending, authHash } = await requirePending();
  if (!pending.challenge.providers.includes(provider)) throw new UserError("invalid", msg("errProviderNotOfferedByServer"));
  const code = provider === TWO_FACTOR.WebAuthn ? token : token.replace(/\s+/g, "");
  if (!code) throw new UserError("invalid", msg("errEnterTheVerificationCode"));
  const allowRemember = remember && !(await getSettings()).limitSignInStorage;
  const grant = { email: pending.email, authHash, deviceId: await getDeviceId(), authRequest: pending.opener.kind === "device" ? pending.opener.id : undefined };
  try {
    const t = await passwordToken(base, { ...grant, twoFactor: { provider, token: code, remember: allowRemember } });
    await completeLogin({ base, email: pending.email, kdf: pending.kdf, via: pending.opener, epoch }, t);
  } catch (e) {
    if (!(e instanceof TwoFactorRequired || (e instanceof ApiError && e.status === 400))) throw e;
    if (CHALLENGE_PROVIDERS.has(provider)) {
      // Vaultwarden deletes the WebAuthn challenge (and the Duo state) on every attempt; ask for a fresh one.
      await passwordToken(base, grant).catch(async (r: unknown) => {
        if (r instanceof TwoFactorRequired && epoch === lockEpoch()) await updateSession({ pending: { ...pending, challenge: r.challenge } });
      });
    }
    throw new UserError("badTwoFactor", e instanceof ApiError ? e.message : msg("errInvalidVerificationCode"));
  }
}

/** Duo's authorize endpoint only, like the clients' duo-redirect connector: the server cannot send the user elsewhere. */
export function duoUrl(raw: string): string {
  const u = URL.parse(raw);
  if (!u || u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") || u.pathname !== "/oauth/v1/authorize" || !/^api-[a-zA-Z0-9]+\.(duosecurity|duofederal)\.com$/.test(u.hostname))
    throw new UserError("badServer", msg("errTheServerSentADuo"));
  return u.href;
}

export async function startDuo(remember: boolean): Promise<void> {
  const { pending } = await requirePending();
  const duo = pending.challenge.duo;
  if (!duo) throw new UserError("invalid", msg("errDuoTwoStepLoginIs"));
  const tab = await chrome.tabs.create({ url: duoUrl(duo.url) });
  if (tab.id !== undefined) await updateSession({ duo: { tabId: tab.id, provider: duo.provider, remember }, ssoError: undefined });
}

function parseDuoCallback(url: string, server: string): { kind: "none" } | { kind: "mismatch"; message: string } | { kind: "ok"; token: string } {
  const u = URL.parse(url);
  if (!u || !u.pathname.endsWith("/duo-redirect-connector.html")) return { kind: "none" };
  const code = u.searchParams.get("code");
  const state = u.searchParams.get("state");
  if (!code || !state) return { kind: "none" };
  const connector = new URL("duo-redirect-connector.html", server.endsWith("/") ? server : `${server}/`);
  if (u.origin !== connector.origin || u.pathname !== connector.pathname) {
    // The server's DOMAIN setting differs from the address Warren uses: say so instead of waiting forever.
    return { kind: "mismatch", message: `Duo returned to ${u.origin}${u.pathname}, not to ${connector.href}. Set the server address in Warren to the server's DOMAIN.` };
  }
  return { kind: "ok", token: `${code}|${state}` };
}

/**
 * Duo sends the user back to the server's duo-redirect-connector.html with `code` and `state`. Only in the tab we
 * opened, and only on the configured server: then the result is our pending login's second factor.
 */
export async function duoTabUpdated(tabId: number, url: string): Promise<void> {
  const { duo } = await getSession();
  if (duo?.tabId !== tabId) return;
  const server = (await getLocal("server"))?.url;
  if (!server) return;
  const res = parseDuoCallback(url, server);
  if (res.kind === "none") return;
  if (res.kind === "mismatch") {
    await updateSession({ duo: undefined, ssoError: res.message });
    return;
  }
  await updateSession({ duo: undefined });
  void chrome.tabs.remove(tabId).catch(() => undefined);
  try {
    await submitTwoFactor(duo.provider, res.token, duo.remember);
  } catch (e) {
    await updateSession({ ssoError: e instanceof Error ? e.message : String(e) });
  }
}

export async function sendTwoFactorEmail(): Promise<void> {
  const base = await requireServer();
  const { pending, authHash } = await requirePending();
  if (!pending.challenge.providers.includes(TWO_FACTOR.Email))
    throw new UserError("invalid", msg("errEmailTwoStepLoginIs"));
  await sendEmailLogin(base, pending.email, authHash, await getDeviceId(), pending.opener.kind === "device" ? pending.opener.id : undefined);
}

export async function unlock(password: string): Promise<void> {
  // Before the first await: a lock that comes during any of them ends this unlock.
  const epoch = lockEpoch();
  const account = await getLocal("account");
  if (!account) throw new UserError("wrongPhase", msg("errNotLoggedIn"));
  const { handle } = await prepareKey(account.email, password, account.kdf);
  try {
    await coreCall({
      op: "unlock", handle, protectedUserKey: account.protectedUserKey, encryptedPrivateKey: account.encryptedPrivateKey,
    });
  } catch (e) {
    await coreCall({ op: "freeKey", handle }).catch(() => undefined);
    if (e instanceof CoreError) throw new UserError("wrongPassword", msg("errWrongMasterPassword"));
    throw e;
  }
  await afterUnlock(account, epoch);
}

// ---------- PIN (Bitwarden "unlock with PIN", locked with the master password on browser restart) ----------

const PIN_MAX_ATTEMPTS = 5;

const noDeviceKey = (): never => {
  throw new UserError("invalid", msg("errNoDeviceKey"));
};

/** PIN-only keeps the PIN-wrapped key on disk, where the 5-try cap does not hold: only a strong PIN may open alone. */
function requireStrong(pin: string, pinOnly: boolean): void {
  if (pinOnly && !pinOnlyStrong(pin)) throw new UserError("invalid", msg("errPinOnlyWeak", String(PIN_ONLY_MIN)));
  if (Array.from(pin).length < PIN_MIN) throw new UserError("invalid", msg("errPinShort", String(PIN_MIN)));
}

/** Turns PIN unlock on, or off without `pin`. Needs the unlocked vault. */
export async function setPin(pin?: string, pinOnly = false): Promise<void> {
  const epoch = lockEpoch();
  const account = await getLocal("account");
  if (!account) throw new UserError("wrongPhase", msg("errNotLoggedIn"));
  if (pin === undefined) {
    const { protectedPin: _, pinKey: __, pinKdf: ___, ...rest } = account;
    await checkEpoch(epoch, () => setLocal("account", rest)); // a logout meanwhile: no account to write back
    await updateSession({ pin: undefined });
    return;
  }
  if (pinOnly && (await getSettings()).limitSignInStorage) throw new UserError("invalid", msg("limitSignInStorage"));
  requireStrong(pin, pinOnly);
  const [protectedPin] = await seal([pin], BLOCK.secret);
  if (!protectedPin) throw new Error("PIN could not be encrypted");
  // PIN-only: on disk only under the OS-held device key, so a copied profile cannot try PINs offline. Checked before
  // the PIN is armed: a refusal must not leave a new PIN working for the session behind an error.
  if (pinOnly) await sealForDevice("", "pin").catch(noDeviceKey);
  const key = await armPin(account, pin, epoch);
  const onDisk = pinOnly && key ? await sealForDevice(key, "pin").catch(noDeviceKey) : undefined;
  const { pinKey: _, pinKdf: __, ...rest } = account;
  await checkEpoch(epoch, () => setLocal("account", { ...rest, protectedPin, ...(onDisk ? { pinKey: onDisk, pinKdf: PIN_KDF } : {}) }));
}

/** Serialized with PIN changes and logins by the UI write queue. Never silently remove an unlock method. */
export async function setSignInStorage(limited: boolean): Promise<void> {
  const epoch = lockEpoch();
  if (limited && (await getLocal("account"))?.pinKey) throw new UserError("invalid", msg("removePersistentPin"));
  await updateSettings(() => {
    assertEpoch(epoch);
    return { limitSignInStorage: limited };
  });
}

interface PinCredential {
  email: string;
  key: string;
  attempts: number;
  kdf: KdfParams;
}

function resolvePinCredential(account: Account | undefined, sessionPin: { email: string; key: string; attempts: number; kdf?: KdfParams } | undefined): PinCredential | undefined {
  if (!account?.protectedPin) return undefined;
  const onDisk = account.pinKey ? (account.pinAttempts ?? 0) : 0;
  // A key armed this session is always PIN_KDF; one on disk records its KDF (older builds: the account's).
  if (sessionPin && sessionPin.email === account.email) {
    return { ...sessionPin, attempts: Math.max(sessionPin.attempts, onDisk), kdf: sessionPin.kdf ?? PIN_KDF };
  }
  if (account.pinKey) {
    return { email: account.email, key: account.pinKey, attempts: onDisk, kdf: account.pinKdf ?? account.kdf };
  }
  return undefined;
}

export async function unlockWithPin(pin: string): Promise<void> {
  const epoch = lockEpoch();
  const owner = ownerEpoch();
  const account = await getLocal("account");
  const p = resolvePinCredential(account, (await getSession()).pin);
  if (!account || !p) throw new UserError("wrongPhase", msg("errUnlockWithTheMasterPassword"));
  const key = p.key === account.pinKey ? await openForDevice(p.key, "pin") : p.key;
  // The device key went with cleared browser data (or cannot be read now): the master password unlocks, and the
  // unlock seals the PIN-only key again under a new device key (resealDiskPinKey). Not a wrong PIN.
  if (!key) throw new UserError("wrongPhase", msg("errUnlockWithTheMasterPassword"));
  try {
    await coreCall({ op: "unlockPin", pin, email: account.email, kdf: p.kdf, protectedUserKey: key, encryptedPrivateKey: account.encryptedPrivateKey });
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    // A lock meanwhile closed the worker ("locked"): not a wrong PIN, so it must not count toward the cap.
    assertEpoch(epoch);
    // Like the official clients: a few wrong PINs end the session instead of allowing a slow brute force.
    if (p.attempts + 1 >= PIN_MAX_ATTEMPTS) {
      await logout();
      throw new UserError("wrongPassword", msg("errTooManyWrongPinsYou"));
    }
    // Counted across a lock (one would otherwise reset the cap), never into the session of a later login.
    assertOwner(owner);
    await updateSession({ pin: { ...p, attempts: p.attempts + 1 } });
    // PIN-only: the session count goes with a browser restart, so the cap would reset with it.
    if (account.pinKey) await setLocal("account", { ...account, pinAttempts: p.attempts + 1 });
    throw new UserError("wrongPassword", msg("errWrongPin"));
  }
  await afterUnlock(account, epoch); // also resets the wrong-PIN count
}

type WireKdf = { kdfType: 0 | 1; iterations: number; memory?: number; parallelism?: number };

/**
 * Another client changed the KDF: Vaultwarden keeps the sessions and pushes a logout, which this may have missed. The
 * stored KDF then makes a master password hash the server refuses, so end the session as that push would.
 */
export async function endIfKdfChanged(owner: number, wire: WireKdf | undefined): Promise<void> {
  const account = await getLocal("account");
  if (!wire || !account || owner !== ownerEpoch()) return;
  const kdf = { type: wire.kdfType, iterations: wire.iterations, memory: wire.memory ?? 0, parallelism: wire.parallelism ?? 0 };
  if (sameKdf(account.kdf, kdf)) return;
  await logout();
  throw new UserError("sessionExpired", msg("errYourSessionExpiredPleaseLog"));
}

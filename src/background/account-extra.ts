// Additional login and unlock methods: Log in with device, Biometrics (PRF), Passkey login, and SSO (OIDC).
import type { LoginRequest, PasskeyAssertion, PasskeyAttestation } from "../shared/messages.ts";
import { asObject } from "../shared/validate.ts";
import { b64u } from "../shared/url.ts";
import {
  accountKeysOf,
  addLoginPasskey,
  answerAuthRequest,
  authorizationCodeToken,
  authRequestStatus,
  createAuthRequest,
  getAuthRequest,
  jwtClaim,
  jwtSubject,
  type LoginPasskeyInfo,
  loginPasskeyCreateOptions,
  loginPasskeys,
  type PasskeyKeySet,
  passkeyLoginOptions,
  type PasskeyOptions,
  passkeyToken,
  pendingAuthRequests,
  prelogin,
  removeLoginPasskey,
  ssoPrevalidate,
  type TokenResponse,
  toTokens,
  TwoFactorRequired,
} from "../transport/auth.ts";
import { ApiError, NetworkError } from "../transport/http.ts";
import { CoreError, coreCall } from "./core.ts";
import { UserError, msg } from "./errors.ts";
import { assertEpoch, assertOwner, lockEpoch, lockNow, newOwner, ownerEpoch } from "./lock.ts";
import { readPrivate, updatePrivate } from "./private.ts";
import { getDeviceId, getLocal, getSession, removeLocal, setLocal, updateSession } from "./store.ts";
import {
  afterUnlock,
  auth,
  cancelTwoFactor,
  checkEpoch,
  completeLogin,
  dropCache,
  guardKdf,
  kdfFromToken,
  loginLock,
  mapLoginError,
  type Opener,
  passwordLogin,
  PENDING_ALARM,
  PENDING_TTL_MS,
  requireServer,
  SSO_SCRIPT,
  storeRefreshToken,
  withPasswordHash,
} from "./account-core.ts";

// ---------- Log in with device (Bitwarden auth requests) ----------

/** Vaultwarden only grants a token within 5 minutes of the request. */
const DEVICE_LOGIN_TTL_MS = 5 * 60_000;

export async function startDeviceLogin(rawEmail: string): Promise<void> {
  const before = lockEpoch();
  const base = await requireServer();
  const email = rawEmail.trim().toLowerCase();
  if (!email) throw new UserError("invalid", msg("errEnterYourEmailAddress"));
  const epoch = await loginLock(before);
  const { publicKey, fingerprint } = await coreCall<{ publicKey: string; fingerprint: string }>({ op: "authRequestCreate", email });
  const accessCode = b64u(crypto.getRandomValues(new Uint8Array(24)));
  const r = await createAuthRequest(base, { email, publicKey, deviceId: await getDeviceId(), accessCode }).catch((e: unknown) => {
    // Vaultwarden refuses an unknown account and a device id it has never seen log in to that account (both 400).
    if (e instanceof ApiError && e.status === 400) throw new UserError("badCredentials", msg("errLogInWithDeviceWorks"));
    throw e;
  });
  const expiresAt = Date.now() + DEVICE_LOGIN_TTL_MS;
  // A lock meanwhile dropped the request's key: no request to wait for.
  await checkEpoch(epoch, () => updateSession({ deviceLogin: { email, id: r.id, accessCode, fingerprint, expiresAt }, ssoError: undefined }));
  await chrome.alarms.create(PENDING_ALARM, { when: expiresAt });
}

/** Polled by the popup: finishes the login once another device approved the request. */
export async function checkDeviceLogin(): Promise<void> {
  const epoch = lockEpoch();
  const base = await requireServer();
  const { deviceLogin: d } = await getSession();
  if (!d) throw new UserError("wrongPhase", msg("errNoLoginRequestInProgress"));
  if (d.expiresAt < Date.now()) {
    await cancelTwoFactor();
    throw new UserError("sessionExpired", msg("errTheLoginRequestExpiredPlease"));
  }
  const r = await authRequestStatus(base, d.id, d.accessCode).catch(async (e: unknown) => {
    if (!(e instanceof ApiError && e.status === 400)) throw e;
    await cancelTwoFactor(); // a denied request is deleted
    throw new UserError("badCredentials", msg("errTheLoginRequestWasDenied"));
  });
  if (!r.requestApproved || !r.key) return;
  // Clients before 2023 sent the master key instead of the user key; none still in support does.
  if (r.masterPasswordHash) {
    await cancelTwoFactor();
    throw new UserError("badServer", msg("errApproveTheRequestFromAn"));
  }
  try {
    await passwordLogin({
      base, email: d.email, kdf: await prelogin(base, d.email), authHash: d.accessCode,
      via: { kind: "device", id: d.id, accessCode: d.accessCode, key: r.key }, epoch,
    });
  } catch (e) {
    // No answer: the approval still stands, and the popup's next check tries again until the request expires.
    if (e instanceof NetworkError) throw e;
    await updateSession({ deviceLogin: undefined });
    mapLoginError(e);
  }
  await updateSession({ deviceLogin: undefined });
}

/** Other devices' requests waiting for this one, with the phrase to compare. */
export async function loginRequests(): Promise<LoginRequest[]> {
  const owner = ownerEpoch();
  const account = await getLocal("account");
  if (!account) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
  const { base, token } = await auth(owner);
  const all = await pendingAuthRequests(base, token);
  const list: LoginRequest[] = [];
  for (const r of all) {
    const fingerprint = await coreCall<string>({ op: "authRequestFingerprint", email: account.email, publicKey: r.publicKey }).catch(() => undefined);
    if (fingerprint) list.push({ id: r.id, fingerprint, device: r.requestDeviceType ?? "", ip: r.requestIpAddress ?? "", createdAt: Date.parse(r.creationDate) });
  }
  // What the server still has pending is the truth; requests that came in by push but are gone drop out here.
  assertOwner(owner);
  await updateSession({ loginRequests: list.map((r) => r.id) });
  return list;
}

/**
 * Approves (wraps the user key for the requester) or denies a request. `fingerprint` is the phrase the user saw: the
 * key is wrapped only for a public key that gives that phrase, so a server cannot show one key and get another.
 */
export async function answerLoginRequest(id: string, approve: boolean, fingerprint: string): Promise<void> {
  const owner = ownerEpoch();
  const { base, token } = await auth(owner);
  let key = "";
  if (approve) {
    const account = await getLocal("account");
    const { publicKey } = await getAuthRequest(base, token, id);
    if (!account || (await coreCall<string>({ op: "authRequestFingerprint", email: account.email, publicKey })) !== fingerprint)
      throw new UserError("badServer", msg("errTheRequestChangedOnThe"));
    key = await coreCall<string>({ op: "authRequestApprove", publicKey });
  }
  const deviceId = await getDeviceId();
  // The wrapped key is this account's: it goes to its server only.
  assertOwner(owner);
  await answerAuthRequest(base, token, id, { key, deviceId, approve });
  await dropLoginRequest(id);
}

export async function dropLoginRequest(id: string): Promise<void> {
  await updateSession((s) => ({ loginRequests: (s.loginRequests ?? []).filter((x) => x !== id) }));
}

// ---------- Biometrics (WebAuthn PRF) ----------

export async function setBiometric(credentialId: string, prfSalt: string, prf: string): Promise<void> {
  const epoch = lockEpoch();
  const account = await getLocal("account");
  if (!account?.userId) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
  if (!credentialId || !prfSalt || !prf) throw new UserError("invalid", msg("errTheBiometricCredentialIsIncomplete"));
  const protectedUserKey = await coreCall<string>({ op: "prfProtect", prf });
  // A logout meanwhile removed biometric unlock: it stays removed.
  await checkEpoch(epoch, () => setLocal("biometric", { email: account.email, credentialId, prfSalt, protectedUserKey, createdAt: Date.now() }));
}

export const removeBiometric = () => removeLocal("biometric").then(() => undefined);

export async function unlockWithBiometric(prf: string): Promise<void> {
  const epoch = lockEpoch();
  const [account, bio] = await Promise.all([getLocal("account"), getLocal("biometric")]);
  if (!account || !bio || bio.email !== account.email) throw new UserError("wrongPhase", msg("errBiometricUnlockIsNotSet"));
  try {
    await coreCall({
      op: "unlockPrf", prf, protectedUserKey: bio.protectedUserKey, encryptedPrivateKey: account.encryptedPrivateKey,
    });
  } catch (e) {
    // A different authenticator/user (or a broken credential) fails the MAC: never retry silently.
    if (e instanceof CoreError) throw new UserError("badBiometric", msg("errBiometricVerificationFailedUnlockWith"));
    throw e;
  }
  await afterUnlock(account, epoch);
}

// ---------- Log in with a passkey (Vaultwarden after 1.37.5) ----------

const originHint = () => msg("errPasskeyOrigin", `chrome-extension://${chrome.runtime.id}`);

/** A 400 from the passkey routes: a wrong master password, or the server's own reason (no WebAuthn on its DOMAIN …). */
const passkeyRefused = (e: unknown): never => {
  if (e instanceof ApiError && e.status === 400)
    throw /password/i.test(e.message) ? new UserError("wrongPassword", msg("errWrongMasterPassword")) : new UserError("badServer", e.message);
  throw e;
};

/**
 * The options name the RP ID the browser signs for, and the extension may claim any host it reaches: only the
 * server's own is used, or a server could have the user sign in to another site and take that assertion.
 */
function ownRp(base: string, o: PasskeyOptions, rpId: unknown): PasskeyOptions {
  if (rpId !== new URL(base).hostname) throw new UserError("badServer", msg("errPasskeyOtherSite", typeof rpId === "string" ? rpId : ""));
  return o;
}

/** The challenge with the server it came from: the assertion goes back only to that one (passkeyLogin). */
export async function passkeyLoginStart(): Promise<PasskeyOptions & { server: string }> {
  const base = await requireServer();
  const o = await passkeyLoginOptions(base).catch((e: unknown) => {
    if (e instanceof ApiError && e.status === 404) throw new UserError("badServer", msg("errPasskeyLoginMissing"));
    throw e instanceof ApiError && e.status === 400 ? new UserError("badServer", e.message) : e;
  });
  return { ...ownRp(base, o, o.options.rpId), server: base };
}

/**
 * The `webauthn` grant with the popup's assertion. Only a passkey with a key set opens the vault (its PRF output
 * unwraps the user key); the server's tokens for one without are dropped.
 */
export async function passkeyLogin(server: string, challengeToken: string, deviceResponse: PasskeyAssertion, prf: string): Promise<void> {
  const before = lockEpoch();
  const base = await requireServer();
  if (base !== server) throw new UserError("sessionExpired", msg("errPasskeyServerChanged"));
  const epoch = await loginLock(before);
  const t = await passkeyToken(base, challengeToken, JSON.stringify(deviceResponse), await getDeviceId()).catch((e: unknown) => {
    throw e instanceof ApiError && e.status === 400 ? new UserError("badCredentials", `${e.message} ${originHint()}`) : e;
  });
  const option = t.UserDecryptionOptions?.WebAuthnPrfOption;
  if (!option) throw new UserError("badCredentials", msg("errPasskeyCannotUnlock"));
  const email = jwtClaim(t.access_token, "email")?.trim().toLowerCase();
  if (!email) throw new UserError("badServer", msg("errServerDidNotReturnAn"));
  try {
    const via: Opener = { kind: "passkey", prf, keySetPrivateKey: option.EncryptedPrivateKey, keySetUserKey: option.EncryptedUserKey };
    // The grant carries the KDF: prelogin shares the challenge's rate limit, so it is only asked when that is missing.
    await completeLogin({ base, email, kdf: kdfFromToken(t) ?? (await prelogin(base, email)), via, epoch }, t);
  } catch (e) {
    mapLoginError(e);
  }
}

export type LoginPasskeyEntry = LoginPasskeyInfo & { backupEligible?: boolean };

export async function loginPasskeyList(): Promise<LoginPasskeyEntry[]> {
  const { base, token } = await auth();
  const list = await loginPasskeys(base, token);
  const meta = (await readPrivate().catch(() => undefined))?.loginPasskeys ?? {};
  const live = new Set(list.map((p) => p.id));
  if (Object.keys(meta).some((id) => !live.has(id))) {
    void updatePrivate((d) => {
      for (const id of Object.keys(d.loginPasskeys)) if (!live.has(id)) delete d.loginPasskeys[id];
    }).catch(() => undefined);
  }
  return list.map((p) => {
    const m = Object.hasOwn(meta, p.id) ? meta[p.id] : undefined;
    return m?.backupEligible !== undefined ? { ...p, backupEligible: m.backupEligible } : p;
  });
}

/** Registration options for a new login passkey; the server wants the master password first. */
export async function loginPasskeyCreateStart(epoch: number, password: string): Promise<PasskeyOptions> {
  const { base, token, authHash } = await withPasswordHash(password);
  assertEpoch(epoch);
  const o = await loginPasskeyCreateOptions(base, token, authHash).catch(passkeyRefused);
  return ownRp(base, o, asObject(o.options.rp)?.id);
}

/** Saves the new passkey with a key set for its PRF output, so it can open the vault when it logs in. */
export async function loginPasskeyAdd(
  epoch: number,
  req: { token: string; deviceResponse: PasskeyAttestation; name: string; prf: string; backupEligible?: boolean },
): Promise<void> {
  const owner = ownerEpoch();
  const keys = await coreCall<PasskeyKeySet>({ op: "passkeyKeySet", prf: req.prf }, () => assertEpoch(epoch));
  const { base, token } = await auth(owner);
  assertEpoch(epoch);
  const created = await addLoginPasskey(base, token, { token: req.token, deviceResponse: req.deviceResponse, name: req.name, keys }).catch((e: unknown) => {
    throw e instanceof ApiError && e.status === 400 ? new UserError("badServer", `${e.message} ${originHint()}`) : e;
  });
  if (created?.id && epoch === lockEpoch()) {
    await updatePrivate((d) => {
      d.loginPasskeys[created.id] = {
        credentialId: req.deviceResponse.id,
        ...(req.backupEligible !== undefined ? { backupEligible: req.backupEligible } : {}),
      };
    }).catch(() => undefined);
  }
}

export async function loginPasskeyRemove(epoch: number, id: string, password: string): Promise<{ rpId: string; credentialId: string } | undefined> {
  const { base, token, authHash } = await withPasswordHash(password);
  assertEpoch(epoch);
  const meta = (await readPrivate().catch(() => undefined))?.loginPasskeys;
  const credentialId = meta && Object.hasOwn(meta, id) ? meta[id]?.credentialId : undefined;
  await removeLoginPasskey(base, token, id, authHash).catch(passkeyRefused);
  if (epoch === lockEpoch()) {
    await updatePrivate((d) => {
      delete d.loginPasskeys[id];
    }).catch(() => undefined);
  }
  return credentialId ? { rpId: new URL(base).hostname, credentialId } : undefined;
}

// ---------- SSO (Vaultwarden OpenID Connect) ----------

const connectorUrl = (base: string) => `${base}/sso-connector.html`;

export async function startSso(): Promise<void> {
  const base = await requireServer();
  await ssoPrevalidate(base).catch((e: unknown) => {
    if (e instanceof ApiError) throw new UserError("badServer", msg("errSsoIsNotEnabledOn"));
    throw e;
  });
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  // The suffix makes the connector page show its hand-off message instead of starting a web vault login.
  const state = `${b64u(crypto.getRandomValues(new Uint8Array(16)))}:clientId=browser`;
  await updateSession({ sso: { state, verifier, expiresAt: Date.now() + PENDING_TTL_MS }, ssoError: undefined });
  await chrome.scripting.unregisterContentScripts({ ids: [SSO_SCRIPT] }).catch(() => undefined);
  await chrome.scripting.registerContentScripts([{ id: SSO_SCRIPT, js: ["sso-callback.js"], matches: [`${connectorUrl(base)}*`], runAt: "document_start" }]);
  const q = new URLSearchParams({
    client_id: "browser", redirect_uri: connectorUrl(base), response_type: "code",
    scope: "api offline_access", state, code_challenge: challenge, code_challenge_method: "S256",
  });
  await chrome.tabs.create({ url: `${base}/identity/connect/authorize?${q}` });
}

async function exchangeSsoCode(base: string, code: string, verifier: string): Promise<TokenResponse> {
  try {
    return await authorizationCodeToken(base, code, verifier, connectorUrl(base), await getDeviceId());
  } catch (e) {
    if (e instanceof TwoFactorRequired) throw new UserError("badTwoFactor", msg("errTwoStepLoginTogetherWith"));
    mapLoginError(e);
  }
}

async function storeSsoAccount(base: string, t: TokenResponse, owner: number): Promise<void> {
  // Normalized like login(): the KDF floor is keyed by the email, and the server writes this one.
  const email = jwtClaim(t.access_token, "email")?.trim().toLowerCase();
  if (!email) throw new UserError("badServer", msg("errTheServerDidNotReturn"));
  if (!t.Key) throw new UserError("badServer", msg("errThisAccountHasNoMaster"));
  const kdf = await guardKdf(base, email, kdfFromToken(t, await prelogin(base, email)));
  const tokens = toTokens(t);
  assertOwner(owner);
  // Another account from here: whatever began for the one before is stale.
  const mine = newOwner();
  await lockNow();
  assertOwner(mine);
  const account = { email, userId: jwtSubject(t.access_token), kdf, protectedUserKey: t.Key, encryptedPrivateKey: accountKeysOf(t) };
  await dropCache(base, account);
  assertOwner(mine);
  await setLocal("account", account);
  await storeRefreshToken(tokens.refreshToken, mine);
  assertOwner(mine);
  await updateSession({ sso: undefined, pin: undefined, accessToken: tokens.accessToken, accessExpiresAt: tokens.expiresAt });
}

/**
 * `url` is the connector page URL as seen by the browser (sender.url), never a value from the page. A login or
 * logout since startSso dropped `sso` (so the state check fails); one while this runs changes the owner.
 */
export async function finishSso(url: string, tabId: number): Promise<void> {
  const owner = ownerEpoch();
  const base = await requireServer();
  if (!url.startsWith(`${connectorUrl(base)}?`)) return;
  const { sso } = await getSession();
  await chrome.scripting.unregisterContentScripts({ ids: [SSO_SCRIPT] }).catch(() => undefined);
  const params = new URL(url).searchParams;
  try {
    if (!sso || sso.expiresAt < Date.now() || params.get("state") !== sso.state)
      throw new UserError("sessionExpired", msg("errTheSsoLoginExpiredOr"));
    const code = params.get("code");
    if (!code) throw new UserError("badCredentials", msg("errTheIdentityProviderDidNot"));
    const t = await exchangeSsoCode(base, code, sso.verifier);
    await storeSsoAccount(base, t, owner);
  } catch (e) {
    await updateSession({ sso: undefined, ssoError: e instanceof Error ? e.message : String(e) });
    if (!(e instanceof UserError)) throw e;
  } finally {
    // Closed only once the outcome is stored, so a popup opened right after shows it.
    await chrome.tabs.remove(tabId).catch(() => undefined);
  }
}

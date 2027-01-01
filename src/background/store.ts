// Typed chrome.storage access. The service worker keeps no state in globals; every handler reads
// what it needs from here.
//   local   (disk):   device id, server, settings, account (encrypted keys + refresh token), 2FA remember tokens,
//                     and encrypted blobs: vault cache, generator history, alias settings, usage data (private.ts)
//   session (memory): unlock flag, access token, pending 2FA login, in-app notices. Cleared on browser restart.
import type { AccountPin } from "./account-pins.ts";
import { CLEAR_CLIPBOARD_MS } from "../shared/constants.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { enforceGeneratorPolicy, extractOrgPolicy, type OrgPolicy } from "../shared/org-policy.ts";
import { sendControls, type SendControls } from "../shared/send-access.ts";
import { asObject, asString } from "../shared/validate.ts";
import type { fullSync } from "../transport/vault.ts";
import type { HistoryEntry, KdfParams, Notice, Settings, TwoFactorChallenge } from "../shared/messages.ts";
import type { InlineContext, PendingSave } from "./inline.ts";
import type { LoginStep } from "./login-step.ts";
import type { PickedField } from "./picker.ts";
import type { QueuedSave } from "./outbox.ts";

export type PickerState =
  | { tabId: number; panel: boolean; done?: false }
  | { tabId: number; panel: boolean; done: true; field?: PickedField };

export interface Server {
  url: string;
  version: string;
  name: string;
  webVault?: string;
}

export interface Account {
  email: string;
  userId?: string;
  kdf: KdfParams;
  protectedUserKey: string;
  /** A V1 account's RSA private key (EncString), or a V2 account's signed state as JSON (auth.ts `accountKeysOf`). */
  encryptedPrivateKey?: string;
  /** Older builds: the refresh token in clear text, sealed into `refreshTokenEnc` on the next unlock. */
  refreshToken?: string;
  /** The refresh token, sealed with the user key (EncString). */
  refreshTokenEnc?: string;
  /** PIN unlock is on: the PIN, encrypted with the user key (to re-arm it after a browser restart). */
  protectedPin?: string;
  /** PIN-only mode: the PIN-wrapped user key kept on disk so a PIN also unlocks after a browser restart. */
  pinKey?: string;
  /** The KDF `pinKey` was made with; absent for keys of older builds (made with `kdf`). */
  pinKdf?: KdfParams;
  /** PIN-only mode: wrong PINs since the last unlock, kept on disk so a browser restart does not reset the cap. */
  pinAttempts?: number;
}

export type PendingOpener =
  | { kind: "password"; handle: number }
  | { kind: "device"; id: string; accessCode: string; key: string };

export type PendingLogin = {
  email: string;
  kdf: KdfParams;
  challenge: TwoFactorChallenge;
  /** epoch ms */
  expiresAt: number;
  opener: PendingOpener;
};

interface Session {
  unlocked: boolean;
  /** epoch ms the auto-lock alarm is due; a late alarm (system sleep) must not extend the unlock. */
  unlockedUntil?: number;
  accessToken?: string;
  accessExpiresAt?: number;
  /** The refresh token in memory; on disk only sealed, and with "log out" as the timeout action not at all. */
  refreshToken?: string;
  pending?: PendingLogin;
  /** clipboardDigest of the last value we copied: the timed clear leaves anything else alone. */
  clipboardHash?: string;
  /** Log in with device: our request waiting for another device. Its RSA key lives in the crypto worker. */
  deviceLogin?: { email: string; id: string; accessCode: string; fingerprint: string; expiresAt: number };
  /** Ids of other devices' login requests that came in by push and are not answered yet. */
  loginRequests?: string[];
  /** In-app notices, newest first (notices.ts): ids and server data only, never decrypted vault data. */
  notices?: Notice[];
  /** SSO login in progress: PKCE verifier and the state we sent. */
  sso?: { state: string; verifier: string; expiresAt: number };
  /** Why the last SSO or Duo login failed (shown when the popup opens next). */
  ssoError?: string;
  /** Duo prompt open in this tab, for the pending login. */
  duo?: { tabId: number; provider: number; remember: boolean };
  /** PIN unlock: the user key wrapped with the PIN key, and wrong tries so far. `kdf` absent = PIN_KDF. */
  pin?: { email: string; key: string; attempts: number; kdf?: KdfParams };
  /** An explicit fill requested while locked by shortcut or context menu resumes after unlock
   * if it comes within 2 minutes and that tab is still active and on that origin (autofill.ts resumeFill). */
  resume?: { tabId: number; origin: string; itemId?: string; at: number };
  /** Origin the inline menu's "Create account" wants a new login for; the popup it opens takes it. */
  newLogin?: string;
  /** "Pick from page" running in a tab (background/picker.ts); `done` once the user picked or cancelled. */
  picker?: PickerState;
}

/**
 * Per-tab state in storage.session, one key per tab ("inline:<tabId>", "save:<tabId>"), so writes for
 * different tabs (or the login session) never overwrite each other.
 *   inline: the field the inline menu belongs to;  save: a submitted login waiting in the save bar;
 *   filled: the login the user last had filled;  ident: a two-step sign-in's username.
 */
interface TabState {
  inline: InlineContext;
  save: PendingSave;
  /** The last login the user had Warren fill in this tab: a passkey upgrade may join it for a while (passkey.ts). */
  filled: { origin: string; itemId: string; at: number };
  /** The username a two-step sign-in's first page took (no password yet): its password page names no account. */
  ident: { origin: string; username: string; at: number };
  /** The login chosen or entered on an earlier step of a multi-step sign-in in this tab (login-step.ts). */
  step: LoginStep;
  /** What the open menu's "Use a strong password" / "Use a private username" rows show and fill, for that document (`nonce`) only. */
  suggest: { nonce: string; username: string };
  /** A guided password change opened in this tab (change-password.ts): which login, for which site, since when, and
   * the host the site's /.well-known/change-password redirect landed on. */
  change: { itemId: string; host: string; https: boolean; at: number; landed?: string };
}

export async function getTabState<K extends keyof TabState>(kind: K, tabId: number): Promise<TabState[K] | undefined> {
  const key = `${kind}:${tabId}`;
  return (await chrome.storage.session.get<Record<string, TabState[K] | undefined>>(key))[key];
}

export const setTabState = <K extends keyof TabState>(kind: K, tabId: number, value: TabState[K] | undefined) =>
  value === undefined ? chrome.storage.session.remove(`${kind}:${tabId}`) : chrome.storage.session.set({ [`${kind}:${tabId}`]: value });

/** Submitted logins waiting in a save bar, and a menu's suggested username, are secrets: they must not outlive the lock. `alsoNames`
 * (logout): the usernames two-step sign-ins took go too, which survive a lock. */
export async function clearPendingSaves(alsoNames = false): Promise<void> {
  const keys = Object.keys(await chrome.storage.session.get(null)).filter((k) =>
    k.startsWith("save:") || k.startsWith("suggest:") || (alsoNames && (k.startsWith("ident:") || k.startsWith("step:"))),
  );
  await chrome.storage.session.remove(keys);
}

export const clearTabState = (tabId: number) => chrome.storage.session.remove([`inline:${tabId}`, `save:${tabId}`, `filled:${tabId}`, `ident:${tabId}`, `step:${tabId}`, `suggest:${tabId}`, `change:${tabId}`]);

/** Biometric unlock: the user key wrapped with a key derived from the authenticator's PRF output. */
export interface Biometric {
  email: string;
  /** base64url credential id (WebAuthn) */
  credentialId: string;
  /** base64url PRF salt used at setup */
  prfSalt: string;
  /** EncString wrapped with the PRF-derived key */
  protectedUserKey: string;
  /** epoch ms */
  createdAt: number;
}

/** /api/sync data exactly as the server sent it (encrypted). */
export interface VaultCache {
  /** server revision date, ms */
  revision: number;
  ciphers: unknown[];
  folders: unknown[];
  /** Absent in caches written before Phase 4. */
  sends?: unknown[];
  orgKeys: Record<string, string>;
  /** Absent in caches written before collections were shown. */
  collections?: unknown[];
  orgs?: { id: string; name: string }[];
  sendControls?: SendControls;
  orgPolicy?: OrgPolicy;
  /** User and non-excluded global equivalent domain groups from /api/sync. */
  equivalentDomains?: string[][];
}

const MAX_EQUIV_GROUPS = 500;
const MAX_EQUIV_MEMBERS = 256;
const isWebDomainEntry = (raw: string): boolean => !raw.includes("://") || /^https?:\/\//i.test(raw);

function normalizeEquivGroup(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw?.length) return undefined;
  const clean = [
    ...new Set(raw.map((d) => d.trim().toLowerCase().replace(/\.$/, "")).filter((d) => Boolean(d) && isWebDomainEntry(d))),
  ].slice(0, MAX_EQUIV_MEMBERS);
  return clean.length >= 2 ? clean : undefined;
}

export function extractEquivalentDomains(domains: Awaited<ReturnType<typeof fullSync>>["domains"]): string[][] {
  if (!domains) return [];
  const raw: (readonly string[] | undefined)[] = [
    ...(domains.equivalentDomains ?? []),
    ...(domains.globalEquivalentDomains ?? []).filter((g) => !g.excluded).map((g) => g.domains),
  ];
  const out: string[][] = [];
  for (const g of raw) {
    const clean = normalizeEquivGroup(g);
    if (clean) out.push(clean);
    if (out.length >= MAX_EQUIV_GROUPS) break;
  }
  return out;
}

export function vaultCache(r: Awaited<ReturnType<typeof fullSync>>, revision: number): VaultCache {
  const memberships = r.profile.organizations ?? [];
  const orgKeys = Object.fromEntries(memberships.flatMap((o) => (o.key ? [[o.id, o.key]] : [])));
  const orgs = memberships.map((o) => ({ id: o.id, name: o.name ?? "" }));
  const next: VaultCache = { revision, ciphers: r.ciphers, folders: r.folders, sends: r.sends ?? [], orgKeys, collections: r.collections ?? [], orgs };
  const policies = r.policiesNew?.length ? r.policiesNew : r.policies;
  if (policies?.length) {
    next.sendControls = sendControls(policies, memberships);
    const orgPolicy = extractOrgPolicy(policies, memberships);
    if (orgPolicy) next.orgPolicy = orgPolicy;
  }
  const equivalentDomains = extractEquivalentDomains(r.domains);
  if (equivalentDomains.length) next.equivalentDomains = equivalentDomains;
  return next;
}

type StoredSettings = Partial<Omit<Settings, "neverSave" | "blocked" | "clearClipboardDelay">> & {
  passkeys?: boolean;
  clearClipboardDelay?: Settings["clearClipboardDelay"] | "tenSeconds" | "twentySeconds";
};

interface LocalSchema {
  vault: VaultCache;
  /** Saves made while the server could not be reached, already encrypted and shown in `vault` (outbox.ts). */
  outbox: QueuedSave[];
  /** Whose saves `outbox` holds (account-core.ts outboxOwnerOf): it outlives a logout the user did not choose. */
  outboxOwner: string;
  /** The server's id of each item made offline and sent since, by the id made up for it (vault.ts sentAs). */
  outboxIds: Record<string, string>;
  /** `vault.orgPolicy` on its own: read on every popup request (auto-lock), so never through the whole vault. */
  orgPolicy: OrgPolicy;
  /** When the last sync finished (epoch ms), kept apart so a sync that finds nothing new does not rewrite the vault. */
  syncedAt: number;
  deviceId: string;
  server: Server;
  settings: StoredSettings;
  account: Account;
  /** SHA-256 hex of `<serverUrl>|<email>` -> TwoFactorToken returned when "remember me" was ticked. Never replayed to
   * another server: the token is only valid for the server that issued it. */
  rememberTokens: Record<string, string>;
  /** SHA-256 hex of `kdf|<serverUrl>|<email>` -> the strongest KDF that account used here (see guardKdf). Kept after
   * logout, like rememberTokens: a downgrade attack comes at the next login. */
  kdfFloors: Record<string, KdfParams>;
  accountPins: Record<string, AccountPin>;
  /** Copied generator values, encrypted with the user key, newest first. */
  genHistory: HistoryEntry[];
  /** Forwarded email alias settings per service (API tokens), as JSON encrypted with the user key. */
  aliasSettings: string;
  /** Usage data (never-save hosts, last fills and opens, generator address), encrypted: see private.ts. */
  private: string;
  /** The custom passphrase word list, newline-separated, encrypted with the user key. */
  wordlist: string;
  /** The phishing list as sorted 64-bit host hashes, base64 (background/phishing.ts); public data. */
  phishList: { at: number; data: string };
  /** Biometric unlock, when set up (removed on logout). */
  biometric: Biometric;
}

interface SessionSchema {
  session: Session;
}

export async function getLocal<K extends keyof LocalSchema>(key: K): Promise<LocalSchema[K] | undefined> {
  return (await chrome.storage.local.get<Partial<LocalSchema>>(key))[key];
}

export const setLocal = <K extends keyof LocalSchema>(key: K, value: LocalSchema[K]) =>
  chrome.storage.local.set({ [key]: value });

export const removeLocal = (...keys: (keyof LocalSchema)[]) => chrome.storage.local.remove(keys);

const readSession = async (): Promise<Session> =>
  (await chrome.storage.session.get<Partial<SessionSchema>>("session")).session ?? { unlocked: false };

export async function getSession(): Promise<Session> {
  const s = await readSession();
  return s.unlocked && s.unlockedUntil !== undefined && Date.now() >= s.unlockedUntil ? { ...s, unlocked: false } : s;
}

/** Writes run one at a time: a read-then-write that overlaps a lock would put `unlocked: true` back. */
let sessionWrites: Promise<unknown> = Promise.resolve();

/** `patch` may be a function of the current session, for a read-then-write that must not lose a concurrent one. */
export function updateSession(change: Partial<Session> | ((cur: Session) => Partial<Session>)): Promise<Session> {
  const write = async () => {
    const cur = await readSession();
    const patch = typeof change === "function" ? change(cur) : change;
    const next: Session = { ...cur, ...patch };
    const entries: [string, unknown][] = Object.entries(patch);
    for (const [k, v] of entries) if (v === undefined) Reflect.deleteProperty(next, k);
    await chrome.storage.session.set({ session: next });
    return next;
  };
  const result = sessionWrites.then(write, write);
  sessionWrites = result;
  return result;
}

export async function getSettings(): Promise<Settings> {
  // Older builds stored a `passkeys` toggle; passkeys are always on now, so drop it.
  const { passkeys: _ignored, clearClipboardDelay, ...rest } = (await getLocal("settings")) ?? {};
  // Older builds offered 10 and 20 s, which chrome.alarms always rounded up to its 30 s minimum.
  const migrated = clearClipboardDelay === "tenSeconds" || clearClipboardDelay === "twentySeconds" ? "thirtySeconds" : clearClipboardDelay;
  const delay = migrated && migrated in CLEAR_CLIPBOARD_MS ? migrated : undefined;
  return {
    ...DEFAULT_SETTINGS,
    ...rest,
    ...(delay ? { clearClipboardDelay: delay } : {}),
    neverSave: [],
    blocked: [],
  };
}

/** Settings writes run one at a time: two quick toggles must not both start from the same old settings. */
let settingsWrites: Promise<unknown> = Promise.resolve();

export function updateSettings(change: (s: Settings) => Partial<Settings>): Promise<void> {
  const write = async () => {
    const current = await getSettings();
    const { neverSave: _, blocked: _b, ...next } = { ...current, ...change(current) };
    // A failed preference write must not forget devices. Both changes go in one storage operation.
    const forget = next.limitSignInStorage && !current.limitSignInStorage;
    await chrome.storage.local.set({ settings: next, ...(forget ? { rememberTokens: {} } : {}) });
  };
  const result = settingsWrites.then(write, write);
  settingsWrites = result.catch(() => undefined);
  return result;
}

export async function effectiveTimeoutAction(): Promise<"lock" | "logout"> {
  const [settings, policy] = await Promise.all([getSettings(), getLocal("orgPolicy")]);
  return settings.timeoutAction === "logout" || policy?.timeoutAction === "logout" ? "logout" : "lock";
}

export async function applyOrgGenPolicy(options: Record<string, unknown>, forcePassword = false): Promise<Record<string, unknown>> {
  const base = forcePassword && options.type !== "passphrase" ? { ...options, type: "password" } : options;
  return enforceGeneratorPolicy(base, (await getLocal("orgPolicy"))?.generator);
}

/** Reads an enterprise/MDM-preconfigured server URL from `chrome.storage.managed` when available. */
export async function getManagedServerUrl(): Promise<string | undefined> {
  const managed: unknown = Reflect.get(chrome.storage, "managed");
  if (!managed || typeof managed !== "object" || !("get" in managed)) return undefined;
  const raw = await chrome.storage.managed.get(["environment", "serverUrl"]).catch(() => undefined);
  const rec = asObject(raw);
  const url = asString(asObject(rec?.environment)?.base) || asString(rec?.serverUrl);
  return url.trim() || undefined;
}

export async function getDeviceId(): Promise<string> {
  let id = await getLocal("deviceId");
  if (!id) {
    id = crypto.randomUUID();
    await setLocal("deviceId", id);
  }
  return id;
}

/** Content scripts must never read our storage. session is TRUSTED_CONTEXTS by default; local is not. */
export async function restrictStorageAccess(): Promise<void> {
  // Both, independently: a failure on one area must not skip the other, and is never silent.
  const areas = [chrome.storage.local, chrome.storage.session];
  const results = await Promise.allSettled(areas.map((a) => a.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })));
  for (const r of results) if (r.status === "rejected") console.error("storage access level not restricted", r.reason);
}

/**
 * Turns Chrome's own password saving and address/card autofill off (or hands them back), like the
 * official "make Bitwarden the default password manager". Needs the optional "privacy" permission,
 * which the popup requests in the click.
 */
export async function setDefaultManager(enabled: boolean): Promise<void> {
  const hasPrivacy = await chrome.permissions.contains({ permissions: ["privacy"] });
  if (enabled && !hasPrivacy)
    throw new Error("Permission to change Chrome's password settings was not granted");
  if (hasPrivacy) {
    const prefs = [chrome.privacy.services.passwordSavingEnabled, chrome.privacy.services.autofillAddressEnabled, chrome.privacy.services.autofillCreditCardEnabled];
    // Some browsers (or policies, or another extension) own these; leave those alone.
    for (const p of prefs) if ((await p.get({})).levelOfControl.endsWith("by_this_extension")) await (enabled ? p.set({ value: false }) : p.clear({}));
  }
  if (!enabled) await chrome.permissions.remove({ permissions: ["privacy"] }).catch(() => undefined);
  await updateSettings(() => ({ defaultManager: enabled }));
}

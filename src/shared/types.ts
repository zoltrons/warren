// Shared domain types & strict discriminated unions for state, vault summaries, passkeys, and inline UI.
import type { ClearClipboardDelay, EXPORT_FORMATS } from "./constants.ts";
import type { LookalikeWarning } from "./lookalike.ts";

export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type SignupUsernames = "private" | "usual" | "off";
export type InlineMenuTrigger = "focus" | "icon";
/** `document`: bank account, driver's license, passport and SSH public key fields. */
export type FieldKind = "login" | "card" | "identity" | "document";
export type Phase = "setup" | "loggedOut" | "twoFactor" | "deviceLogin" | "locked" | "unlocked";

export interface LoginRequest { id: string; fingerprint: string; device: string; ip: string; createdAt: number; }
export interface TwoFactorChallenge { providers: number[]; emailHint?: string; webauthn?: string; duo?: { provider: number; url: string }; }

export interface Settings {
  limitSignInStorage: boolean;
  autoLockMinutes: number;
  timeoutAction: "lock" | "logout";
  lockOnSystemLock: boolean;
  inlineMenu: boolean;
  savePrompt: boolean;
  neverSave: string[];
  blocked: string[];
  defaultManager: boolean;
  /** Fill browser HTTP Basic / Digest authentication prompts (optional webRequestAuthProvider permission). */
  basicAuth: boolean;
  favicons: boolean;
  autoCopyTotp: boolean;
  defaultUriMatch: number;
  clearClipboardDelay: ClearClipboardDelay;
  autofillOnPageLoad: boolean;
  autofillOnPageLoadDefault: boolean;
  autosubmit: boolean;
  inlineMenuCards: boolean;
  inlineMenuIdentities: boolean;
  inlineMenuTrigger: InlineMenuTrigger;
  signupUsernames: SignupUsernames;
  contextMenu: boolean;
  showCardsOnTab: boolean;
  showIdentitiesOnTab: boolean;
  quickActionMenus: boolean;
  badgeCounter: boolean;
  /** Check the vault's passwords against Have I Been Pwned once a week in the background (background/watch.ts). */
  leakWatch: boolean;
  /** Warn before a site on the Phishing.Database list opens; the list is downloaded daily (background/phishing.ts). */
  phishingWarnings: boolean;
  /** Warn before a site whose name imitates one in the vault opens (unlocked only; nothing leaves the device). */
  lookalikeWarnings: boolean;
}

interface StateBase {
  serverUrl?: string;
  managedServerUrl?: string;
  serverVersion?: string;
  webVaultVersion?: string;
  syncedAt?: number;
  ssoError?: string;
  settings: Settings;
}
interface AccountState extends StateBase {
  email: string;
  weakKdf: boolean;
  pinSet: boolean;
  pinUnlock: boolean;
  biometric?: { credentialId: string; prfSalt: string };
  loginRequests?: number;
  /** In-app notices waiting (background/notices.ts). */
  notices?: number;
  /** Offline saves the server does not have yet: the user's own logout drops them. */
  unsent?: number;
}
export type State =
  | (StateBase & { phase: "setup" })
  | (StateBase & { phase: "loggedOut" })
  | (StateBase & { phase: "twoFactor"; email: string; twoFactor: TwoFactorChallenge })
  | (StateBase & { phase: "deviceLogin"; email: string; fingerprint: string })
  | (AccountState & { phase: "locked" })
  | (AccountState & { phase: "unlocked" });

export interface VaultItem {
  id: string; type: number; name: string; sub: string; uris: string[]; folderId?: string; organizationId?: string; collectionIds?: string[];
  favorite: boolean; readOnly: boolean; hasTotp: boolean; noPassword?: boolean; hasPasskey?: boolean;
  canDelete?: boolean; canRestore?: boolean;
  reused?: number; weak?: boolean; hidesPassword?: boolean; reprompt?: boolean;
  autofillOnPageLoad?: boolean; revisionDate?: number; creationDate?: number; brand?: string;
  /** When the login password last changed (unset: never since the item was created). */
  passwordDate?: number;
  /** A card past its expiry month. */
  expired?: true;
  failed?: boolean; regexOnly?: true; equivOnly?: true;
}

/**
 * The login's saved address itself matches the page. Not through a regular expression or an equivalent domain alone:
 * both come from the server unsigned, so they may tie any login to any site (SECURITY.md 10a).
 */
export const isDirect = (i: Pick<VaultItem, "regexOnly" | "equivOnly">): boolean => !i.regexOnly && !i.equivOnly;

/** What an in-app notice is about. Ids and server data only, never a decrypted name: the popup looks those up. */
export type NoticeBody =
  | { kind: "passkeyUpgraded"; itemId: string; rpId: string }
  /** The site said (Signal API) it no longer accepts a passkey of this item: the user decides whether it goes. */
  | { kind: "passkeyStale"; itemId: string; rpId: string }
  /** A change saved offline met a newer copy on the server: it was kept as this new item instead. */
  | { kind: "offlineCopy"; itemId: string }
  /** The server refused a change saved offline: the item stays as the server has it. */
  | { kind: "offlineRefused"; itemId: string }
  | { kind: "exposed"; itemIds: string[] }
  /** The server sent another key for this organization (its name): the first one stays in use. */
  | { kind: "orgKeyChanged"; org: string }
  | { kind: "emergency"; who: string; waitDays: number };
export type Notice = NoticeBody & { id: string; at: number };

export interface PageMatches {
  tabId?: number; host?: string; origin?: string; items: VaultItem[];
  lookalike?: LookalikeWarning; ssoHint?: string;
}
export interface Folder { id: string; name: string; }
export interface Collection extends Folder { organizationId: string; readOnly: boolean; myItems?: true; }
export interface BreachResults { unconfigured?: true; stopped?: true; results: { email: string; names: string[] }[]; }
/** A login whose site had a breach with passwords after its password was last changed in the vault. */
export interface BreachedSite { id: string; title: string; date: string }
export interface SecurityReport { reused: string[]; weak: string[]; insecure: string[]; noTotp: string[]; prefixes: string[]; }
export interface VaultList {
  items: VaultItem[]; folders: Folder[]; trash: VaultItem[]; archive: VaultItem[];
  organizations?: Folder[]; collections?: Collection[]; syncedAt?: number;
  /** This save waits on this device for the server (outbox.ts). */
  queued?: true;
  collectionUnavailable?: true;
  opened?: Record<string, { n: number; at: number }>;
}
export interface HistoryEntry { date: number; value: string; }
export interface PasskeyCandidate { itemId: string; name: string; userName: string; credentialId: string; replaces?: boolean; stale?: boolean; }
export interface PasswordCandidate { itemId: string; name: string; userName: string; }
export interface PasskeyPrompt {
  kind: "create" | "get";
  origin: string;
  rpId: string;
  rpName?: string;
  userName?: string;
  candidates: PasskeyCandidate[];
  passwords?: PasswordCandidate[];
  others?: number;
}
export interface SendItem { id: string; type: number; name: string; link: string; deletionDate: string; hasPassword: boolean; emailVerified?: true; disabled: boolean; accessCount: number; maxAccessCount?: number; failed?: boolean; }

export type ErrorCode =
  | "invalid" | "network" | "alias" | "badServer" | "badCredentials" | "badTwoFactor" | "wrongPassword"
  | "badBiometric" | "reprompt" | "sessionExpired" | "wrongPhase" | "conflict" | "stale";
export type Response<T = State> = { ok: true; data: T } | { ok: false; error: string; code?: ErrorCode };

/** `site`: where the login was saved, when only the server says that site and this one are the same. */
export interface MenuItem { id: string; type: number; name: string; sub: string; site?: string; }
export interface MenuData {
  kind: FieldKind; locked: boolean; otp?: boolean; items: MenuItem[]; passkeys?: PasskeyCandidate[]; morePasskeys?: boolean;
  create: boolean; alias: boolean; signup: boolean; generator: boolean; quickGenerate?: true; username?: string;
  suspiciousAction?: string; ssoHint?: string;
}
export type BarInfo =
  | { kind: "locked"; host: string; username: string }
  | {
      kind: "add" | "update"; host: string; username: string;
      choices?: { id: string; name: string; sub: string }[]; generated?: true; usernames?: string[]; addUsername?: true;
      /** The typed password is a vault login's for another site (worker `passwordOwners`): phishing, or reuse. */
      reusedFrom?: { name: string; site: string };
    }
  | { kind: "card"; host: string; label: string }
  | { kind: "identity"; host: string; label: string; sub: string };

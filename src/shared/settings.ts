import { DEFAULT_AUTO_LOCK_MINUTES, URI_MATCH } from "./constants.ts";
import type { Settings } from "./types.ts";

export const DEFAULT_SETTINGS: Settings = {
  limitSignInStorage: false,
  autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES,
  timeoutAction: "lock",
  lockOnSystemLock: true,
  inlineMenu: true,
  savePrompt: true,
  defaultManager: false,
  basicAuth: false,
  favicons: false,
  autoCopyTotp: true,
  defaultUriMatch: URI_MATCH.Domain,
  clearClipboardDelay: "oneMinute",
  autofillOnPageLoad: false,
  autofillOnPageLoadDefault: true,
  autosubmit: false,
  inlineMenuCards: true,
  inlineMenuIdentities: true,
  inlineMenuTrigger: "focus",
  signupUsernames: "private",
  contextMenu: true,
  showCardsOnTab: true,
  showIdentitiesOnTab: true,
  quickActionMenus: false,
  badgeCounter: true,
  leakWatch: false,
  phishingWarnings: false,
  lookalikeWarnings: true,
  neverSave: [],
  blocked: [],
};

/** A one-time change. Preserve a stricter default and all per-item URI choices. */
export const manualFillSettings = (current: Settings) => ({
  inlineMenu: false,
  autofillOnPageLoad: false,
  autosubmit: false,
  autoCopyTotp: false,
  defaultUriMatch: current.defaultUriMatch === URI_MATCH.Never ? URI_MATCH.Never : URI_MATCH.Exact,
});

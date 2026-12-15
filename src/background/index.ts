// Service worker entry. Stateless: listeners register synchronously at top level; handlers read state from chrome.storage.
import { KDF_ARGON2ID } from "../shared/constants.ts";
import { manualFillSettings } from "../shared/settings.ts";
import {
  PASSKEY_PORT, type PageRequest, parseFrameRequest, parsePageRequest, parseRequest,
  type Request, type Response, type State,
} from "../shared/messages.ts";
import { dispatchBy } from "../shared/validate.ts";
import { getServerInfo } from "../transport/config.ts";
import { httpUrl, normalizeServerUrl } from "../shared/url.ts";
import { NetworkError } from "../transport/http.ts";
import {
  answerLoginRequest, cancelTwoFactor, checkDeviceLogin, confirmReprompt,
  duoTabUpdated, finishSso, login, loginPasskeyAdd, loginPasskeyCreateStart, loginPasskeyList,
  loginPasskeyRemove, loginRequests, logout, passkeyLogin, passkeyLoginStart, PENDING_ALARM,
  relocateRefreshToken, removeBiometric, sendTwoFactorEmail, setAfterUnlockWait, setBiometric, setPin, setSignInStorage, startDeviceLogin,
  startDuo, startSso, submitTwoFactor, unlock, unlockWithBiometric, unlockWithPin, UserError,
} from "./account.ts";
import { replyToRequest, requestMode, toError } from "./reply.ts";
import { msg } from "./errors.ts";
import { emergencyAction, emergencyConfirm, emergencyFingerprint, emergencyInvite, emergencyItem, emergencyList, emergencyTakeover, emergencyView } from "./emergency.ts";
import { clearLoginNote, ensurePush, LOGIN_REQUEST_NOTE, PUSH_ALARM, setPushQueue, syncIfStale } from "./push.ts";
import { repromptGranted } from "./reprompt.ts";
import { coreAlive, coreCall } from "./core.ts";
import { safeKdf } from "./kdf.ts";
import { AUTOLOCK_ALARM, assertEpoch, lockEpoch, lockNow, touchAutoLock } from "./lock.ts";
import {
  applyOrgGenPolicy, clearTabState, effectiveTimeoutAction, getLocal, getManagedServerUrl, getSession, getSettings, restrictStorageAccess,
  type Server, setDefaultManager, setLocal, updateSession, updateSettings,
} from "./store.ts";
import { generatorPrefs, hostOf, readPrivate, setGeneratorPrefs, setWordlist, updatePrivate, withWordlist } from "./private.ts";
import { handleFrame, handlePage, resumeSaves, showBar } from "./inline.ts";
import { ensurePasskeyScripts, onPasskeyPort, onWindowRemoved, passkeyDecision, passkeyPrompt, resumePasskeys } from "./passkey.ts";
import { startFieldPicker, takeFieldPick } from "./picker.ts";
import { omniboxOpen, omniboxSuggest } from "./omnibox.ts";
import { alertCounts, dismissNotice, NOTICE_PREFIX, openPopup } from "./notices.ts";
import { breachEmails, runWatch } from "./watch.ts";
import { continuePasswordChange, openPasskeyEnroll, startPasswordChange } from "./change-password.ts";
import { AUTOFILL_CARD_COMMAND, AUTOFILL_COMMAND, AUTOFILL_IDENTITY_COMMAND, autofillFromGesture, autofillTypeFromGesture, copyNewPassword, fillShownTab, onContextMenu, pageMatches, readPageLogin, resumeFill, updateTabUi } from "./autofill.ts";
import { registerBasicAuthEarly, setBasicAuth, syncBasicAuthListener } from "./basic-auth.ts";
import { generateAlias, getAliasSettings, saveAliasSettings } from "./alias.ts";
import {
  addAttachment, archive, deleteAttachment, deleteFolder, deleteSend, downloadAttachment, ensureLoaded,
  getSend, list as vaultList, moveToOrg, purge, readItemSecret, requireUnlocked, restore, save,
  saveFolder, saveSend, sendList, setCollections, sync, trash,
} from "./vault.ts";
import { clearClipboard, CLIPBOARD_ALARM, scheduleClipboardClear } from "./clipboard.ts";
import { exportVault, importVault } from "./vault-io.ts";
import { addGeneratorHistory, clearGeneratorHistory, generatorHistory } from "./seal.ts";

async function isSessionUnlocked(session: Awaited<ReturnType<typeof getSession>>): Promise<boolean> {
  if (!session.unlocked) return false;
  if (await coreAlive()) return true;
  await updateSession({ unlocked: false });
  return false;
}

const canPinUnlock = (account: NonNullable<Awaited<ReturnType<typeof getLocal<"account">>>>, session: Awaited<ReturnType<typeof getSession>>): boolean =>
  Boolean(account.protectedPin) && (Boolean(account.pinKey) || session.pin?.email === account.email);

async function buildAccountState(
  base: { settings: Awaited<ReturnType<typeof getSettings>>; serverUrl?: string; serverVersion?: string; syncedAt?: number; ssoError?: string },
  account: NonNullable<Awaited<ReturnType<typeof getLocal<"account">>>>,
  session: Awaited<ReturnType<typeof getSession>>,
  bio: Awaited<ReturnType<typeof getLocal<"biometric">>>,
): Promise<State> {
  const unlocked = await isSessionUnlocked(session);
  if (unlocked) Object.assign(base.settings, await readPrivate().then((d) => ({ neverSave: d.neverSave, blocked: d.blocked }), () => ({})));
  const biometric = bio?.email === account.email ? { credentialId: bio.credentialId, prfSalt: bio.prfSalt } : undefined;
  return {
    phase: unlocked ? "unlocked" : "locked", ...base, email: account.email,
    weakKdf: account.kdf.type !== KDF_ARGON2ID || !safeKdf(account.kdf),
    pinSet: Boolean(account.protectedPin), pinUnlock: canPinUnlock(account, session),
    ...(biometric ? { biometric } : {}), ...alertCounts(session),
  };
}

const serverFields = (s: Server | undefined) => (s ? { serverUrl: s.url, serverVersion: s.version, webVaultVersion: s.webVault } : {});

async function getState(): Promise<State> {
  const [server, account, session, settings, syncedAt, bio] = await Promise.all([
    getLocal("server"), getLocal("account"), getSession(), getSettings(), getLocal("syncedAt"), getLocal("biometric"),
  ]);
  const base = { settings, ...serverFields(server), syncedAt, ...(session.ssoError ? { ssoError: session.ssoError } : {}) };
  if (!server) {
    const managedServerUrl = await getManagedServerUrl();
    return { phase: "setup", ...base, ...(managedServerUrl ? { managedServerUrl } : {}) };
  }
  if (session.pending && session.pending.expiresAt > Date.now())
    return { phase: "twoFactor", ...base, email: session.pending.email, twoFactor: session.pending.challenge };
  if (session.deviceLogin && session.deviceLogin.expiresAt > Date.now())
    return { phase: "deviceLogin", ...base, email: session.deviceLogin.email, fingerprint: session.deviceLogin.fingerprint };
  if (session.pending) await cancelTwoFactor();
  if (!account) return { phase: "loggedOut", ...base };
  return buildAccountState(base, account, session, bio);
}

const redirects = (base: string) =>
  fetch(`${base}/api/config`, { redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000) }).then(
    (r) => r.type === "opaqueredirect", () => false,
  );

async function setServer(input: string): Promise<void> {
  let url: string;
  try {
    url = normalizeServerUrl(input);
  } catch (e) {
    throw new UserError("invalid", e instanceof Error ? e.message : String(e));
  }
  const info = await getServerInfo(url).catch(async (e: unknown) => {
    if (e instanceof NetworkError && (await redirects(url))) throw new UserError("badServer", msg("errThisAddressRedirectsElsewhereEnter"));
    if (e instanceof NetworkError) throw e;
    throw new UserError("badServer", msg("errThisDoesNotLookLike"));
  });
  const previous = await getLocal("server");
  if (previous && previous.url !== url) await logout();
  await setLocal("server", { url, ...info });
}

/** An extension update or a browser start may meet a server upgraded since its version was stored. */
async function refreshServerInfo(): Promise<void> {
  const server = await getLocal("server");
  if (!server) return;
  const info = await getServerInfo(server.url);
  if ((await getLocal("server"))?.url === server.url) await setLocal("server", { url: server.url, ...info });
}

const parseSettingHost = (v: string | undefined): string | undefined => {
  if (v === undefined) return undefined;
  const h = hostOf(v);
  if (!h) throw new UserError("invalid", msg("errEnterAWebsiteSuchAs"));
  return h;
};

const DIRECT_SETTING_KEYS = [
  "autoLockMinutes", "timeoutAction", "lockOnSystemLock", "inlineMenu", "savePrompt", "favicons",
  "autoCopyTotp", "defaultUriMatch", "clearClipboardDelay", "autofillOnPageLoad", "autofillOnPageLoadDefault",
  "autosubmit", "inlineMenuCards", "inlineMenuIdentities", "inlineMenuTrigger", "signupUsernames", "contextMenu",
  "showCardsOnTab", "showIdentitiesOnTab", "quickActionMenus", "badgeCounter", "leakWatch",
] as const;

async function applySettings(req: Extract<Request, { type: "setSettings" }>): Promise<void> {
  await updateSettings((cur) => {
    const next = { ...cur };
    for (const k of DIRECT_SETTING_KEYS) {
      const val = req[k];
      if (val !== undefined) Object.assign(next, { [k]: val });
    }
    return next;
  });
  if (req.timeoutAction) await relocateRefreshToken();
  if (!req.clearNeverSave && !req.removeNeverSave && !req.addNeverSave && !req.addBlocked && !req.removeBlocked) return;
  await requireUnlocked();
  const never = parseSettingHost(req.addNeverSave);
  const blocked = parseSettingHost(req.addBlocked);
  await updatePrivate((d) => {
    if (req.clearNeverSave) d.neverSave = [];
    if (req.removeNeverSave) d.neverSave = d.neverSave.filter((h) => h !== req.removeNeverSave);
    if (never) d.neverSave = [...d.neverSave.filter((h) => h !== never), never];
    if (req.removeBlocked) d.blocked = d.blocked.filter((h) => h !== req.removeBlocked);
    if (blocked) d.blocked = [...d.blocked.filter((h) => h !== blocked), blocked];
  });
}

// ---------- declarative typed request router ----------

const withUnlocked = <R>(fn: (req: R) => unknown, touch = true) => async (req: R): Promise<unknown> => {
  const epoch = lockEpoch();
  await requireUnlocked();
  if (touch) await touchAutoLock(epoch);
  assertEpoch(epoch);
  return fn(req);
};

const finishState = async (kind: "unlock" | "login" | "other", passive = false): Promise<State> => {
  const state = await getState();
  if (state.phase === "unlocked") {
    if (kind === "unlock") void resumeFill().then(resumeSaves).then(resumePasskeys).catch((e: unknown) => console.warn("after unlock", e));
    else if (kind === "login") void resumePasskeys().catch((e: unknown) => console.warn("after login passkeys", e));
    if (!passive) await touchAutoLock();
  }
  if (state.phase === "unlocked" || state.phase === "locked") void ensurePush().catch(() => undefined);
  return state;
};

const stateOp = <R>(fn: (req: R) => Promise<unknown>, kind: "unlock" | "login" | "other" = "other") => async (req: R): Promise<State> => {
  await fn(req);
  return finishState(kind);
};

const unlockedStateOp = <R>(fn: (req: R) => Promise<unknown>) => stateOp(withUnlocked(fn, false));

const loginPasskeyWrite = <R>(fn: (epoch: number, req: R) => Promise<unknown>) => async (req: R): Promise<unknown> => {
  const epoch = lockEpoch();
  await requireUnlocked();
  await touchAutoLock();
  await fn(epoch, req);
  return loginPasskeyList().catch(() => null);
};

const routes: { [K in Request["type"]]: (req: Extract<Request, { type: K }>) => Promise<unknown> } = {
  getState: (r) => finishState("other", r.passive === true),
  setServer: stateOp((r) => setServer(r.url)),
  login: stateOp((r) => login(r.email, r.password), "login"),
  twoFactorSubmit: stateOp((r) => submitTwoFactor(r.provider, r.token, r.remember), "login"),
  twoFactorDuo: stateOp((r) => startDuo(r.remember)),
  twoFactorSendEmail: stateOp(() => sendTwoFactorEmail()),
  twoFactorCancel: stateOp(() => cancelTwoFactor()),
  ssoStart: stateOp(() => startSso()),
  deviceLogin: stateOp((r) => startDeviceLogin(r.email)),
  deviceLoginCheck: stateOp(() => checkDeviceLogin(), "login"),
  passkeyLoginStart: () => passkeyLoginStart(),
  passkeyLogin: stateOp((r) => passkeyLogin(r.server, r.token, r.deviceResponse, r.prf), "login"),
  unlock: stateOp((r) => unlock(r.password), "unlock"),
  unlockPin: stateOp((r) => unlockWithPin(r.pin), "unlock"),
  unlockBiometric: stateOp((r) => unlockWithBiometric(r.prf), "unlock"),
  setBiometric: unlockedStateOp((r) => setBiometric(r.credentialId, r.prfSalt, r.prf)),
  removeBiometric: unlockedStateOp(() => removeBiometric()),
  setSignInStorage: unlockedStateOp((r) => setSignInStorage(r.limited)),
  applyManualFill: unlockedStateOp(() => updateSettings(manualFillSettings)),
  setPin: unlockedStateOp((r) => setPin(r.pin, r.pinOnly)),
  confirmReprompt: unlockedStateOp((r) => confirmReprompt(r.id, r.password)),
  repromptGranted: withUnlocked((r) => repromptGranted(r.id), false),
  lock: stateOp(() => lockNow()),
  logout: stateOp(() => logout()),
  setSettings: stateOp((r) => applySettings(r)),
  setDefaultManager: stateOp((r) => setDefaultManager(r.enabled)),
  setBasicAuth: stateOp((r) => setBasicAuth(r.enabled)),
  passkeyPrompt: (r) => Promise.resolve(passkeyPrompt(r.id)),
  passkeyDecision: (r) => passkeyDecision(r.id, r.action, r.itemId, r.credentialId, r.replace === true),
  clipboardCopied: (r) => scheduleClipboardClear(r.hash).then(() => null),
  takeNewLogin: async () => { const { newLogin } = await getSession(); if (newLogin) await updateSession({ newLogin: undefined }); return newLogin ?? null; },
  vaultList: async (r) => { await requireUnlocked(); if (!r.passive) await touchAutoLock(); return vaultList(); },
  sync: withUnlocked(async (r) => { const changed = await sync(r.force); if (changed) void resumePasskeys().catch(() => undefined); return changed ? vaultList() : null; }),
  startPasswordChange: withUnlocked((r) => startPasswordChange(r.id)),
  passkeyEnroll: withUnlocked((r) => openPasskeyEnroll(r.id)),
  getItem: withUnlocked((r) => readItemSecret("getCipher", r.id)),
  totp: withUnlocked((r) => readItemSecret("totp", r.id), false),
  saveItem: withUnlocked((r) => save(r.item, r.collectionIds)),
  moveToOrg: withUnlocked((r) => moveToOrg(r.id, r.organizationId, r.collectionIds)),
  setCollections: withUnlocked((r) => setCollections(r.id, r.collectionIds)),
  deleteItem: withUnlocked((r) => trash(r.id)),
  restoreItem: withUnlocked((r) => restore(r.id)),
  archiveItem: withUnlocked((r) => archive(r.id, true)),
  unarchiveItem: withUnlocked((r) => archive(r.id, false)),
  purgeItem: withUnlocked((r) => purge(r.id)),
  securityReport: withUnlocked(() => coreCall({ op: "securityReport" })),
  breachEmails: withUnlocked((r) => breachEmails(r.emails)),
  exposedRange: withUnlocked((r) => coreCall({ op: "exposedRange", prefix: r.prefix, body: r.body })),
  breachedSites: withUnlocked((r) => coreCall({ op: "breachedSites", breaches: r.breaches })),
  downloadAttachment: withUnlocked((r) => downloadAttachment(r.cipherId, r.attachmentId)),
  addAttachment: withUnlocked((r) => addAttachment(r.cipherId, r.file)),
  deleteAttachment: withUnlocked((r) => deleteAttachment(r.cipherId, r.attachmentId)),
  exportVault: withUnlocked((r) => exportVault(r.password, r.format, r.filePassword)),
  importVault: withUnlocked((r) => importVault(r.text, r.password)),
  saveFolder: withUnlocked((r) => saveFolder(r.name, r.id)),
  deleteFolder: withUnlocked((r) => deleteFolder(r.id)),
  generate: withUnlocked(async (r) => coreCall({ op: "generate", options: await withWordlist(await applyOrgGenPolicy(r.options)) })),
  aliasSettings: withUnlocked((r) => getAliasSettings(r.vendor)),
  setAliasSettings: withUnlocked((r) => saveAliasSettings(r.settings)),
  generateAlias: withUnlocked((r) => generateAlias(r.vendor)),
  generatorHistory: withUnlocked(() => generatorHistory()),
  generatorHistoryAdd: withUnlocked((r) => addGeneratorHistory(r.value)),
  generatorHistoryClear: withUnlocked(() => clearGeneratorHistory()),
  itemOpened: withUnlocked((r) => updatePrivate((d) => (d.opened[r.id] = { n: (d.opened[r.id]?.n ?? 0) + 1, at: Date.now() })).then(() => null)),
  clearOpened: withUnlocked(() => updatePrivate((d) => (d.opened = {})).then(() => null)),
  generatorPrefs: withUnlocked(() => generatorPrefs()),
  setGeneratorPrefs: withUnlocked((r) => setGeneratorPrefs(r)),
  setWordlist: withUnlocked((r) => setWordlist(r.text)),
  sendList: withUnlocked(() => sendList()),
  getSend: withUnlocked((r) => getSend(r.id)),
  saveSend: withUnlocked((r) => saveSend(r.send, r.file, r)),
  deleteSend: withUnlocked((r) => deleteSend(r.id)),
  startFieldPicker: withUnlocked((r) => startFieldPicker(r.draft, r.panel)),
  takeFieldPick: withUnlocked(() => takeFieldPick(), false),
  stashDraft: async (r) => { const e = lockEpoch(); await requireUnlocked(); await touchAutoLock(e); await coreCall({ op: "stashDraft", draft: r.draft }, () => assertEpoch(e)); return null; },
  pageMatches: async (r) => { await requireUnlocked(); if (!r.passive) await touchAutoLock(); return pageMatches(); },
  fill: withUnlocked((r) => fillShownTab(r.id, r.tabId, r.origin, r.anyway)),
  readPageLogin: withUnlocked((r) => readPageLogin(r.tabId, r.origin)),
  loginPasskeys: withUnlocked(() => loginPasskeyList()),
  loginPasskeyCreateStart: async (r) => { const e = lockEpoch(); await requireUnlocked(); await touchAutoLock(); return loginPasskeyCreateStart(e, r.password); },
  loginPasskeyAdd: loginPasskeyWrite((e, r) => loginPasskeyAdd(e, r.token, r.deviceResponse, r.name, r.prf)),
  loginPasskeyRemove: loginPasskeyWrite((e, r) => loginPasskeyRemove(e, r.id, r.password)),
  loginRequests: withUnlocked(() => loginRequests(), false),
  notices: withUnlocked(async () => (await getSession()).notices ?? [], false),
  dismissNotice: withUnlocked((r) => dismissNotice(r.id), false),
  answerLoginRequest: withUnlocked(async (r) => { await answerLoginRequest(r.id, r.approve, r.fingerprint); try { return await loginRequests(); } finally { await clearLoginNote(); } }, false),
  emergencyList: withUnlocked(() => emergencyList()),
  emergencyInvite: withUnlocked((r) => emergencyInvite(r.email, r.kind, r.waitDays).then(() => null)),
  emergencyAction: withUnlocked((r) => emergencyAction(r.id, r.action).then(() => null)),
  emergencyFingerprint: withUnlocked((r) => emergencyFingerprint(r.id)),
  emergencyConfirm: withUnlocked((r) => emergencyConfirm(r.id, r.fingerprint).then(() => null)),
  emergencyView: withUnlocked((r) => emergencyView(r.id)),
  emergencyItem: withUnlocked((r) => emergencyItem(r.id, r.itemId)),
  emergencyTakeover: withUnlocked((r) => emergencyTakeover(r.id, r.password).then(() => null)),
};

const extensionPath = (url: string | undefined): string | undefined => {
  if (!url?.startsWith("chrome-extension://")) return undefined;
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
};

const UI_PATHS = new Set(["/popup.html", "/sidepanel.html"]);
const FRAME_PATHS = new Set(["/menu.html", "/bar.html"]);
const msgTypeOf = (m: unknown): unknown => (m !== null && typeof m === "object" && "type" in m ? m.type : undefined);
const hasTarget = (m: unknown): boolean => m !== null && typeof m === "object" && "target" in m && m.target !== undefined;

let queue: Promise<unknown> = Promise.resolve();
const submits = new Map<number, { req: PageRequest; sender: chrome.runtime.MessageSender }>();

function parseTabRun(raw: unknown, sender: chrome.runtime.MessageSender, tabId: number, frame: boolean): { run: () => Promise<unknown>; read: boolean } | "coalesced" {
  if (frame) {
    const req = parseFrameRequest(raw);
    return { run: () => handleFrame(req, tabId), read: req.type === "inlineList" || req.type === "barInfo" };
  }
  const req = parsePageRequest(raw);
  if (req.type !== "loginSubmitted") return { run: () => handlePage(req, sender), read: req.type === "inlineFocus" || req.type === "inlineRemote" };
  const queued = submits.has(tabId);
  submits.set(tabId, { req, sender });
  if (queued) return "coalesced";
  return {
    read: false,
    run: () => {
      const latest = submits.get(tabId);
      submits.delete(tabId);
      return latest ? handlePage(latest.req, latest.sender) : Promise.resolve(null);
    },
  };
}

function handleTabMessage(raw: unknown, sender: chrome.runtime.MessageSender, tabId: number, frame: boolean, reply: (r: Response<unknown>) => void): boolean {
  let parsed: ReturnType<typeof parseTabRun>;
  try {
    parsed = parseTabRun(raw, sender, tabId, frame);
  } catch (e) {
    reply(toError(e));
    return false;
  }
  if (parsed === "coalesced") return (reply({ ok: true, data: null }), false);
  const go = replyToRequest(parsed.run, parsed.read, reply);
  const refresh = () => (frame || msgTypeOf(raw) !== "pageLoad" ? updateTabUi() : undefined);
  if (parsed.read) void go();
  else queue = queue.then(go, go).then(refresh);
  return true;
}

function handleUiMessage(raw: unknown, reply: (r: Response<unknown>) => void): boolean {
  let req: Request;
  try {
    req = parseRequest(raw);
  } catch (e) {
    reply(toError(e));
    return false;
  }
  const mode = requestMode(req.type);
  const run = replyToRequest(() => dispatchBy("type", routes, req), mode !== "write", reply);
  if (mode === "parallel") void run();
  else if (req.type === "lock") void run().then(updateTabUi);
  else queue = queue.then(run, run).then(updateTabUi);
  return true;
}

chrome.runtime.onMessage.addListener((raw: unknown, sender, reply: (r: Response<unknown>) => void) => {
  if (sender.id !== chrome.runtime.id) return false;
  const tabId = sender.tab?.id;
  if (tabId !== undefined && sender.url && msgTypeOf(raw) === "ssoCallback") {
    const url = sender.url;
    queue = queue.then(() => finishSso(url, tabId)).then(() => resumePasskeys()).catch((e: unknown) => console.error(e));
    return false;
  }
  const path = extensionPath(sender.url) ?? "";
  const frame = FRAME_PATHS.has(path);
  if (tabId !== undefined && (frame || httpUrl(sender))) return handleTabMessage(raw, sender, tabId, frame, reply);
  if (!UI_PATHS.has(path) || hasTarget(raw)) return false;
  return handleUiMessage(raw, reply);
});

// ---------- alarms, push hub, and browser listeners ----------

const timeout = async () => {
  await ((await effectiveTimeoutAction()) === "logout" ? logout() : lockNow());
  await updateTabUi();
};

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTOLOCK_ALARM) void timeout();
  if (alarm.name === CLIPBOARD_ALARM) void clearClipboard();
  if (alarm.name === PENDING_ALARM) void cancelTwoFactor();
  if (alarm.name === PUSH_ALARM) void ensurePush().then(syncIfStale).then(runWatch).catch((e: unknown) => console.error(e));
});

setPushQueue((fn) => { queue = queue.then(fn).catch((e: unknown) => console.error(e)); });
setAfterUnlockWait(async () => { if (await getLocal("vault")) await ensureLoaded(); });

chrome.notifications.onClicked.addListener((id) => { if (id === LOGIN_REQUEST_NOTE || id.startsWith(NOTICE_PREFIX)) void openPopup(id); });
chrome.runtime.onConnect.addListener((port) => { if (port.name === PASSKEY_PORT) onPasskeyPort(port); });
chrome.windows.onRemoved.addListener(onWindowRemoved);
chrome.tabs.onRemoved.addListener((tabId) => void clearTabState(tabId));
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url) void duoTabUpdated(tabId, info.url).catch((e: unknown) => console.error(e));
  if (info.status !== "complete") return;
  queue = queue.then(() => showBar(tabId)).catch((e: unknown) => console.error(e));
  void continuePasswordChange(tabId, tab).catch((e: unknown) => console.warn("password change", e));
  if (tab.active) void updateTabUi();
});
chrome.tabs.onActivated.addListener(() => void updateTabUi());
chrome.windows.onFocusChanged.addListener((id) => { if (id !== chrome.windows.WINDOW_ID_NONE) void updateTabUi(); });
chrome.idle.onStateChanged.addListener((state) => {
  void (async () => { if (state === "locked" && (await getSettings()).lockOnSystemLock) await timeout(); })();
});
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === AUTOFILL_COMMAND) void autofillFromGesture(tab);
  if (command === AUTOFILL_CARD_COMMAND) void autofillTypeFromGesture(tab, 3).catch((e: unknown) => console.warn("autofill", e));
  if (command === AUTOFILL_IDENTITY_COMMAND) void autofillTypeFromGesture(tab, 4).catch((e: unknown) => console.warn("autofill", e));
  if (command === "new-password") void copyNewPassword().catch((e: unknown) => console.error(e));
  if (command === "lock-vault") void lockNow().then(updateTabUi, (e: unknown) => console.error(e));
});
chrome.omnibox.onInputChanged.addListener((text, suggest) => void omniboxSuggest(text, suggest).catch(() => suggest([])));
chrome.omnibox.onInputEntered.addListener((text, how) => void omniboxOpen(text, how).catch((e: unknown) => console.error(e)));
chrome.contextMenus.onClicked.addListener((info, tab) => void onContextMenu(info, tab));
const refreshServer = () => void refreshServerInfo().catch(() => undefined); // offline: keep the stored one
chrome.runtime.onInstalled.addListener(() => { void restrictStorageAccess(); void ensurePasskeyScripts(); void updateTabUi(); refreshServer(); });
declare const E2E: boolean;
if (E2E) Object.assign(globalThis, { warrenTest: { autofillFromGesture, onContextMenu } });
chrome.runtime.onStartup.addListener(() => { void restrictStorageAccess(); void ensurePasskeyScripts(); void timeout(); refreshServer(); });
registerBasicAuthEarly();
void ensurePush().catch((e: unknown) => console.error(e));
void ensurePasskeyScripts().catch((e: unknown) => console.error(e));
void syncBasicAuthListener().catch((e: unknown) => console.error(e));
void restrictStorageAccess();

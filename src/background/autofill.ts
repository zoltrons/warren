// Autofill on the active tab from the popup, Ctrl+Shift+L or the context menu.
import type { FillResult, PageLogin } from "../autofill/types.ts";
import { narrowForStep, rememberLoginStep } from "./login-step.ts";
import { rememberFill } from "./passkey.ts";
import type { LookalikeWarning } from "../shared/lookalike.ts";
import { isDirect, type PageMatches, type VaultItem, type VaultList } from "../shared/messages.ts";
import { pickPageLoadLogin } from "../shared/pageload.ts";
import { httpUrl } from "../shared/url.ts";
import { UserError } from "./account.ts";
import { msg } from "./errors.ts";
import { coreCall } from "./core.ts";
import { customFieldsOf, fillActiveField, type FillRequest, focusClickedField, fillInFrames, pageCall, pageDeadline, parsePageLogin } from "./engine.ts";
import { lockEpoch, touchAutoLock } from "./lock.ts";
import { applyOrgGenPolicy, getLocal, getSession, getSettings, updateSession } from "./store.ts";
import { REPROMPT_MESSAGE, repromptPending } from "./reprompt.ts";
import { copyToClipboard } from "./clipboard.ts";
import { ensureLoaded, isUnlocked, markUsed } from "./vault.ts";
import { addGeneratorHistory } from "./seal.ts";
import { generatorPrefs, isBlocked, readPrivate, ssoProviderFor, withWordlist } from "./private.ts";
import { saveSelection, securityAnswer } from "./recovery.ts";

const CONTEXT_MENU_ID = "warren-autofill";
export const AUTOFILL_COMMAND = "autofill-login";
export const AUTOFILL_CARD_COMMAND = "autofill-card";
export const AUTOFILL_IDENTITY_COMMAND = "autofill-identity";
const COPY_FIELD_NAME_ID = "warren-copy-field-name";
const MORE_ID = "warren-more";
const NEW_PASSWORD_ID = "warren-new-password";
const PASTE_ID = "warren-paste";
const SAVE_SELECTION_ID = "warren-save-selection";
const ANSWER_ID = "warren-security-answer";
/** A shared sign-in domain can match hundreds of logins: the menu lists these many, the popup the rest. */
const MAX_MENU_LOGINS = 20;

export async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
}

async function matches(url: URL): Promise<VaultItem[]> {
  await ensureLoaded();
  const { defaultUriMatch } = await getSettings();
  return coreCall<VaultItem[]>({ op: "matchUri", url: url.href, defaultMatch: defaultUriMatch });
}

/** Logins matching the tab, plus cards / identities when the user shows them in the tab view. */
export async function pageMatches(): Promise<PageMatches> {
  const tab = await activeTab();
  const url = httpUrl(tab);
  if (!url) return { items: [] };
  const settings = await getSettings();
  const items = await matches(url);
  // A match only through data the server sends unsigned never mutes the lookalike warning (SECURITY.md 10a).
  const hasLogin = items.some(isDirect);
  const wanted = [settings.showCardsOnTab ? 3 : 0, settings.showIdentitiesOnTab ? 4 : 0].filter(Boolean);
  if (wanted.length) items.push(...(await coreCall<VaultList>({ op: "listVault" })).items.filter((i) => wanted.includes(i.type) && !i.failed));
  const [priv, lookalike] = await Promise.all([
    readPrivate().catch(() => undefined),
    hasLogin ? Promise.resolve(null) : coreCall<LookalikeWarning | null>({ op: "checkLookalike", url: url.href }).catch(() => null),
  ]);
  const ssoHint = ssoProviderFor(priv, url.href);
  return { tabId: tab?.id, host: url.host, origin: url.origin, items, ...(lookalike ? { lookalike } : {}), ...(ssoHint ? { ssoHint } : {}) };
}

const filledIn = (res: { result: FillResult; frameId: number }[]) => res.find((r) => r.result.filled);

function pageLoadTarget(sender: chrome.runtime.MessageSender): { tabId: number; frameId: number; url: URL } | undefined {
  const tabId = sender.tab?.id;
  const frameId = sender.frameId;
  const url = httpUrl(sender);
  if (tabId === undefined || frameId === undefined || !url) return undefined;
  // A prerendered or cached document is one the user does not see.
  if (sender.documentLifecycle && sender.documentLifecycle !== "active") return undefined;
  return { tabId, frameId, url };
}

/**
 * Page-load autofill: fill the best login into the frame that reported the page. Mirrors the
 * official client: the per-item tri-state decides whether an item takes part, the last login used
 * for the site wins (else the first by name), and only empty fields are filled.
 */
export async function pageLoadFill(sender: chrome.runtime.MessageSender): Promise<FillResult> {
  const epoch = lockEpoch();
  const settings = await getSettings();
  const target = settings.autofillOnPageLoad ? pageLoadTarget(sender) : undefined;
  if (!target) return { filled: false, reason: "noFields" };
  // A gesture-free fill goes only into the site the user opened: any page can frame another site's login
  // form (made invisible from outside, where the frame's own visibility checks cannot see it).
  if (target.frameId !== 0 && target.url.origin !== httpUrl(sender.tab)?.origin) return { filled: false, reason: "noMatch" };
  if (!(await isUnlocked())) return { filled: false, reason: "locked" };
  if (await isBlocked(target.url.href, true)) return { filled: false, reason: "noMatch" };
  // Items flagged for a master-password re-prompt or matched only by unauthenticated regex/equivalent-domain lists never fill on page load.
  const pick = pickPageLoadLogin((await matches(target.url)).filter((i) => !i.reprompt && isDirect(i)), settings.autofillOnPageLoadDefault, (await readPrivate()).lastUsed);
  if (!pick) return { filled: false, reason: "noMatch" };
  const { username, password } = await coreCall<{ username: string; password: string }>({ op: "fillData", id: pick.id });
  const customFields = await customFieldsOf(pick.id);
  const [res] = await fillInFrames(target.tabId, { frameIds: [target.frameId] }, { mode: "login", origin: target.url.origin, username, password, customFields, onlyEmpty: true, epoch });
  const r = res?.result ?? { filled: false };
  if (r.filled) await closeInlineMenu(target.tabId, target.frameId);
  // Unlike the official client, no TOTP copy: nobody asked for this fill, and a code on the clipboard reaches
  // clipboard managers and synced clipboards. No touchAutoLock either: a page load is not user activity.
  return r;
}

/**
 * Runs a page fill, top frame first. A login form is often inside a (same-origin) iframe, so when the
 * top frame has nothing the fill is retried in every frame; the origin check inside refuses foreign ones.
 * A login goes password-first: an e-mail box in the top frame must not win over a real form in an iframe,
 * so the username-only step is the last resort.
 */
async function fillCardFrames(tabId: number, req: FillRequest): Promise<FillResult> {
  const all = await fillInFrames(tabId, { allFrames: true }, req);
  const hit = filledIn(all);
  if (hit) await closeInlineMenu(tabId);
  return hit?.result ?? all[0]?.result ?? { filled: false };
}

async function fillFrames(tabId: number, req: FillRequest): Promise<FillResult> {
  const strict = req.mode === "login" ? { ...req, passwordOnly: true } : req;
  const top = await fillInFrames(tabId, { frameIds: [0] }, strict);
  const hit = filledIn(top) ?? filledIn(await fillInFrames(tabId, { allFrames: true }, strict));
  if (hit) {
    await closeInlineMenu(tabId, hit.frameId);
    return hit.result;
  }
  if (req.mode !== "login") return top[0]?.result ?? { filled: false };
  const last = (await fillInFrames(tabId, { frameIds: [0] }, req))[0]?.result;
  if (last?.filled) await closeInlineMenu(tabId);
  return last ?? { filled: false };
}

/**
 * The fill focuses the fields it writes, which would open the inline menu on top of a fill the user just
 * asked for. `inlineClose` also keeps the menu quiet for a moment (content.ts). A page frozen by the fill gets a second.
 */
function closeInlineMenu(tabId: number, frameId?: number) {
  return pageDeadline(chrome.tabs.sendMessage(tabId, { type: "inlineClose" }, frameId === undefined ? {} : { frameId }), 1000).catch(() => undefined);
}

type FillTarget =
  | { kind: "none" }
  | { kind: "form"; id: string; values: Record<string, string>; isCard: boolean }
  | { kind: "login"; id: string; matched: boolean };

async function resolveFillTarget(tabId: number, url: URL, id: string | undefined, anyway: boolean): Promise<FillTarget> {
  if (!id) {
    // "Fill the first match" is a fill nobody confirmed: skip items that need a re-prompt or unauthenticated match rules.
    const direct = (await matches(url)).filter((i) => !i.reprompt && isDirect(i));
    const item = (await narrowForStep(tabId, url.href, direct))[0];
    return item ? { kind: "login", id: item.id, matched: true } : { kind: "none" };
  }
  // The "On this site" list may offer a card or identity: fill it by its own field map.
  const cipher = await coreCall<VaultItem>({ op: "cipherSummary", id }).catch(() => undefined);
  if (!cipher) return { kind: "none" };
  if (repromptPending(cipher)) throw new UserError("reprompt", REPROMPT_MESSAGE);
  if (cipher.type === 1) {
    // One that matches only through a regular expression or an equivalent domain is, for all we know, another site's: it
    // takes "Fill anyway" too. Such a fill must not count for passkey upgrades.
    const matched = (await matches(url)).some((i) => i.id === id && isDirect(i));
    return matched || anyway ? { kind: "login", id, matched } : { kind: "none" };
  }
  if ([3, 4, 5, 6, 7, 8].includes(cipher.type)) {
    return { kind: "form", id, values: await coreCall<Record<string, string>>({ op: "formValues", id }), isCard: cipher.type === 3 };
  }
  return { kind: "none" };
}

async function finishLoginFill(tabId: number, url: URL, target: { id: string; matched: boolean }, filled: { username: string; totp?: string }, epoch: number): Promise<void> {
  await markUsed(target.id);
  await rememberLoginStep(tabId, url.href, target.id, filled.username, epoch);
  if (target.matched) await rememberFill(tabId, url.origin, target.id);
  // Not onto the clipboard of a vault that locked after the fill.
  if (filled.totp && (await getSettings()).autoCopyTotp && epoch === lockEpoch()) await copyToClipboard(filled.totp);
}

/** Fills `id` (or the first match) into the tab. Only items saved for this site are filled. */
async function fillTab(tab: chrome.tabs.Tab | undefined, id?: string, anyway = false): Promise<FillResult> {
  // Before any value is read: a lock from here on stops the fill before a frame gets one (engine.ts).
  const epoch = lockEpoch();
  const url = httpUrl(tab);
  if (!url || tab?.id === undefined) throw new UserError("invalid", msg("errThisPageCannotBeFilled"));
  const target = await resolveFillTarget(tab.id, url, id, anyway);
  if (target.kind === "none") return { filled: false, reason: "noMatch" };
  if (target.kind === "form") {
    const req: FillRequest = {
      mode: "form", origin: url.origin, values: target.values, customFields: await customFieldsOf(target.id), epoch,
      ...(target.isCard ? { crossOriginCard: true } : {}),
    };
    const r = await (target.isCard ? fillCardFrames(tab.id, req) : fillFrames(tab.id, req));
    if (r.filled) await markUsed(target.id);
    return r;
  }
  const filled = await coreCall<{ username: string; password: string; totp?: string }>({ op: "fillData", id: target.id });
  const { autosubmit } = await getSettings();
  const r = await fillFrames(tab.id, {
    mode: "login", origin: url.origin, username: filled.username, password: filled.password,
    totp: filled.totp, autosubmit, customFields: await customFieldsOf(target.id), epoch,
  });
  if (r.filled) await finishLoginFill(tab.id, url, target, filled, epoch);
  return r;
}

/**
 * A fill the user picked in the popup. A login saved for another site fills only with `anyway` (the user accepted
 * the "Fill anyway" dialog for this very page), like the official client. Only into
 * the page the popup showed: a side panel stays open across tab switches and navigations, and the user chose for
 * that site. fillTab passes `origin` down, so a navigation after this check is refused in the frame too.
 */
export async function fillShownTab(id: string, tabId: number, origin: string, anyway = false): Promise<FillResult> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab?.active || httpUrl(tab)?.origin !== origin) throw new UserError("invalid", msg("errThePageChangedCheckThe"));
  return fillTab(tab, id, anyway);
}

/** Toolbar icon per state: full color when unlocked, gray when locked, faded gray when logged out. */
const actionIcon = (state: "warren" | "locked" | "loggedout") => Object.fromEntries([16, 19, 32, 38].map((s) => [s, `icons/${state}-${s}.png`]));

// Last icon set by this worker: a service worker loads `path` icons with fetch, so set it only on a change.
let shownIcon: string | undefined;

// Calls overlap (tab switch + page load); menu ids must not be created twice.
let tabUi: Promise<void> = Promise.resolve();
const ignoreError = () => {
  if (chrome.runtime.lastError) return;
};

const setBadge = (tabId: number | undefined, text: string): Promise<void> =>
  tabId === undefined ? Promise.resolve() : chrome.action.setBadgeText({ tabId, text });

function rebuildContextMenu(items: VaultItem[], unlocked: boolean): void {
  const contexts: ["editable"] = ["editable"];
  chrome.contextMenus.create({ id: CONTEXT_MENU_ID, title: chrome.i18n.getMessage("ctxAutofill"), contexts }, ignoreError);
  for (const i of items.slice(0, MAX_MENU_LOGINS))
    chrome.contextMenus.create({ id: `${CONTEXT_MENU_ID}:${i.id}`, parentId: CONTEXT_MENU_ID, title: i.sub ? `${i.name} (${i.sub})` : i.name, contexts }, ignoreError);
  if (items.length > MAX_MENU_LOGINS)
    chrome.contextMenus.create({ id: MORE_ID, parentId: CONTEXT_MENU_ID, title: chrome.i18n.getMessage("ctxMore", String(items.length - MAX_MENU_LOGINS)), contexts }, ignoreError);
  // A child turns the parent into a plain submenu, so a locked vault keeps the entry that opens the popup.
  if (!unlocked) return;
  chrome.contextMenus.create({ id: SAVE_SELECTION_ID, title: chrome.i18n.getMessage("ctxSaveSelection"), contexts: ["selection"] }, ignoreError);
  chrome.contextMenus.create({ id: ANSWER_ID, parentId: CONTEXT_MENU_ID, title: chrome.i18n.getMessage("ctxSecurityAnswer"), contexts }, ignoreError);
  chrome.contextMenus.create({ id: PASTE_ID, parentId: CONTEXT_MENU_ID, title: chrome.i18n.getMessage("ctxPaste"), contexts }, ignoreError);
  chrome.contextMenus.create({ id: NEW_PASSWORD_ID, parentId: CONTEXT_MENU_ID, title: chrome.i18n.getMessage("ctxNewPassword"), contexts }, ignoreError);
  chrome.contextMenus.create({ id: COPY_FIELD_NAME_ID, parentId: CONTEXT_MENU_ID, title: chrome.i18n.getMessage("copyCustomFieldName"), contexts }, ignoreError);
}

/** A password (or passphrase) from the user's generator settings onto the clipboard, kept in the generator history. */
export async function copyNewPassword(): Promise<void> {
  if (!(await isUnlocked())) return;
  const { options } = await generatorPrefs();
  const value = await coreCall<string>({ op: "generate", options: await withWordlist(await applyOrgGenPolicy(options, true)) });
  await addGeneratorHistory(value);
  await copyToClipboard(value);
}

async function syncActionIcon(unlocked: boolean): Promise<void> {
  let icon: "warren" | "locked" | "loggedout" = "loggedout";
  if (unlocked) icon = "warren";
  else if (await getLocal("account")) icon = "locked";
  if (icon === shownIcon) return;
  shownIcon = icon;
  // Not awaited: a stalled icon load must not hold up the badge, the menu or the request queue behind it.
  void chrome.action.setIcon({ path: actionIcon(icon) }).catch(() => (shownIcon = undefined));
  void chrome.action.setBadgeBackgroundColor({ color: "#c2113f" }); // raspberry: white count text stays readable
}

/**
 * Action badge with the number of logins for the active tab, and one context-menu entry per login
 * under "Fill with Warren", and the toolbar icon for the lock state. Locked: no badges anywhere, and the bare
 * entry opens the popup.
 */
export function updateTabUi(): Promise<void> {
  tabUi = tabUi.then(async () => {
    const tab = await activeTab();
    const url = httpUrl(tab);
    const unlocked = await isUnlocked();
    const items = unlocked && url ? await matches(url) : [];
    await chrome.contextMenus.removeAll();
    const settings = await getSettings();
    if (settings.contextMenu) rebuildContextMenu(items, unlocked);
    await syncActionIcon(unlocked);
    if (unlocked) await setBadge(tab?.id, items.length && settings.badgeCounter ? String(items.length) : "");
    else await Promise.all((await chrome.tabs.query({})).map((t) => setBadge(t.id, "")));
  }).catch((e: unknown) => console.warn("tab ui", e));
  return tabUi;
}

/** The context menu's tool entries (not a login): what each does with the tab, the clicked frame and the selection. */
const MENU_TOOLS: Record<string, (tab: chrome.tabs.Tab | undefined, frameId: number, selected: string) => Promise<unknown>> = {
  [COPY_FIELD_NAME_ID]: (tab, frameId) => copyFieldName(tab, frameId),
  [NEW_PASSWORD_ID]: () => copyNewPassword(),
  [PASTE_ID]: (tab, frameId) => pasteInto(tab, frameId),
  [ANSWER_ID]: (tab, frameId) => answerFor(tab, frameId),
  [SAVE_SELECTION_ID]: (tab, frameId, selected) => saveSelectionFrom(tab, frameId, selected),
};

/** Context menu: the parent entry fills the first match; a child entry fills that login. */
export async function onContextMenu(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) {
  if (!(await getSettings()).contextMenu) return undefined;
  const id = String(info.menuItemId);
  const tool = MENU_TOOLS[id];
  if (tool) return tool(tab, info.frameId ?? 0, info.selectionText ?? "");
  if (id === MORE_ID) return chrome.action.openPopup().catch(() => undefined);
  if (id === CONTEXT_MENU_ID) return autofillFromGesture(tab);
  if (id.startsWith(`${CONTEXT_MENU_ID}:`)) return autofillFromGesture(tab, id.slice(CONTEXT_MENU_ID.length + 1));
  return undefined;
}

/**
 * "Paste here" for forms that block pasting (a confirm-e-mail or confirm-password box): the clipboard's text is
 * written into the right-clicked field through the fill executor, with the same origin and visibility checks.
 */
async function pasteInto(tab: chrome.tabs.Tab | undefined, frameId: number) {
  const url = httpUrl(tab);
  const epoch = lockEpoch(); // a lock from here on: nothing is pasted
  if (tab?.id === undefined || !url || !(await isUnlocked())) return;
  const value = (await coreCall<string>({ op: "readClipboard" })).slice(0, 4096);
  if (value && (await focusClickedField(tab.id, frameId))) await fillActiveField(tab.id, frameId, { origin: url.origin, value, epoch, password: true });
}

async function answerFor(tab: chrome.tabs.Tab | undefined, frameId: number) {
  const url = httpUrl(tab);
  if (tab?.id === undefined || !url || !(await isUnlocked())) return;
  await securityAnswer({ id: tab.id, url }, frameId, await matches(url)).catch((e: unknown) =>
    chrome.notifications.create({ type: "basic", iconUrl: "icons/warren-128.png", title: msg("selectionNotSaved"), message: e instanceof Error ? e.message : String(e) }));
}

/** The selection with its line breaks, which the menu's selectionText turns into spaces (codes in a grid would split). */
async function selectionOf(tabId: number, frameId: number, fallback: string): Promise<string> {
  const [res] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: () => getSelection()?.toString() ?? "" }).catch(() => []);
  return typeof res?.result === "string" && res.result.trim() ? res.result : fallback;
}

async function saveSelectionFrom(tab: chrome.tabs.Tab | undefined, frameId: number, selected: string) {
  const url = httpUrl(tab);
  if (tab?.id === undefined || !url || !(await isUnlocked())) return;
  const text = await selectionOf(tab.id, frameId, selected);
  // Nothing on screen shows a context-menu action failing: a notification says why (too long a note, offline, ...).
  await saveSelection(url, text, await matches(url)).catch((e: unknown) =>
    chrome.notifications.create({ type: "basic", iconUrl: "icons/warren-128.png", title: msg("selectionNotSaved"), message: e instanceof Error ? e.message : String(e) }));
}

/** What to call a custom field for the field the user right-clicked. The frame says, the user picked it. */
async function copyFieldName(tab: chrome.tabs.Tab | undefined, frameId: number | undefined) {
  if (tab?.id === undefined) return;
  const name: unknown = await chrome.tabs.sendMessage(tab.id, { type: "clickedFieldName" }, { frameId: frameId ?? 0 }).catch(() => undefined);
  if (typeof name === "string" && name) await copyToClipboard(name.slice(0, 300));
}

/** The login typed on the page the popup showed: another one (the tab navigated, the panel lags) gives nothing. */
export async function readPageLogin(tabId: number, origin: string): Promise<PageLogin | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab?.active || !tab.url || httpUrl(tab)?.origin !== origin || tab.id === undefined)
    throw new UserError("invalid", msg("errThePageChangedCheckThe"));
  const [res] = await pageCall({ tabId: tab.id, frameIds: [0] }, "readLogin", undefined);
  const login = parsePageLogin(res?.result);
  return login && { ...login, url: tab.url }; // the browser's URL, not the page's own location.href
}

const RESUME_MS = 2 * 60_000;

/** Remembers a fill asked for while locked, for `resumeFill` after the unlock. */
async function rememberLockedFill(tab: chrome.tabs.Tab | undefined, itemId?: string): Promise<void> {
  const origin = httpUrl(tab)?.origin;
  if (tab?.id !== undefined && origin) await updateSession({ resume: { tabId: tab.id, origin, ...(itemId ? { itemId } : {}), at: Date.now() } });
}

/** After an unlock: the fill asked for while locked, into that tab if it still shows that site. */
export async function resumeFill(): Promise<void> {
  const { resume } = await getSession();
  if (!resume) return;
  await updateSession({ resume: undefined });
  if (Date.now() - resume.at > RESUME_MS) return;
  const tab = await chrome.tabs.get(resume.tabId).catch(() => undefined);
  // Only into the tab the user is looking at: one they left meanwhile is not filled unseen.
  if (!tab?.active || httpUrl(tab)?.origin !== resume.origin) return;
  await fillTab(tab, resume.itemId).catch((e: unknown) => console.warn("resume fill", e));
}

/** Keyboard shortcut / context menu: fill the first match, or open the popup (locked, or nothing to fill). */
export async function autofillFromGesture(tab: chrome.tabs.Tab | undefined, id?: string): Promise<FillResult> {
  if (!(await isUnlocked())) {
    await rememberLockedFill(tab, id);
    await chrome.action.openPopup().catch(() => undefined);
    return { filled: false, reason: "locked" };
  }
  await touchAutoLock();
  const r = await fillTab(tab, id).catch((e: unknown): FillResult => (console.warn("autofill", e), { filled: false, reason: "error" }));
  if (!r.filled) await chrome.action.openPopup().catch(() => undefined);
  return r;
}

/** Keyboard shortcut for cards (3) or identities (4): picks the most recently used non-reprompt item. */
export async function autofillTypeFromGesture(tab: chrome.tabs.Tab | undefined, type: 3 | 4): Promise<FillResult> {
  if (!(await isUnlocked())) {
    await chrome.action.openPopup().catch(() => undefined);
    return { filled: false, reason: "locked" };
  }
  await ensureLoaded();
  const { lastUsed } = await readPrivate();
  const list = (await coreCall<VaultList>({ op: "listVault" })).items.filter((i) => i.type === type && !i.failed && !i.reprompt);
  const rank = (i: VaultItem) => (lastUsed[i.id] ?? 0) || (i.favorite ? 1 : 0);
  const pick = list.toSorted((a, b) => Number(Boolean(a.expired)) - Number(Boolean(b.expired)) || rank(b) - rank(a))[0];
  return pick ? autofillFromGesture(tab, pick.id) : (await chrome.action.openPopup().catch(() => undefined), { filled: false, reason: "noMatch" });
}

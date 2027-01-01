// Inline menu and page-request entry. The content script reports focused fields and submitted logins;
// menu.html / bar.html (extension pages framed into the site) ask for data and act. Matching always
// uses the URL of the frame the field is in, as reported by the browser (sender.url).
import type { FillResult } from "../autofill/types.ts";
import { parseUri } from "../autofill/match.ts";
import { isProviderOwnHost, type SsoProvider } from "../autofill/sso-detect.ts";
import { type FieldKind, type FrameRequest, isDirect, type MenuData, type MenuItem, type PageRequest, type PasskeyCandidate, type VaultItem, type VaultList } from "../shared/messages.ts";
import { emailAt, httpUrl } from "../shared/url.ts";
import type { PasswordConstraints } from "../shared/password-rules.ts";
import { coreCall } from "./core.ts";
import { analyzeFocus, customFieldsOf, fillActiveField, fillInFrames, pageDeadline } from "./engine.ts";
import { lockEpoch, onLock, touchAutoLock } from "./lock.ts";
import { pageLoadFill } from "./autofill.ts";
import { continuePasswordChangeFromPage } from "./change-password.ts";
import { finishFieldPicker } from "./picker.ts";
import { narrowForStep, rememberLoginStep } from "./login-step.ts";
import { conditionalCandidates, openConditional, rememberFill } from "./passkey.ts";
import { getLocal, getSettings, getTabState, setTabState, updateSession } from "./store.ts";
import { generateAlias, readyAliasVendor } from "./alias.ts";
import { generatorPanel } from "./inline-generator.ts";
import { REPROMPT_MESSAGE, repromptPending } from "./reprompt.ts";
import { copyToClipboard } from "./clipboard.ts";
import { ensureLoaded, isUnlocked, markUsed, requireUnlocked } from "./vault.ts";
import { addGeneratorHistory } from "./seal.ts";
import { generatorPrefs, isBlocked, pageHost, readPrivate, ssoProviderFor, updatePrivate } from "./private.ts";
import { handleBarFrame, loginRejected, loginSubmitted, offerGeneratedSave, showBar } from "./save-bar.ts";
import { cardSubmitted, identitySubmitted } from "./save-form.ts";

export { type AddSave, type LockedSave, type PendingSave, resumeSaves, showBar, type UpdateChoice, type UpdateSave } from "./save-bar.ts";

export interface InlineContext {
  fieldId: number;
  formId?: number;
  frameId: number;
  url: string;
  /** The tab's top-frame origin, so cross-origin card iframes never receive custom fields when opened inside the iframe. */
  topOrigin?: string;
  kind: FieldKind;
  /** The secret for this menu opening, echoed by the menu frame (see PageRequest.inlineFocus). */
  nonce: string;
  /** The field is in a registration form (the engine's form_clues). */
  signup: boolean;
  /** The engine's autofillType for the focused field (used to avoid offering passkeys on OTP / new-password boxes). */
  autofillType?: string;
  /** The form's password fields: `passwordrules` and length limits, for "Use a strong password". */
  password?: PasswordConstraints;
  /** The field asks for the account: an e-mail box, or a username one (the engine's designation). */
  account?: "email" | "username";
  /** Destination host when the login form posts to another site or downgrades https to http. */
  suspiciousAction?: string;
}

/** The item types the inline menu lists on a field of each kind. */
const MENU_TYPES: Record<Exclude<FieldKind, "login">, number[]> = { card: [3], identity: [4], document: [5, 6, 7, 8] };

/** `site`: only the server's equivalent domains tie the login to this page, so the menu names its own site first. */
const pickMenuItem = ({ id, type, name, sub, uris, equivOnly }: VaultItem): MenuItem =>
  ({ id, type, name, sub, ...(equivOnly ? { site: parseUri(uris[0] ?? "")?.host ?? uris[0] } : {}) });

/** Follow-up steps of a multi-step sign-in (password or OTP) narrow to the account chosen on step 1. */
const isFollowUpStep = (ctx: InlineContext): boolean =>
  ctx.kind === "login" && !ctx.signup && (passwordBox(ctx) || ctx.autofillType === "OneTimeCode");

async function items(tabId: number, ctx: InlineContext): Promise<MenuItem[]> {
  const { kind, url, autofillType } = ctx;
  if (kind === "login") {
    await ensureLoaded();
    const { defaultUriMatch } = await getSettings();
    // The page opens this menu itself: a login it matched only through a regular expression would be a lure (VaultItem.regexOnly).
    const matched = (await coreCall<VaultItem[]>({ op: "matchUri", url, defaultMatch: defaultUriMatch })).filter((m) => !m.regexOnly && (autofillType !== "OneTimeCode" || m.hasTotp));
    return (isFollowUpStep(ctx) ? await narrowForStep(tabId, url, matched) : matched).map(pickMenuItem);
  }
  const settings = await getSettings();
  if (kind === "card" && !settings.inlineMenuCards) return [];
  if (kind === "identity" && !settings.inlineMenuIdentities) return [];
  const types = MENU_TYPES[kind];
  // The bare list, as pageMatches takes it: list() would also decrypt the usage data, which is not needed here.
  await ensureLoaded();
  return (await coreCall<VaultList>({ op: "listVault" })).items.filter((i) => types.includes(i.type) && !i.failed).map(pickMenuItem);
}

/** Short-lived snapshot built during onFocus so menu.html's immediate inlineList needs 0 extra IPCs or decrypts. */
interface MenuSnapshot {
  nonce: string;
  epoch: number;
  at: number;
  items: MenuItem[];
  passkeys: PasskeyCandidate[];
  morePasskeys: boolean;
  alias: boolean;
  naming?: Record<string, unknown>;
  ssoHint?: string;
}
const MENU_CACHE_TTL_MS = 3000;
const menuCache = new Map<number, MenuSnapshot>();
onLock(() => menuCache.clear());

/** Passkey rows belong on standard login fields, never on registration, new-password or OTP boxes. */
const allowsPasskey = (ctx: InlineContext): boolean =>
  ctx.kind === "login" && !ctx.signup && ctx.autofillType !== "OneTimeCode" && ctx.autofillType !== "NewPassword";

/** Maximum passkey rows shown directly in the inline menu (keeps menu height bounded). */
const MAX_INLINE_PASSKEYS = 5;

const slicePasskeys = (all: PasskeyCandidate[]) => ({
  passkeys: all.slice(0, MAX_INLINE_PASSKEYS),
  morePasskeys: all.length > MAX_INLINE_PASSKEYS,
});

const accountKindOf = (autofillType: string | undefined): InlineContext["account"] => {
  if (autofillType === "Email") return "email";
  if (autofillType === "Username") return "username";
  return undefined;
};

async function handleInlineFocus(req: Extract<PageRequest, { type: "inlineFocus" }>, url: string, topOrigin: string | undefined, tabId: number, frameId: number) {
  const field = await analyzeFocus(req.details, url);
  const active = req.details.fields.find((f) => f.isActive);
  if (!field.kind || !active) return { rows: 0 };
  const ctx: InlineContext = {
    fieldId: active.fieldId, formId: active.formId,
    frameId,
    url,
    ...(topOrigin ? { topOrigin } : {}),
    kind: field.kind,
    nonce: req.nonce,
    signup: field.signup,
    ...(field.autofillType ? { autofillType: field.autofillType } : {}),
    ...(field.password ? { password: field.password } : {}),
    ...(accountKindOf(field.autofillType) ? { account: accountKindOf(field.autofillType) } : {}),
    ...(field.suspiciousAction ? { suspiciousAction: field.suspiciousAction } : {}),
  };
  return { kind: field.kind, ...(await onFocus(tabId, ctx)) };
}

/**
 * Page-originated work is cheap for a page to request and expensive to run (vault scan, PSL). One focus
 * at a time per tab; while it runs, only the newest focus waits, older ones get `superseded`.
 */
const queues = new Map<string, { running: Promise<unknown>; newest: number }>();

const latestPerTab = <T>(key: string, tabId: number, fn: () => Promise<T>, superseded: T): Promise<T> => {
  const k = `${key}:${tabId}`;
  const q = queues.get(k);
  const ticket = (q?.newest ?? 0) + 1;
  const running = (q?.running ?? Promise.resolve()).then(() => (queues.get(k)?.newest === ticket ? fn() : superseded));
  const settled = running.catch(() => undefined).finally(() => {
    if (queues.get(k)?.running === settled) queues.delete(k);
  });
  queues.set(k, { running: settled, newest: ticket });
  return running;
};

async function recordSsoClick(url: string, provider: SsoProvider): Promise<null> {
  const host = pageHost(url);
  if (!host || isProviderOwnHost(host, provider) || !(await isUnlocked()) || (await isBlocked(url, true))) return null;
  await updatePrivate((d) => {
    if (!d.neverSave.includes(host)) d.ssoProviders[host] = provider;
  }).catch(() => undefined);
  return null;
}

const submitOpts = (usernames: string[] | undefined, frameId: number, topHref: string) => ({
  usernames: usernames ?? [], ...(frameId === 0 ? {} : { framedBy: topHref }),
});

function handleTabPage(req: Exclude<PageRequest, { type: "pageLoad" }>, url: string, tabUrl: URL | undefined, tabId: number, frameId: number): Promise<unknown> {
  const topHref = tabUrl?.href ?? url;
  switch (req.type) {
    case "fieldPicked": return finishFieldPicker(tabId, req).then(() => null);
    case "inlineRemote": return remoteMenu(req, tabId, frameId);
    case "inlineFocus": return latestPerTab("focus", tabId, () => handleInlineFocus(req, url, tabUrl?.origin, tabId, frameId), { rows: 0 });
    // Cards and identities submitted inside embedded payment iframes belong to the merchant tab, not the iframe URL.
    case "cardSubmitted": return cardSubmitted(tabId, topHref, req, showBar).then(() => null);
    case "identitySubmitted": return identitySubmitted(tabId, topHref, req, showBar).then(() => null);
    case "ssoClicked": return recordSsoClick(topHref, req.provider);
    case "loginSubmitted": return loginSubmitted(tabId, url, req.username, req.password, submitOpts(req.usernames, frameId, topHref)).then(() => null);
    case "loginRejected": return loginRejected(tabId, url).then(() => null);
  }
}

/** Content script: `rows` tells it how tall the menu is, 0 = do not show one; `kind` what the field is. */
export async function handlePage(req: PageRequest, sender: chrome.runtime.MessageSender): Promise<unknown> {
  // A sandboxed document: the site's address on content the site itself does not trust.
  if (sender.origin === "null") return { rows: 0 };
  if (req.type === "pageLoad") {
    const changed = await continuePasswordChangeFromPage(sender).catch((e: unknown) => (console.warn("password change", e), false));
    return changed ? { filled: true } : pageLoadFill(sender);
  }
  const url = httpUrl(sender)?.href;
  const tabId = sender.tab?.id;
  const frameId = sender.frameId;
  if (!url || tabId === undefined || frameId === undefined) return { rows: 0 };
  return handleTabPage(req, url, httpUrl(sender.tab), tabId, frameId);
}

/** Awaited so a menu is closed before a fill focuses its fields, but not for long: a frozen page never answers. */
const sendToFrame = (tabId: number, payload: Record<string, unknown>, to: number) =>
  pageDeadline(chrome.tabs.sendMessage(tabId, payload, { frameId: to }), 1000).catch(() => undefined);

const validRemoteShow = (req: Extract<PageRequest, { type: "inlineRemote" }>): req is Extract<PageRequest, { type: "inlineRemote" }> & { rect: NonNullable<typeof req.rect>; token: string; height: number } =>
  Boolean(req.rect && req.token && req.height && req.height > 0 && req.height <= 400);

/**
 * The top frame draws the menu for a child frame that is too small for it (content.ts). The nonce stays between the
 * worker and our content scripts: the page in either frame never sees it.
 */
async function remoteMenu(req: Extract<PageRequest, { type: "inlineRemote" }>, tabId: number, frameId: number): Promise<unknown> {
  const ctx = await getTabState("inline", tabId);
  if (req.op === "back") return frameId === 0 && ctx ? sendToFrame(tabId, { type: "inlineBack" }, ctx.frameId).then(() => null) : null;
  // Only the frame whose field the current menu context is for, and never the top frame itself.
  if (!ctx || frameId === 0 || ctx.frameId !== frameId) return false;
  if (req.op === "hide") return sendToFrame(tabId, { type: "inlineHide" }, 0).then(() => null);
  if (req.op === "focus") return sendToFrame(tabId, { type: "inlineMenuFocus" }, 0).then(() => null);
  if (!validRemoteShow(req)) return false;
  const { rect, height, token } = req;
  return (await pageDeadline(chrome.tabs.sendMessage(tabId, { type: "inlineShow", token, rect, height, nonce: ctx.nonce }, { frameId: 0 })).catch(() => false)) === true;
}

/** Close both frames for a remote menu. Only a fill needs to suppress its own focus events. */
async function closeMenu(tabId: number, ctx: InlineContext, quiet = true): Promise<void> {
  const message = { type: "inlineClose", quiet };
  await sendToFrame(tabId, message, ctx.frameId);
  if (ctx.frameId !== 0) await sendToFrame(tabId, message, 0);
}

/** Release this menu before async fills so a finishing fill cannot clear the next field's menu. */
async function releaseMenu(tabId: number, ctx: InlineContext): Promise<void> {
  menuCache.delete(tabId);
  await setTabState("inline", tabId, undefined);
  await closeMenu(tabId, ctx);
}

const offerCreate = (ctx: InlineContext, logins: number) => ctx.kind === "login" && ctx.autofillType !== "OneTimeCode" && (ctx.signup || !logins);
const passwordBox = (ctx: InlineContext) => ctx.autofillType === "CurrentPassword" || ctx.autofillType === "NewPassword";
const offerPanel = (ctx: InlineContext) => ctx.kind === "login" && (ctx.signup || passwordBox(ctx));
const offerQuickGenerate = (ctx: InlineContext) => ctx.kind === "login" && ctx.signup && passwordBox(ctx) && !ctx.suspiciousAction;
const offerAlias = async (ctx: InlineContext) => ctx.kind === "login" && ctx.signup && !!ctx.account && !!(await readyAliasVendor());

const hasUsernamePrerequisites = (usernameType: string, email: string, domain: string): boolean => {
  if (usernameType === "word") return true;
  if (usernameType === "catchall") return Boolean(domain.trim());
  if (usernameType === "plus" || usernameType === "subdomain") return emailAt(email.trim()) !== undefined;
  return false;
};

/**
 * "Use a private username": the username generator's own settings, for a registration form's account field when the
 * user picked private sign-up usernames. A plain word is no e-mail: an e-mail box gets a plus address of the
 * generator's e-mail instead, or no row. An alias service has its own row (offerAlias).
 */
async function privateUsername(ctx: InlineContext): Promise<Record<string, unknown> | undefined> {
  if (ctx.kind !== "login" || !ctx.signup || !ctx.account || (await getSettings()).signupUsernames !== "private") return undefined;
  const { options, email, domain } = await generatorPrefs();
  const chosen = String(options.usernameType || "word");
  const usernameType = ctx.account === "email" && chosen === "word" ? "plus" : chosen;
  // The generator's own rules, so the row onFocus counts is the row inlineList can fill.
  if (!hasUsernamePrerequisites(usernameType, email, domain)) return undefined;
  return { type: "username", usernameType, email, domain, capitalize: options.capitalize === true, includeNumber: options.includeNumber === true };
}

async function loadMenuIngredients(tabId: number, ctx: InlineContext) {
  const origin = new URL(ctx.url).origin;
  const [matched, pk, naming, alias, ssoHint] = await Promise.all([
    items(tabId, ctx),
    allowsPasskey(ctx) ? conditionalCandidates(tabId, ctx.frameId, origin).then(slicePasskeys) : Promise.resolve({ passkeys: [], morePasskeys: false }),
    privateUsername(ctx),
    offerAlias(ctx),
    ssoHintFor(ctx),
  ]);
  return { items: matched, passkeys: pk.passkeys, morePasskeys: pk.morePasskeys, alias, naming, ssoHint };
}

async function onFocus(tabId: number, ctx: InlineContext): Promise<{ rows: number; footer?: boolean; trigger?: "focus" | "icon" }> {
  const epoch = lockEpoch();
  const [settings, accountRec, unlocked] = await Promise.all([getSettings(), getLocal("account"), isUnlocked()]);
  if (!settings.inlineMenu || !accountRec) return { rows: 0 };
  await setTabState("inline", tabId, ctx);
  menuCache.delete(tabId);
  const trigger = settings.inlineMenuTrigger === "icon" ? ("icon" as const) : undefined;
  if (!unlocked) return { rows: 1, ...(trigger ? { trigger } : {}) }; // Unlock
  if (await isBlocked(ctx.url, true)) return { rows: 0 };
  // Fetch all menu ingredients in parallel and cache for menu.html's immediate inlineList call.
  const data = await loadMenuIngredients(tabId, ctx);
  if (epoch === lockEpoch()) menuCache.set(tabId, { nonce: ctx.nonce, epoch, at: Date.now(), ...data });
  const extras = [data.morePasskeys, offerCreate(ctx, data.items.length), Boolean(data.naming), data.alias].filter(Boolean).length;
  const baseRows = data.items.length + data.passkeys.length + extras;
  // Count any banner notice only when the menu actually has rows to show (avoid opening an empty menu just for a hint).
  const notices = baseRows > 0 ? Number(Boolean(ctx.suspiciousAction)) + Number(Boolean(data.ssoHint)) : 0;
  // footer: the menu's "Manage passwords" row under the list, as in Chrome's own autofill dropdown.
  return { rows: baseRows + notices, footer: true, ...(trigger ? { trigger } : {}) };
}

function freshSnapshot(tabId: number, ctx: InlineContext, epoch: number): MenuSnapshot | undefined {
  const snap = menuCache.get(tabId);
  return snap && snap.nonce === ctx.nonce && snap.epoch === epoch && Date.now() - snap.at < MENU_CACHE_TTL_MS ? snap : undefined;
}

async function ssoHintFor(ctx: InlineContext): Promise<string | undefined> {
  if (ctx.kind !== "login") return undefined;
  return ssoProviderFor(await readPrivate().catch(() => undefined), ctx.url);
}

async function handleInlineList(tabId: number, ctx: InlineContext, epoch: number): Promise<MenuData> {
  const data = freshSnapshot(tabId, ctx, epoch) ?? (await loadMenuIngredients(tabId, ctx));
  // Shown in the row, then filled by it: the user sees what the site gets, as in Chrome's dropdown.
  const username = data.naming ? await coreCall<string>({ op: "generate", options: data.naming }).catch(() => undefined) : undefined;
  if (username && epoch === lockEpoch()) await setTabState("suggest", tabId, { nonce: ctx.nonce, username });
  return {
    kind: ctx.kind, locked: false, items: data.items, otp: ctx.autofillType === "OneTimeCode",
    create: offerCreate(ctx, data.items.length), alias: data.alias, signup: ctx.signup, generator: offerPanel(ctx),
    ...(offerQuickGenerate(ctx) ? { quickGenerate: true } : {}),
    ...(data.passkeys.length ? { passkeys: data.passkeys } : {}),
    ...(data.morePasskeys ? { morePasskeys: true } : {}),
    ...(username ? { username } : {}),
    ...(ctx.suspiciousAction ? { suspiciousAction: ctx.suspiciousAction } : {}),
    ...(data.ssoHint ? { ssoHint: data.ssoHint } : {}),
  };
}

/** Fills the generated value, also into a login form's password box. */
async function handleInlineGenerate(tabId: number, ctx: InlineContext, epoch: number, password: string): Promise<FillResult> {
  if (!offerPanel(ctx)) throw new Error("not a password field");
  await touchAutoLock();
  await setTabState("suggest", tabId, undefined);
  // Kept like any generated value, so it is not lost if the page never submits.
  await addGeneratorHistory(password);
  await releaseMenu(tabId, ctx);
  const origin = new URL(ctx.url).origin;
  // The new and confirm fields of this frame's form, a login form's only one otherwise; no username, no submit.
  const [res] = await fillInFrames(tabId, { frameIds: [ctx.frameId] }, { mode: "login", inline: ctx, origin, username: "", password, passwordOnly: true, generated: true, epoch });
  // Asked now, not only on submit: a sign-up that submits in a way the page hides (or never navigates) would
  // otherwise leave the account with a password no one saved. The submit later refreshes the username.
  if (res?.result.filled) await offerGeneratedSave(tabId, ctx.frameId, ctx.url, password);
  return res?.result ?? { filled: false };
}

async function fillSignupAccount(tabId: number, ctx: InlineContext, epoch: number, value: string): Promise<FillResult> {
  await releaseMenu(tabId, ctx);
  return fillActiveField(tabId, ctx.frameId, { origin: new URL(ctx.url).origin, value, inline: ctx, epoch });
}

async function handleInlineUsername(tabId: number, ctx: InlineContext, epoch: number): Promise<FillResult> {
  const naming = await privateUsername(ctx);
  if (!naming) throw new Error("no private username is offered here");
  await touchAutoLock();
  const shown = await getTabState("suggest", tabId);
  await setTabState("suggest", tabId, undefined);
  const username = (shown?.nonce === ctx.nonce && shown.username) || (await coreCall<string>({ op: "generate", options: naming }));
  await addGeneratorHistory(username);
  return fillSignupAccount(tabId, ctx, epoch, username);
}

async function handleInlineAlias(tabId: number, ctx: InlineContext, epoch: number): Promise<FillResult> {
  const vendor = (await offerAlias(ctx)) ? await readyAliasVendor() : undefined;
  if (!vendor) throw new Error("no e-mail alias service is set up");
  await touchAutoLock();
  // The service is asked for the tab's site (generateAlias reads the active tab), never for a URL from the page.
  const alias = await generateAlias(vendor);
  return fillSignupAccount(tabId, ctx, epoch, alias);
}

/** A login matched only through the server's equivalent domains is no passkey upgrade grant (SECURITY.md 10a). */
async function rememberDirectFill(tabId: number, url: string, id: string, defaultMatch: number): Promise<void> {
  const hit = (await coreCall<VaultItem[]>({ op: "matchUri", url, defaultMatch })).find((m) => m.id === id);
  if (hit && isDirect(hit)) await rememberFill(tabId, new URL(url).origin, id);
}

async function executeInlineLoginFill(tabId: number, ctx: InlineContext, id: string, epoch: number): Promise<FillResult> {
  const origin = new URL(ctx.url).origin;
  if (ctx.autofillType === "OneTimeCode") {
    const { code } = await coreCall<{ code: string }>({ op: "totp", id });
    const [first] = await fillInFrames(tabId, { frameIds: [ctx.frameId] }, {
      mode: "otp", inline: ctx, origin, totp: code, epoch,
    });
    if (first?.result.filled) {
      await markUsed(id);
      await rememberLoginStep(tabId, ctx.url, id, undefined, epoch);
    }
    return first?.result ?? { filled: false };
  }
  const { username, password, totp } = await coreCall<{ username: string; password: string; totp?: string }>({ op: "fillData", id });
  const { autosubmit, autoCopyTotp, defaultUriMatch } = await getSettings();
  const [first] = await fillInFrames(tabId, { frameIds: [ctx.frameId] }, { mode: "login", inline: ctx, origin, username, password, totp, autosubmit, customFields: await customFieldsOf(id), epoch });
  const res = first?.result ?? { filled: false };
  if (res.filled) {
    await markUsed(id);
    await rememberLoginStep(tabId, ctx.url, id, username, epoch);
    await rememberDirectFill(tabId, ctx.url, id, defaultUriMatch);
    if (totp && autoCopyTotp && epoch === lockEpoch()) await copyToClipboard(totp);
  }
  return res;
}

async function executeInlineFormFill(tabId: number, ctx: InlineContext, id: string, epoch: number): Promise<FillResult> {
  const origin = new URL(ctx.url).origin;
  const values = await coreCall<Record<string, string>>({ op: "formValues", id });
  // A checkout often splits card fields across HTTPS payment iframes (Stripe, Adyen, Braintree) and the top frame.
  // Cross-origin frames are limited to HTTPS and `cc-*` fields only (engine.ts); identities stay in their own frame.
  const isCard = ctx.kind === "card";
  const target = isCard ? ({ allFrames: true } as const) : { frameIds: [ctx.frameId] };
  const results = await fillInFrames(tabId, target, {
    mode: "form", inline: ctx, origin, topOrigin: ctx.topOrigin ?? origin, values, customFields: await customFieldsOf(id), epoch,
    ...(isCard ? { crossOriginCard: true } : {}),
  });
  const own = results.find((r) => r.frameId === ctx.frameId)?.result;
  return own?.filled ? own : (results.find((r) => r.result.filled)?.result ?? own ?? { filled: false });
}

async function handleInlineFill(tabId: number, ctx: InlineContext, id: string, epoch: number): Promise<FillResult> {
  const available = freshSnapshot(tabId, ctx, epoch)?.items ?? (await items(tabId, ctx));
  if (!available.some((i) => i.id === id)) throw new Error("item not available here");
  // Only a pick counts as activity: a page can open the menu (and list it) on its own, in a loop.
  await touchAutoLock();
  // A flagged item needs the master password, and there is no place to ask for it inside the page:
  // send the user to the extension popup, where the unlock screen is one click away.
  if (repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id }))) {
    await chrome.action.openPopup().catch(() => undefined);
    throw new Error(REPROMPT_MESSAGE);
  }
  await releaseMenu(tabId, ctx);
  return ctx.kind === "login"
    ? executeInlineLoginFill(tabId, ctx, id, epoch)
    : executeInlineFormFill(tabId, ctx, id, epoch);
}

async function handlePanel(req: Extract<FrameRequest, { type: "inlineGenerator" | "inlineCopy" }>, ctx: InlineContext): Promise<unknown> {
  if (!offerPanel(ctx)) throw new Error("not a password field");
  await touchAutoLock();
  if (req.type === "inlineGenerator") return generatorPanel(ctx.password, req.options ?? {}, req.save === true);
  await addGeneratorHistory(req.value);
  return copyToClipboard(req.value);
}

type MenuFrameRequest = Exclude<FrameRequest, { type: "barInfo" | "barAction" | "inlineOpen" }>;

async function handleUnlockedMenu(req: MenuFrameRequest, tabId: number, ctx: InlineContext, epoch: number): Promise<unknown> {
  switch (req.type) {
    case "inlinePasskey": {
      await touchAutoLock();
      // Run openConditional before closing the menu so errors (e.g. expired request) can render inside menu.html.
      await openConditional(tabId, ctx.frameId, new URL(ctx.url).origin, req.itemId, req.credentialId);
      await releaseMenu(tabId, ctx);
      return null;
    }
    case "inlineBlock": {
      const host = pageHost(ctx.url);
      if (host) await updatePrivate((d) => (d.blocked = [...d.blocked.filter((h) => h !== host), host]));
      await releaseMenu(tabId, ctx);
      return null;
    }
    case "inlineNewLogin": {
      await touchAutoLock();
      await updateSession({ newLogin: new URL(ctx.url).origin });
      await chrome.action.openPopup().catch(() => updateSession({ newLogin: undefined }));
      return null;
    }
    case "inlineGenerate": return handleInlineGenerate(tabId, ctx, epoch, req.value);
    case "inlineGenerator":
    case "inlineCopy": return handlePanel(req, ctx);
    case "inlineUsername": return handleInlineUsername(tabId, ctx, epoch);
    case "inlineList": return handleInlineList(tabId, ctx, epoch);
    case "inlineAlias": return handleInlineAlias(tabId, ctx, epoch);
    case "inlineFill": return handleInlineFill(tabId, ctx, req.id, epoch);
  }
}

/** menu.html / bar.html, framed into the tab `sender.tab`. */
export async function handleFrame(req: FrameRequest, tabId: number): Promise<unknown> {
  // Before anything is read: a fill that a lock overtakes reaches no frame (engine.ts).
  const epoch = lockEpoch();
  if (req.type === "barInfo" || req.type === "barAction") return handleBarFrame(req, tabId);
  const ctx = await getTabState("inline", tabId);
  if (!ctx) throw new Error("no field is focused");
  // Only the menu this document opened may act: a copy of menu.html framed by the page has no nonce.
  if (req.nonce !== ctx.nonce) throw new Error("this menu is not the one opened for this page");
  if (req.type === "inlineOpen") {
    // Unlocking is not an account selection. Supersede any earlier pending shortcut as well.
    if (!(await isUnlocked())) {
      await updateSession({ resume: undefined });
      await closeMenu(tabId, ctx, false);
    }
    await chrome.action.openPopup().catch(() => undefined);
    return null;
  }
  if (req.type === "inlineList" && !(await isUnlocked()))
    return { kind: ctx.kind, locked: true, items: [], create: false, alias: false, signup: false, generator: false } satisfies MenuData;
  await requireUnlocked();
  return handleUnlockedMenu(req, tabId, ctx, epoch);
}

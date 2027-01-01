// Save/update bar: remembers submitted or generated logins per tab until saved, dismissed, expired, or locked.
import { type BarInfo, type FrameRequest, isDirect, parsePageRequest, type VaultItem } from "../shared/messages.ts";
import { coreCall } from "./core.ts";
import { UserError, msg } from "./errors.ts";
import { pageCall, parsePageLogin } from "./engine.ts";
import { lockEpoch } from "./lock.ts";
import { rememberTypedIdentifier, sameSite } from "./login-step.ts";
import { getLocal, getSettings, getTabState, setTabState } from "./store.ts";
import { REPROMPT_MESSAGE, repromptPending } from "./reprompt.ts";
import { ensureLoaded, isUnlocked, list, save, saveEncrypted } from "./vault.ts";
import { pageHost, readPrivate, updatePrivate } from "./private.ts";
import { applyFormBarSave, type CardSave, formBarInfo, type IdentitySave } from "./save-form.ts";

interface PendingSaveBase {
  url: string;
  username: string;
  password: string;
  /** Secret handed to the bar frame, so a bar the page frames itself cannot save (see showBar). */
  token: string;
  /** epoch ms */
  expiresAt: number;
}

export interface AddSave extends PendingSaveBase {
  kind: "add";
  /** From the inline generator panel: prompted as soon as it is filled, and kept longer, as no one typed it anywhere. */
  generated?: true;
  /** Add: account names the bar offers for the username (BarInfo.usernames). */
  usernames?: string[];
  /** The typed password belongs to a login for another site (BarInfo.reusedFrom). */
  reusedFrom?: { name: string; site: string };
}

export type UpdateChoice = { id: string; name: string; sub: string; revisionDate?: number };

export type UpdateSave = PendingSaveBase & {
  kind: "update";
  generated?: true;
  /** Made at a fill, before the site took the password: shown only once a submit makes it again (showBar skips it). */
  untilSubmit?: true;
} & (
  | { itemId: string; revisionDate?: number; addUsername?: true; choices?: undefined }
  | { choices: UpdateChoice[]; itemId?: undefined; addUsername?: undefined }
);

/** Submitted while Warren was locked; matched against the vault once it is unlocked (resumeSaves). */
export interface LockedSave extends PendingSaveBase {
  kind: "locked";
  usernames?: string[];
}

export type PendingSave = AddSave | UpdateSave | LockedSave | CardSave | IdentitySave;

export interface Submitted {
  /** Replayed after an unlock (resumeSaves): a lock meanwhile ends it instead of keeping the password again. */
  resumed?: boolean;
  /** Warren generated the password into this page. */
  generated?: boolean;
  /**
   * Asked at the fill, before the site took the password. Only a new login is shown then: an update waits for the
   * submit or the next page, so a password the site refuses never replaces the one that works.
   */
  beforeSubmit?: boolean;
  /** The form's other values, offered as the username (PageLogin.usernames). */
  usernames?: string[];
  /** With `beforeSubmit`: the form has an account box (PageLogin.accountBox), so no username yet means a new account. */
  accountBox?: boolean;
  /** Submitted in a frame: the page it sits in. */
  framedBy?: string;
}

const SAVE_TTL_MS = 5 * 60_000;
/** A generated password exists nowhere else but the generator history: a slow sign-up (e-mail check, captcha) keeps its prompt. */
const GENERATED_TTL_MS = 30 * 60_000;
/** Logins the update bar offers to choose from. */
const MAX_CHOICES = 10;

// A login whose password the organization hides is not the user's to change (or to compare) from a page either.
const changeable = (m: VaultItem) => !m.readOnly && !m.hidesPassword;
const passwordOf = async (m: VaultItem) => (await coreCall<{ password: string }>({ op: "fillData", id: m.id })).password;

/** The user's most used account names (logins' usernames), for a new login's username list. */
async function frequentUsernames(n: number): Promise<string[]> {
  const counts = new Map<string, number>();
  for (const i of (await list()).items) if (i.type === 1 && !i.failed && i.sub) counts.set(i.sub, (counts.get(i.sub) ?? 0) + 1);
  return [...counts].toSorted((a, b) => b[1] - a[1]).slice(0, n).map(([u]) => u);
}

/** A pending save, dropping it once its TTL passed so a typed password never outlives it. */
async function pendingSave(tabId: number): Promise<PendingSave | undefined> {
  const p = await getTabState("save", tabId);
  if (!p) return undefined;
  if (p.expiresAt <= Date.now()) {
    await setTabState("save", tabId, undefined);
    return undefined;
  }
  return p;
}

/** Never awaited: a page that does not yield never answers, and this runs in the queue every tab shares. */
const tellBar = (tabId: number, message: { type: "barHide" } | { type: "barShow"; token: string }) =>
  void chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined);

async function dropSave(tabId: number): Promise<void> {
  await setTabState("save", tabId, undefined);
  tellBar(tabId, { type: "barHide" });
}

async function findUnnamedMatch(matches: VaultItem[], password: string): Promise<VaultItem | undefined> {
  for (const m of matches) {
    if (!m.sub && changeable(m) && !repromptPending(m) && (await passwordOf(m)) === password) return m;
  }
  return undefined;
}

async function buildAddSave(
  base: PendingSaveBase,
  usernames: string[],
  signupUsernames: string,
  generated: boolean,
): Promise<AddSave> {
  // The username list: what the form held, then the user's own most used names (an e-mail for a sign-up). Only a
  // hint: a vault list that fails never costs the prompt.
  const usual = signupUsernames === "usual" ? await frequentUsernames(3).catch(() => []) : [];
  const offered = [...new Set([...usernames, ...usual])].filter((u) => u && u !== base.username).slice(0, 6);
  return { kind: "add", ...base, ...(generated ? { generated: true } : {}), ...(offered.length ? { usernames: offered } : {}) };
}

function buildUpdateSave(
  base: PendingSaveBase,
  editable: VaultItem[],
  opts: { generated: boolean; beforeSubmit: boolean },
): UpdateSave {
  const flags = { ...(opts.generated ? { generated: true as const } : {}), ...(opts.beforeSubmit ? { untilSubmit: true as const } : {}) };
  const [first] = editable;
  if (editable.length === 1 && first) {
    return { kind: "update", ...base, username: base.username || first.sub, itemId: first.id, revisionDate: first.revisionDate, ...flags };
  }
  // Several logins (even with the same username), none with this password: the user says which one changed.
  const choices = editable.slice(0, MAX_CHOICES).map((m) => ({
    id: m.id, name: m.name, sub: m.sub, ...(m.revisionDate ? { revisionDate: m.revisionDate } : {}),
  }));
  return { kind: "update", ...base, choices, ...flags };
}

interface MatchContext {
  url: string;
  username: string;
  password: string;
  usernames: string[];
  generated: boolean;
  beforeSubmit: boolean;
  accountBox: boolean;
}

function filterSameUser(matches: VaultItem[], ctx: MatchContext): VaultItem[] {
  // A sign-up whose account box is still empty, at the fill: a new account, whatever the site's saved logins.
  if (ctx.beforeSubmit && !ctx.username && ctx.accountBox) return [];
  if (!ctx.username) return matches;
  const target = ctx.username.toLowerCase();
  return matches.filter((m) => m.sub.toLowerCase() === target);
}

const updateFlagsOf = (ctx: { generated: boolean; beforeSubmit: boolean }) => ({
  ...(ctx.generated ? { generated: true as const } : {}),
  ...(ctx.beforeSubmit ? { untilSubmit: true as const } : {}),
});

async function resolveSubmittedSave(ctx: MatchContext, settings: { defaultUriMatch: number; signupUsernames: string }): Promise<AddSave | UpdateSave | "drop" | "ignore"> {
  await ensureLoaded();
  // A page never updates a login it matched only through an unauthenticated regex or server-supplied equivalent domain (Invariant 10a).
  const matches = (await coreCall<VaultItem[]>({ op: "matchUri", url: ctx.url, defaultMatch: settings.defaultUriMatch })).filter(isDirect);
  const sameUser = filterSameUser(matches, ctx);
  const editable = sameUser.filter(changeable);
  // Only read-only copies (e.g. an organization's): the login is saved already, never offer a duplicate.
  if (!editable.length && sameUser.length) return "drop";
  // A flagged item is never compared or overwritten from inside a page: edit it in the popup.
  if (editable.some((m) => repromptPending(m))) return "ignore";
  // A saved login signing in: nothing to offer, and a save an earlier (mistyped) submit left waiting goes.
  for (const m of editable) if ((await passwordOf(m)) === ctx.password) return "drop";
  const base: PendingSaveBase = {
    url: ctx.url, username: ctx.username, password: ctx.password, token: "",
    expiresAt: Date.now() + (ctx.generated ? GENERATED_TTL_MS : SAVE_TTL_MS),
  };
  // The site's login saved without an account name (the bar's username left empty) and this very password: it is
  // this account, so it gets the name rather than a second copy.
  const unnamed = !editable.length && ctx.username ? await findUnnamedMatch(matches, ctx.password) : undefined;
  if (unnamed) return { kind: "update", ...base, itemId: unnamed.id, revisionDate: unnamed.revisionDate, addUsername: true, ...updateFlagsOf(ctx) };
  if (!editable.length) return { ...(await buildAddSave(base, ctx.usernames, settings.signupUsernames, ctx.generated)), ...(await reusedFrom(ctx)) };
  return buildUpdateSave(base, editable, { generated: ctx.generated, beforeSubmit: ctx.beforeSubmit });
}

/** A typed (not generated) password some login for another site holds: the bar says whose it is. Only a hint. */
async function reusedFrom(ctx: MatchContext): Promise<{ reusedFrom?: { name: string; site: string } }> {
  if (ctx.generated) return {};
  const owners = await coreCall<unknown>({ op: "passwordOwners", password: ctx.password, url: ctx.url }).catch(() => []);
  const first: unknown = Array.isArray(owners) ? owners[0] : undefined;
  if (!(first && typeof first === "object" && "name" in first && "site" in first)) return {};
  return { reusedFrom: { name: String(first.name), site: String(first.site) } };
}

const matchesEarlierGenerated = (p: PendingSave | undefined, origin: string, password: string): p is AddSave | UpdateSave =>
  Boolean(p && (p.kind === "add" || p.kind === "update") && p.generated && p.password === password && new URL(p.url).origin === origin);

async function resolveSubmittedInputs(tabId: number, origin: string, username: string, password: string, opts: Submitted) {
  let name = username;
  let generated = opts.generated === true;
  let usernames = opts.usernames ?? [];
  if (!name) {
    const ident = await getTabState("ident", tabId);
    if (ident && ident.origin === origin && Date.now() - ident.at < SAVE_TTL_MS) name = ident.username;
  }
  // The submit of a password Warren generated here: it stays the generated prompt (TTL, title), with the username it found.
  const earlier = await pendingSave(tabId);
  if (matchesEarlierGenerated(earlier, origin, password)) {
    generated = true;
    name ||= earlier.username;
    if (!usernames.length && earlier.kind === "add") usernames = earlier.usernames ?? [];
  }
  return { username: name, generated, usernames };
}

async function queueLockedSave(tabId: number, epoch: number, data: { url: string; username: string; password: string; usernames: string[]; generated: boolean }): Promise<void> {
  // Logged out: there is nothing to unlock. A generated password, or a lock that overtook this call, keeps nothing.
  if (epoch !== lockEpoch() || data.generated || !(await getLocal("account"))) return;
  // Kept until it expires or the next lock, like any pending save: the bar asks for an unlock, then decides.
  await setTabState("save", tabId, {
    kind: "locked", url: data.url, username: data.username, password: data.password, token: "",
    expiresAt: Date.now() + SAVE_TTL_MS, ...(data.usernames.length ? { usernames: data.usernames } : {}),
  });
  await showBar(tabId, epoch);
}

async function applyPendingOutcome(tabId: number, epoch: number, outcome: AddSave | UpdateSave | "drop" | "ignore"): Promise<void> {
  if (outcome === "drop") return dropSave(tabId);
  if (outcome === "ignore" || epoch !== lockEpoch()) return;
  await setTabState("save", tabId, outcome);
  // A bar still up from an earlier prompt would now act on this one and fail (its token is gone): it goes.
  if (outcome.kind === "update" && outcome.untilSubmit) return tellBar(tabId, { type: "barHide" });
  await showBar(tabId, epoch);
}

/**
 * A submit whose page matches no login, of the password an update was waiting for: that update's login, not a new
 * one. A guided change's page may match no login by its address (an exact-match URI); the user already said which.
 */
async function keptUpdate(tabId: number, password: string, outcome: Awaited<ReturnType<typeof resolveSubmittedSave>>) {
  if (typeof outcome !== "object" || outcome.kind !== "add") return outcome;
  const p = await pendingSave(tabId);
  if (p?.kind !== "update" || !p.untilSubmit || p.itemId === undefined || p.password !== password || new URL(p.url).origin !== new URL(outcome.url).origin) return outcome;
  const { url, username, token, expiresAt, generated, itemId, revisionDate } = p;
  const kept: UpdateSave = { kind: "update", url, username, password, token, expiresAt, itemId, ...(generated ? { generated } : {}), ...(revisionDate ? { revisionDate } : {}) };
  return kept;
}

/** The guided password change (change-password.ts): an update of the login the user picked, waiting for the submit. */
export async function awaitChangeSubmit(tabId: number, url: string, item: VaultItem, password: string, epoch = lockEpoch()): Promise<void> {
  const update: UpdateSave = { kind: "update", url, username: item.sub, password, token: "", expiresAt: Date.now() + GENERATED_TTL_MS, itemId: item.id, generated: true, untilSubmit: true, ...(item.revisionDate ? { revisionDate: item.revisionDate } : {}) };
  await applyPendingOutcome(tabId, epoch, update);
}

/** A non-navigating form rejected the submission: hide the premature save prompt (keeping a guided update armed for retry). */
export async function loginRejected(tabId: number, url: string): Promise<void> {
  const epoch = lockEpoch();
  const p = await pendingSave(tabId);
  if (!p || p.kind === "card" || p.kind === "identity" || (p.kind === "update" && p.untilSubmit)) return;
  if (new URL(p.url).origin !== new URL(url).origin || epoch !== lockEpoch()) return;
  if (p.kind === "update" && p.generated && p.itemId !== undefined) {
    await setTabState("save", tabId, { ...p, token: "", untilSubmit: true });
    return tellBar(tabId, { type: "barHide" });
  }
  await dropSave(tabId);
}

/** A frame of another site never replaces or drops the login prompt that waits: showBar could not even show its own here. */
const isForeignFrame = async (url: string, framedBy: string | undefined): Promise<boolean> =>
  Boolean(framedBy && !(await sameSite(new URL(framedBy), new URL(url))));

async function keepsWaiting(tabId: number, url: string, framedBy: string | undefined): Promise<boolean> {
  const p = framedBy ? await pendingSave(tabId) : undefined;
  if (!framedBy || !p || p.kind === "card" || p.kind === "identity" || new URL(p.url).origin === new URL(url).origin) return false;
  return isForeignFrame(url, framedBy);
}

async function recordSubmittedStep(tabId: number, url: string, username: string, opts: Submitted): Promise<void> {
  if (!username || opts.resumed || opts.beforeSubmit || (await isForeignFrame(url, opts.framedBy))) return;
  await rememberTypedIdentifier(tabId, url, username);
}

export async function loginSubmitted(tabId: number, url: string, username: string, password: string, opts: Submitted = {}): Promise<void> {
  const epoch = lockEpoch();
  const settings = await getSettings();
  await recordSubmittedStep(tabId, url, username, opts);
  if (!settings.savePrompt || (await keepsWaiting(tabId, url, opts.framedBy))) return;
  const origin = new URL(url).origin;
  // The first page of a two-step sign-in (Google, Microsoft, Okta): only an account name. Its password page,
  // on the same origin, names none: the account comes from here.
  if (!password) return username ? setTabState("ident", tabId, { origin, username, at: Date.now() }) : undefined;
  const input = await resolveSubmittedInputs(tabId, origin, username, password, opts);
  if (!(await isUnlocked())) {
    return opts.resumed ? undefined : queueLockedSave(tabId, epoch, { url, password, ...input });
  }
  if ((await readPrivate()).neverSave.includes(pageHost(url) ?? "")) return;
  const outcome = await resolveSubmittedSave(
    { url, password, ...input, beforeSubmit: opts.beforeSubmit === true, accountBox: opts.accountBox === true },
    settings,
  );
  await applyPendingOutcome(tabId, epoch, await keptUpdate(tabId, password, outcome));
}

/**
 * The save prompt for a password just generated into the frame: the account name is what the form already
 * holds (the user corrects it in the bar), the password the one Warren made, never the field's value read back.
 */
export async function offerGeneratedSave(tabId: number, frameId: number, url: string, password: string): Promise<void> {
  const [read] = await pageCall({ tabId, frameIds: [frameId] }, "readFocusedLogin", undefined).catch(() => []);
  const login = parsePageLogin(read?.result);
  let found: { username: string; usernames: string[]; accountBox: boolean } = { username: "", usernames: [], accountBox: false };
  // The frame may have navigated since the fill. Its values pass the validator of the page's own submit report.
  if (login && URL.parse(login.url)?.origin === new URL(url).origin) {
    try {
      const r = parsePageRequest({ type: "loginSubmitted", username: login.username, password, usernames: login.usernames ?? [] });
      if (r.type === "loginSubmitted") found = { username: r.username, usernames: r.usernames ?? [], accountBox: login.accountBox === true };
    } catch {
      // nothing usable: the bar asks for the username
    }
  }
  await loginSubmitted(tabId, url, found.username, password, { generated: true, beforeSubmit: true, usernames: found.usernames, accountBox: found.accountBox });
}

/** After an unlock: logins submitted while locked are matched now, and get the save or update bar they need. */
export async function resumeSaves(): Promise<void> {
  const keys = Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith("save:"));
  for (const k of keys) {
    const tabId = Number(k.slice("save:".length));
    const p = await pendingSave(tabId);
    if (p?.kind !== "locked") continue;
    await dropSave(tabId);
    await loginSubmitted(tabId, p.url, p.username, p.password, { resumed: true, usernames: p.usernames ?? [] }).catch((e: unknown) => console.warn("resume save", e));
  }
}

/**
 * The tab shows the site the login was typed on: its origin, or after a sign-up's redirect another host of the same
 * registrable domain (accounts.example.com to example.com), on the same scheme. Without the suffix list, the origin.
 */
async function onSameSite(tabId: number, url: string): Promise<boolean> {
  let now: URL;
  try {
    now = new URL((await chrome.tabs.get(tabId)).url ?? "");
  } catch {
    return false; // no such tab, or a page we cannot read (chrome://, the web store)
  }
  return sameSite(now, new URL(url));
}

/**
 * Also called when the tab finishes loading: logins are usually submitted right before a navigation. `epoch`:
 * lockEpoch() from before the pending save was read.
 */
export async function showBar(tabId: number, epoch = lockEpoch()): Promise<void> {
  const p = await pendingSave(tabId);
  // A prompt made before the site took the password (the fill) waits for the submit, not for any page load.
  if (!p || (p.kind === "update" && p.untilSubmit)) return;
  // The pending login was typed on `p.url`: never offer it on a page of another site (the tab may have
  // navigated away). It is kept until it expires, so coming back to the site still prompts.
  if (!(await onSameSite(tabId, p.url))) return;
  // A fresh token per show, carried by the bar frame it opens and required back from it: a copy of
  // bar.html framed by the page has no token and cannot save.
  const token = crypto.randomUUID();
  // Written back only if no lock cleared it meanwhile (checked in the tick the write goes out).
  if (epoch !== lockEpoch()) return;
  await setTabState("save", tabId, { ...p, token });
  tellBar(tabId, { type: "barShow", token });
}

function barInfoOf(p: PendingSave): BarInfo {
  if (p.kind === "card" || p.kind === "identity") return formBarInfo(p);
  const base = { host: new URL(p.url).host, username: p.username };
  if (p.kind === "locked") return { kind: "locked", ...base };
  if (p.kind === "add") {
    return {
      kind: "add", ...base,
      ...(p.generated ? { generated: true as const } : {}),
      ...(p.usernames?.length ? { usernames: p.usernames } : {}),
      ...(p.reusedFrom ? { reusedFrom: p.reusedFrom } : {}),
    };
  }
  return {
    kind: "update", ...base,
    ...(p.choices ? { choices: p.choices.map(({ id, name, sub }) => ({ id, name, sub })) } : {}),
    ...(p.generated ? { generated: true as const } : {}),
    ...(p.addUsername ? { addUsername: true as const } : {}),
  };
}

async function applyBarSave(p: Exclude<PendingSave, LockedSave>, req: Extract<FrameRequest, { type: "barAction" }>): Promise<void> {
  if (p.kind === "card" || p.kind === "identity") return applyFormBarSave(p);
  if (p.kind === "add") {
    const u = new URL(p.url);
    // The bar lets the user correct the username of a new login before it is saved.
    await save({ type: 1, name: u.hostname, login: { username: req.username ?? p.username, password: p.password, uris: [{ uri: u.origin, match: null }] } });
    const host = pageHost(p.url);
    if (host) await updatePrivate((d) => { delete d.ssoProviders[host]; }).catch(() => undefined);
    return;
  }
  // One of the logins this prompt offered, never an id the bar makes up.
  const choice = p.itemId !== undefined ? { id: p.itemId, revisionDate: p.revisionDate } : p.choices.find((c) => c.id === req.itemId);
  if (!choice) throw new UserError("invalid", msg("errPickTheLoginToUpdate"));
  // flagged after the prompt was queued
  if (repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: choice.id }))) throw new Error(REPROMPT_MESSAGE);
  // Against the revision the prompt was made for: an older prompt never undoes a newer password.
  // A login that lacked a username gets the one the bar shows (the user may correct it); others keep theirs.
  const username = p.addUsername ? (req.username ?? p.username) : undefined;
  await saveEncrypted(await coreCall<Record<string, unknown>>({
    op: "preparePassword", id: choice.id, password: p.password, revisionDate: choice.revisionDate,
    ...(username === undefined ? {} : { username }),
  }));
}

/** Handles `barInfo` and `barAction` requests from the save bar frame (`bar.html`). */
export async function handleBarFrame(req: Extract<FrameRequest, { type: "barInfo" | "barAction" }>, tabId: number): Promise<unknown> {
  const p = await pendingSave(tabId);
  if (!p) return dropSave(tabId).then(() => null);
  // Only the bar this tab was just opened with may read or act.
  if (!p.token || req.token !== p.token) throw new Error("this save prompt is no longer active");
  if (req.type === "barInfo") return barInfoOf(p);
  if (req.action === "unlock") {
    await chrome.action.openPopup().catch(() => undefined);
    return null; // the prompt stays: resumeSaves picks it up after the unlock
  }
  if (p.kind === "locked" && req.action !== "close") return null; // nothing to save or block before the vault is open
  if (req.action === "never") {
    const host = pageHost(p.url);
    if (host) await updatePrivate((d) => (d.neverSave = [...d.neverSave.filter((h) => h !== host), host]));
  } else if (req.action === "save" && p.kind !== "locked") {
    await applyBarSave(p, req);
  }
  await dropSave(tabId);
  return null;
}

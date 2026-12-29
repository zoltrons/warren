// Site account pages found through well-known URLs. Guided password change: "Change this password on the site" opens the site's /.well-known/change-password in a tab
// Warren remembers for a while. When that tab shows a form marked up for a change (autocomplete="new-password", the
// markup browsers' own automated password change asks sites for), a fresh password goes into the new and confirm
// boxes and the login's current one into autocomplete="current-password". The user submits; the save bar's update
// waits for that, so a password the site refuses never replaces the one that works.
import type { VaultItem } from "../shared/messages.ts";
import { emailAt, httpUrl, passkeyEnrollUrl, sameHost, sameSite, website } from "../shared/url.ts";
import { readBytes } from "../transport/http.ts";
import { UserError, msg } from "./errors.ts";
import { coreCall } from "./core.ts";
import { executeChangeOps, findChangePasswordTarget, readChangeFormUsername } from "./engine.ts";
import { generateForConstraints } from "./inline-generator.ts";
import { lockEpoch } from "./lock.ts";
import { repromptPending, REPROMPT_MESSAGE } from "./reprompt.ts";
import { awaitChangeSubmit } from "./save-bar.ts";
import { getTabState, setTabState } from "./store.ts";
import { isUnlocked } from "./vault.ts";
import { addGeneratorHistory } from "./seal.ts";

/** Long enough to sign in again on the way (a site may ask before it shows the form), short enough to forget. */
const WINDOW_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 4000;
const PROBE_HEAD_BYTES = 32 * 1024;
const UNSUPPORTED_STATUS = new Set([404, 410, 405, 501]);
const ERROR_PATH = /(?:^|\/)(?:404|not[-_]?found|error)(?:\/|\.html?)?$/i;
const SOFT_404 = /<(?:title|h1)\b[^>]*>[^<]*(?:\b404\b|not\s+found|page\s+doesn'?t\s+exist|sayfa\s+bulunamad)/i;
const DIRECT_CHANGE_HTML = /http-equiv\s*=\s*["']?refresh\b|autocomplete\s*=\s*["']?[^"']*\bnew-password\b|type\s*=\s*["']?password\b/i;

const probeFetch = (url: URL) =>
  fetch(url, { credentials: "omit", redirect: "follow", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });

const cancelBody = (res: Response | undefined) => res?.body?.cancel().catch(() => undefined);
const titleOf = (html: string): string => /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim().toLowerCase() ?? "";

async function readHead(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.byteLength + total > max ? value.subarray(0, max - total) : value;
      chunks.push(take);
      total += take.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

async function isCatchAllShell(site: URL, body: string): Promise<boolean> {
  const bogus = new URL(`/.well-known/warren-probe-${crypto.randomUUID().slice(0, 8)}`, site);
  const res = await probeFetch(bogus).catch(() => undefined);
  if (!res || !res.ok || res.redirected) {
    await cancelBody(res);
    return false;
  }
  const other = (await readHead(res, PROBE_HEAD_BYTES)).trim();
  const [t1, t2] = [titleOf(body), titleOf(other)];
  const similarLen = Math.abs(body.length - other.length) <= Math.max(64, Math.floor(body.length * 0.05));
  return body === other || (Boolean(t1) && t1 === t2 && similarLen);
}

function validRedirectTarget(site: URL, finalUrl: URL | null): boolean {
  if (!finalUrl || !sameSite(finalUrl.hostname, site.hostname)) return false;
  if (site.protocol === "https:" && finalUrl.protocol !== "https:") return false;
  const bareRoot = sameHost(finalUrl.hostname, site.hostname) && (finalUrl.pathname === "/" || finalUrl.pathname === "") && !finalUrl.search && !finalUrl.hash;
  return !bareRoot && !ERROR_PATH.test(finalUrl.pathname);
}

/**
 * Probes `/.well-known/change-password` without cookies (W3C Change Password URL).
 * Returns false for 404/410, unsafe/error/bare-root redirects, soft-404s, and catch-all SPA shells;
 * network errors and cookie-gated 401/403 responses keep true so navigation still tries the well-known URL.
 */
export async function probeChangePasswordUrl(site: URL): Promise<boolean> {
  let res: Response;
  try {
    res = await probeFetch(new URL("/.well-known/change-password", site));
  } catch {
    return true;
  }
  if (UNSUPPORTED_STATUS.has(res.status)) return (await cancelBody(res), false);
  const finalUrl = URL.parse(res.url);
  if (res.redirected) return (await cancelBody(res), validRedirectTarget(site, finalUrl));
  if (!res.ok) return (await cancelBody(res), true);
  const ct = res.headers.get("content-type") ?? "";
  if (ct && !/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(ct)) return (await cancelBody(res), false);
  try {
    const body = (await readHead(res, PROBE_HEAD_BYTES)).trim();
    if (DIRECT_CHANGE_HTML.test(body)) return true;
    if (!body || SOFT_404.test(body)) return false;
    return !(await isCatchAllShell(site, body));
  } catch {
    return true;
  }
}

/**
 * True unless the change form explicitly names a different account than the login being changed.
 * Comparing an email with a plain handle (e.g. saved email vs. a site's hidden username handle) stays allowed.
 */
export function accountMatchesForm(expected: string, actual: string): boolean {
  const a = expected.trim().toLowerCase();
  const b = actual.trim().toLowerCase();
  if (!a || !b || a === b) return true;
  return (emailAt(a) !== undefined) !== (emailAt(b) !== undefined);
}

async function changeableLogin(id: string): Promise<VaultItem> {
  const item = await coreCall<VaultItem>({ op: "cipherSummary", id });
  if (repromptPending(item)) throw new UserError("reprompt", REPROMPT_MESSAGE);
  // A password the organization hides: not the user's to change, and the save bar could not store the new one.
  if (item.type !== 1 || item.readOnly || item.noPassword || item.hidesPassword) throw new UserError("invalid", msg("errNoPasswordToChange"));
  return item;
}

export async function startPasswordChange(id: string): Promise<null> {
  const item = await changeableLogin(id);
  const site = item.uris.map(website).find(Boolean);
  if (!site) throw new UserError("invalid", msg("errNoPasswordToChange"));
  const supported = await probeChangePasswordUrl(site);
  const url = supported ? new URL("/.well-known/change-password", site).href : site.origin;
  const tab = await chrome.tabs.create({ url });
  if (supported && tab.id !== undefined) {
    await setTabState("change", tab.id, { itemId: id, host: site.hostname, https: site.protocol === "https:", at: Date.now() });
  }
  return null;
}

/**
 * The pending change for this page, or undefined when it has expired or the page is not one to fill. The first page
 * is where the site's own redirect sent the tab; later pages must be on that host or the login's, so a link to another
 * subdomain (a user's blog on blog.example.com) never gets the current password. A first page off the site (or in clear
 * text) closes that choice as well: only the login's own host is left.
 */
export async function pendingFor(tabId: number, url: URL): Promise<{ itemId: string } | undefined> {
  let pending = await getTabState("change", tabId);
  if (!pending) return undefined;
  if (Date.now() - pending.at > WINDOW_MS) {
    await setTabState("change", tabId, undefined);
    return undefined;
  }
  // An https login's password never goes to an http page (a downgrade on the way): the change waits for an https one.
  const downgraded = pending.https && url.protocol !== "https:";
  if (pending.landed === undefined) {
    pending = { ...pending, landed: !downgraded && sameSite(url.hostname, pending.host) ? url.hostname : "" };
    await setTabState("change", tabId, pending);
  }
  if (downgraded) return undefined;
  return sameHost(url.hostname, pending.host) || sameHost(url.hostname, pending.landed ?? "") ? pending : undefined;
}

async function matchesFormAccount(tabId: number, item: VaultItem, target: NonNullable<Awaited<ReturnType<typeof findChangePasswordTarget>>>): Promise<boolean> {
  const anchorId = target.newOps[0]?.fieldId;
  if (!item.sub || anchorId === undefined) return true;
  return accountMatchesForm(item.sub, await readChangeFormUsername(tabId, target.documentId, anchorId));
}

async function fillCurrentPassword(
  tabId: number,
  itemId: string,
  target: NonNullable<Awaited<ReturnType<typeof findChangePasswordTarget>>>,
  epoch: number,
): Promise<void> {
  if (!target.currentOps.length) return;
  const full = await coreCall<{ login?: { password?: unknown } }>({ op: "getCipher", id: itemId });
  const current = typeof full.login?.password === "string" ? full.login.password : "";
  if (current) await executeChangeOps(tabId, { documentId: target.documentId, origin: target.origin, ops: target.currentOps, value: current, epoch });
}

async function attemptPasswordChange(tabId: number, tab: chrome.tabs.Tab): Promise<boolean> {
  const url = httpUrl(tab);
  const pending = url && (await pendingFor(tabId, url));
  if (!url || !pending || !(await isUnlocked())) return false;
  const item = await changeableLogin(pending.itemId);
  const epoch = lockEpoch();
  const target = await findChangePasswordTarget(tabId, url.origin);
  // No unambiguous, safe change form on this page yet (a sign-in first, or SPA still loading): wait for the next one.
  if (!target || !(await matchesFormAccount(tabId, item, target))) return false;
  const fresh = await generateForConstraints(target.constraints);
  const hit = await executeChangeOps(tabId, { documentId: target.documentId, origin: target.origin, ops: target.newOps, value: fresh, epoch, allEmpty: true });
  if (!hit.filled) return false;
  await setTabState("change", tabId, undefined);
  await addGeneratorHistory(fresh);
  // Before the current password goes in, so the update waits for a submit the user can make only after that.
  await awaitChangeSubmit(tabId, url.href, item, fresh, epoch);
  await fillCurrentPassword(tabId, pending.itemId, target, epoch);
  return true;
}

/** Serializes guided-change attempts per tab so overlapping onUpdated and dynamic pageLoad triggers never double-fill. */
const activeChanges = new Map<number, { running: Promise<boolean>; retry?: chrome.tabs.Tab }>();

/** On each finished load or dynamic password-form reveal of a remembered tab: fills the change form once, then forgets the tab. */
export function continuePasswordChange(tabId: number, tab: chrome.tabs.Tab): Promise<boolean> {
  const cur = activeChanges.get(tabId);
  if (cur) {
    cur.retry = tab;
    return cur.running;
  }
  const state: { running: Promise<boolean>; retry?: chrome.tabs.Tab } = { running: Promise.resolve(false) };
  const run = async (): Promise<boolean> => {
    let next: chrome.tabs.Tab | undefined = tab;
    while (next) {
      const current = next;
      next = undefined;
      if (await attemptPasswordChange(tabId, current)) return true;
      next = state.retry;
      state.retry = undefined;
    }
    return false;
  };
  state.running = run().finally(() => {
    if (activeChanges.get(tabId) === state) activeChanges.delete(tabId);
  });
  activeChanges.set(tabId, state);
  return state.running;
}

/** Triggered by the content script's password-field watcher (SPA mounts, delayed reveals, shadow DOM), independent of page-load autofill. */
export async function continuePasswordChangeFromPage(sender: chrome.runtime.MessageSender): Promise<boolean> {
  const tabId = sender.tab?.id;
  const tabUrl = httpUrl(sender.tab);
  const frameUrl = httpUrl(sender);
  if (tabId === undefined || !sender.tab || !tabUrl || !frameUrl) return false;
  // A prerendered or cached document is one the user does not see.
  if (sender.documentLifecycle && sender.documentLifecycle !== "active") return false;
  if (sender.frameId !== 0 && frameUrl.origin !== tabUrl.origin) return false;
  if (!activeChanges.has(tabId) && !(await getTabState("change", tabId))) return false;
  return continuePasswordChange(tabId, sender.tab);
}

/**
 * "Add a passkey on this site": the `enroll` page the site lists in /.well-known/passkey-endpoints (W3C draft), asked
 * only on this click (the request tells the site someone looked). No cookies, a small bounded body. Redirects are
 * followed (paypal.com serves it from paypalobjects.com, as text/plain): the page opened must still be on the login's
 * own site (passkeyEnrollUrl).
 */
export async function openPasskeyEnroll(id: string): Promise<null> {
  const item = await coreCall<VaultItem>({ op: "cipherSummary", id });
  const site = item.uris.map(website).find((u) => u?.protocol === "https:");
  let doc: unknown;
  try {
    const res = site && (await fetch(new URL("/.well-known/passkey-endpoints", site), { credentials: "omit", redirect: "follow", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000) }));
    if (res && res.ok) doc = JSON.parse(new TextDecoder().decode(await readBytes(res, 16 * 1024, "passkey endpoints")));
  } catch {
    // offline, no such file, not JSON: the site lists no page
  }
  const url = site && passkeyEnrollUrl(doc, site.hostname);
  if (!url) throw new UserError("invalid", msg("errNoPasskeyPage"));
  await chrome.tabs.create({ url });
  return null;
}

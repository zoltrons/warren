// Site account pages found through well-known URLs. Guided password change: "Change this password on the site" opens the site's /.well-known/change-password in a tab
// Warren remembers for a while. When that tab shows a form marked up for a change (autocomplete="new-password", the
// markup browsers' own automated password change asks sites for), a fresh password goes into the new and confirm
// boxes and the login's current one into autocomplete="current-password". The user submits; the save bar's update
// waits for that, so a password the site refuses never replaces the one that works.
import type { VaultItem } from "../shared/messages.ts";
import { httpUrl, passkeyEnrollUrl, sameHost, sameSite, website } from "../shared/url.ts";
import { readBytes } from "../transport/http.ts";
import { UserError, msg } from "./errors.ts";
import { coreCall } from "./core.ts";
import { fillInFrames } from "./engine.ts";
import { lockEpoch } from "./lock.ts";
import { generatorPrefs, withWordlist } from "./private.ts";
import { repromptPending, REPROMPT_MESSAGE } from "./reprompt.ts";
import { awaitChangeSubmit } from "./save-bar.ts";
import { applyOrgGenPolicy, getTabState, setTabState } from "./store.ts";
import { isUnlocked } from "./vault.ts";
import { addGeneratorHistory } from "./seal.ts";

/** Long enough to sign in again on the way (a site may ask before it shows the form), short enough to forget. */
const WINDOW_MS = 10 * 60_000;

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
  const tab = await chrome.tabs.create({ url: new URL("/.well-known/change-password", site).href });
  if (tab.id !== undefined) await setTabState("change", tab.id, { itemId: id, host: site.hostname, https: site.protocol === "https:", at: Date.now() });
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

/** On each finished load of a remembered tab: fills the change form once it is there, then forgets the tab. */
export async function continuePasswordChange(tabId: number, tab: chrome.tabs.Tab): Promise<void> {
  const url = httpUrl(tab);
  const pending = url && (await pendingFor(tabId, url));
  if (!url || !pending || !(await isUnlocked())) return;
  const item = await changeableLogin(pending.itemId);
  const epoch = lockEpoch();
  const { options } = await generatorPrefs();
  const fresh = await coreCall<string>({ op: "generate", options: await withWordlist(await applyOrgGenPolicy(options, true)) });
  const origin = url.origin;
  const hit = (await fillInFrames(tabId, { allFrames: true }, { mode: "form", origin, values: { "new-password": fresh }, epoch })).find((r) => r.result.filled);
  // No change form on this page yet (a sign-in first): wait for the next one.
  if (!hit) return;
  await setTabState("change", tabId, undefined);
  await addGeneratorHistory(fresh);
  // Before the current password goes in, so the update waits for a submit the user can make only after that.
  await awaitChangeSubmit(tabId, url.href, item, fresh);
  const full = await coreCall<{ login?: { password?: unknown } }>({ op: "getCipher", id: pending.itemId });
  const current = typeof full.login?.password === "string" ? full.login.password : "";
  if (current) await fillInFrames(tabId, { frameIds: [hit.frameId] }, { mode: "form", origin, values: { "current-password": current }, epoch });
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

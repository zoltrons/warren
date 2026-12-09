// Site account pages found through well-known URLs. Guided password change: "Change this password on the site" opens the site's /.well-known/change-password in a tab
// Warren remembers for a while. When that tab shows a form marked up for a change (autocomplete="new-password", the
// markup browsers' own automated password change asks sites for), a fresh password goes into the new and confirm
// boxes and the login's current one into autocomplete="current-password". The user submits; the save bar's update
// waits for that, so a password the site refuses never replaces the one that works.
import type { VaultItem } from "../shared/messages.ts";
import { httpUrl, passkeyEnrollUrl, sameSite } from "../shared/url.ts";
import { readBytes } from "../transport/http.ts";
import { UserError, msg } from "./errors.ts";
import { coreCall } from "./core.ts";
import { fillInFrames } from "./engine.ts";
import { lockEpoch } from "./lock.ts";
import { generatorPrefs, withWordlist } from "./private.ts";
import { repromptPending, REPROMPT_MESSAGE } from "./reprompt.ts";
import { loginSubmitted } from "./save-bar.ts";
import { getTabState, setTabState } from "./store.ts";
import { addGeneratorHistory, isUnlocked } from "./vault.ts";

/** Long enough to sign in again on the way (a site may ask before it shows the form), short enough to forget. */
const WINDOW_MS = 10 * 60_000;

/** A saved website as an http(s) URL; Bitwarden allows a bare host ("github.com"), which means https. */
const website = (u: string) => httpUrl({ url: /^[a-z][\w+.-]*:/i.test(u) ? u : `https://${u}` });

async function changeableLogin(id: string): Promise<VaultItem> {
  const item = await coreCall<VaultItem>({ op: "cipherSummary", id });
  if (repromptPending(item)) throw new UserError("reprompt", REPROMPT_MESSAGE);
  if (item.type !== 1 || item.readOnly || item.noPassword) throw new UserError("invalid", msg("errNoPasswordToChange"));
  return item;
}

export async function startPasswordChange(id: string): Promise<null> {
  const item = await changeableLogin(id);
  const site = item.uris.map(website).find(Boolean);
  if (!site) throw new UserError("invalid", msg("errNoPasswordToChange"));
  const tab = await chrome.tabs.create({ url: new URL("/.well-known/change-password", site).href });
  if (tab.id !== undefined) await setTabState("change", tab.id, { itemId: id, host: site.hostname, at: Date.now() });
  return null;
}

/** On each finished load of a remembered tab: fills the change form once it is there, then forgets the tab. */
export async function continuePasswordChange(tabId: number, tab: chrome.tabs.Tab): Promise<void> {
  const pending = await getTabState("change", tabId);
  if (!pending) return;
  if (Date.now() - pending.at > WINDOW_MS) return setTabState("change", tabId, undefined);
  const url = httpUrl(tab);
  if (!url || !sameSite(url.hostname, pending.host) || !(await isUnlocked())) return;
  const item = await changeableLogin(pending.itemId);
  const epoch = lockEpoch();
  const { options } = await generatorPrefs();
  const fresh = await coreCall<string>({ op: "generate", options: await withWordlist(options.type === "passphrase" ? options : { ...options, type: "password" }) });
  const origin = url.origin;
  const hit = (await fillInFrames(tabId, { allFrames: true }, { mode: "form", origin, values: { "new-password": fresh }, epoch })).find((r) => r.result.filled);
  // No change form on this page yet (a sign-in first): wait for the next one.
  if (!hit) return;
  await setTabState("change", tabId, undefined);
  await addGeneratorHistory(fresh);
  const full = await coreCall<{ login?: { password?: unknown } }>({ op: "getCipher", id: pending.itemId });
  const current = typeof full.login?.password === "string" ? full.login.password : "";
  if (current) await fillInFrames(tabId, { frameIds: [hit.frameId] }, { mode: "form", origin, values: { "current-password": current }, epoch });
  await loginSubmitted(tabId, url.href, item.sub, fresh, { generated: true, beforeSubmit: true });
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

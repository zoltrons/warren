// Warns before a known phishing site or one imitating a vault site opens (both on by default, Settings → Autofill). The list comes whole from Phishing.Database
// (shared/phish-list.ts) at most once a day and is matched here: nothing about the sites visited leaves the device.
// A listed site's tab goes to `phishing.html`, which can let it through for this browser session. One that imitates a
// vault site gets a system notification instead: the list is public, but a tab that left (or a window that lost the
// focus) for a name of the page's choice would tell that page the vault holds the real one.
import { buildIndex, listed, MIN_HOSTS, PHISH_LIST_URL } from "../shared/phish-list.ts";
import { httpUrl } from "../shared/url.ts";
import { readBytes } from "../transport/http.ts";
import type { LookalikeWarning } from "../shared/lookalike.ts";
import { coreCall } from "./core.ts";
import { msg } from "./errors.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { getLocal, getSettings, removeLocal, setLocal } from "./store.ts";
import { isUnlocked } from "./vault.ts";

export const PHISH_ALARM = "phishing-list";
/** Hosts the user let through on the warning page this session (written there, storage.session is TRUSTED_CONTEXTS). */
export const PHISH_ALLOWED = "phishAllowed";
const DAY_MS = 86_400_000;
const MAX_LIST_BYTES = 64 * 1024 * 1024;

/** Rebuildable cache of the stored list, for the life of this service worker. */
let cached: { at: number; index: BigUint64Array } | undefined;

async function loadList(): Promise<{ at: number; index: BigUint64Array } | undefined> {
  if (cached) return cached;
  const stored = await getLocal("phishList");
  if (stored) cached = { at: stored.at, index: new BigUint64Array(Uint8Array.fromBase64(stored.data).buffer) };
  return cached;
}

/** Downloads the list when the stored one is a day old (or missing). Only while the setting is on. */
export async function refreshPhishList(): Promise<void> {
  if (!(await getSettings()).phishingWarnings) return;
  const have = await loadList();
  if (have && Date.now() - have.at < DAY_MS) return;
  const res = await fetch(PHISH_LIST_URL, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`phishing list: HTTP ${res.status}`);
  const index = buildIndex(new TextDecoder().decode(await readBytes(res, MAX_LIST_BYTES, "phishing list")));
  if (index.length < MIN_HOSTS) throw new Error("phishing list: too few hosts, keeping the stored one");
  const at = Date.now();
  // Public data, kept as base64 in storage.local (unlimitedStorage): about 4 MiB, read once per worker life.
  await setLocal("phishList", { at, data: new Uint8Array(index.buffer).toBase64() });
  cached = { at, index };
}

/** Setting turned off: the list goes too. */
export async function dropPhishList(): Promise<void> {
  cached = undefined;
  await removeLocal("phishList");
}

async function allowed(host: string): Promise<boolean> {
  const got = await chrome.storage.session.get<Record<string, unknown>>(PHISH_ALLOWED);
  const list = got[PHISH_ALLOWED];
  return Array.isArray(list) && list.includes(host);
}

/** The vault site `u` imitates (worker `checkLookalike`, confusable letters only, not punycode or one other letter); unlocked only. */
async function lookalikeOf(u: URL): Promise<string | undefined> {
  if (!(await isUnlocked())) return undefined;
  const w = await coreCall<LookalikeWarning | null>({ op: "checkLookalike", url: u.href }).catch(() => null);
  return w?.kind === "lookalike" && !w.near ? w.similarTo : undefined;
}

/** Hosts already notified about, for the life of this service worker: not again on each page of the site. */
const notified = new Set<string>();

async function notifyLookalike(u: URL): Promise<void> {
  const like = notified.has(u.hostname) ? undefined : await lookalikeOf(u);
  if (!like) return;
  notified.add(u.hostname);
  await chrome.notifications.create({ type: "basic", iconUrl: "icons/warren-128.png", title: msg("lookalikeTitle"), message: msg("lookalikeBody", u.hostname, like), requireInteraction: true });
}

/** A top-level navigation. To a listed host: the tab shows the warning instead (the URL rides in the hash). */
export async function checkNavigation(tabId: number, url: string): Promise<boolean> {
  const u = httpUrl({ url });
  if (!u) return false;
  const settings = await getSettings();
  const list = settings.phishingWarnings ? await loadList() : undefined;
  if (list && listed(list.index, u.hostname) && !(await allowed(u.hostname))) {
    await chrome.tabs.update(tabId, { url: chrome.runtime.getURL(`phishing.html#${encodeURIComponent(u.href)}`) });
    return true;
  }
  if (settings.lookalikeWarnings) await notifyLookalike(u);
  return false;
}

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) void checkNavigation(tabId, info.url).catch((e: unknown) => console.warn("phishing check", e));
});
// Settings saved before the key existed lack it: those follow the default.
const phishingOn = (v: unknown) =>
  typeof v === "object" && v !== null && "phishingWarnings" in v ? v.phishingWarnings === true : DEFAULT_SETTINGS.phishingWarnings;

// The setting turned on fetches the list now; turned off, the list goes.
chrome.storage.onChanged.addListener((changes, area) => {
  const change = area === "local" ? changes.settings : undefined;
  if (!change) return;
  const [was, now] = [phishingOn(change.oldValue), phishingOn(change.newValue)];
  if (now && !was) void refreshPhishList().catch((e: unknown) => console.warn(e));
  if (was && !now) void dropPhishList().catch((e: unknown) => console.warn(e));
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PHISH_ALARM) void refreshPhishList().catch((e: unknown) => console.warn(e));
});
// Every 6 hours, so a failed download is retried the same day; refreshPhishList fetches at most once a day.
void chrome.alarms.get(PHISH_ALARM).then(async (a) => {
  if (!a) await chrome.alarms.create(PHISH_ALARM, { delayInMinutes: 1, periodInMinutes: 360 });
});

// HTTP Basic / Digest authentication autofill (optional `webRequest` + `webRequestAuthProvider` permissions).
// Only HTTPS/loopback requests the user or the site itself made are answered, with a login saved for that very host and
// port, never proxies, and each challenge is answered at most once.
import { parseUri } from "../autofill/match.ts";
import { isDirect, type VaultItem } from "../shared/messages.ts";
import { httpUrl, isLoopback } from "../shared/url.ts";
import { coreCall } from "./core.ts";
import { lockEpoch, onLock } from "./lock.ts";
import { isBlocked, readPrivate } from "./private.ts";
import { getSettings, updateSettings } from "./store.ts";
import { ensureLoaded, isUnlocked, markUsed } from "./vault.ts";

const BASIC_AUTH_PERMS: chrome.permissions.Permissions = {
  permissions: ["webRequest", "webRequestAuthProvider"],
};

const BASIC_AUTH_URLS = ["https://*/*", "http://localhost/*", "http://*.localhost/*", "http://127.0.0.1/*", "http://[::1]/*"];
const RETRY_COOLDOWN_MS = 10_000;
const SESSION_KEY = "basicAuthRealms";
const inflightRequests = new Set<string>();
const triedRealms = new Map<string, number>();
let listenerRegistered = false;

onLock(() => resetBasicAuthAttempts());

export interface AuthChallenge {
  requestId: string;
  url: string;
  type?: string;
  initiator?: string;
  isProxy?: boolean;
  realm?: string;
  tabId?: number;
  frameId?: number;
}

const allowedUrl = (raw: string): URL | undefined => {
  const u = URL.parse(raw);
  if (!u) return undefined;
  if (u.protocol === "https:") return u;
  return u.protocol === "http:" && isLoopback(u.hostname) ? u : undefined;
};

/**
 * Only the site's own requests, or a top-level navigation no page started (address bar, bookmark, Warren's own search
 * in the address bar, whose tabs.update names this extension). One another site
 * started gets the browser's own dialog: answered silently, its link or form post would act on the device as the user.
 */
const sameOriginInitiator = (details: AuthChallenge, origin: string): boolean =>
  details.initiator === origin ||
  (details.type === "main_frame" && (details.initiator === undefined || details.initiator === `chrome-extension://${chrome.runtime.id}`));

/** Nobody asked for this fill, so as on page load a frame gets it only in a page of its own origin. */
const inOwnPage = async (details: AuthChallenge, origin: string): Promise<boolean> =>
  details.type === "main_frame" || details.frameId === 0 ||
  (details.tabId !== undefined && httpUrl(await chrome.tabs.get(details.tabId).catch(() => undefined))?.origin === origin);

const EMPTY_OBJ: Record<string, unknown> = {};

async function readSessionRealms(now: number): Promise<Record<string, number>> {
  const rec = await chrome.storage.session.get<Record<string, unknown>>(SESSION_KEY).catch(() => EMPTY_OBJ);
  const raw = rec[SESSION_KEY];
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, number> = {};
  for (const [k, at] of Object.entries(raw)) if (typeof at === "number" && at + RETRY_COOLDOWN_MS > now) out[k] = at;
  return out;
}

/** One read-modify-write at a time: two realms answered together must not drop each other's record. */
let realmWrites: Promise<unknown> = Promise.resolve();
function persistRealm(realmKey: string, now: number, epoch: number): Promise<void> {
  const write = async () => {
    const cur = await readSessionRealms(now);
    if (epoch !== lockEpoch()) return;
    cur[realmKey] = now;
    await chrome.storage.session.set({ [SESSION_KEY]: cur }).catch(() => undefined);
  };
  const done = realmWrites.then(write, write);
  realmWrites = done.catch(() => undefined);
  return done;
}

function pruneLocalRealms(now: number): void {
  for (const [k, at] of triedRealms) if (now - at > RETRY_COOLDOWN_MS) triedRealms.delete(k);
  if (inflightRequests.size > 200) inflightRequests.clear();
}

/** Picks a single unambiguous login, or the most recently used one when several match. */
export function pickBasicAuthLogin(items: readonly VaultItem[], lastUsed: Record<string, number>): VaultItem | undefined {
  const eligible = items.filter((m) => !m.reprompt && isDirect(m) && !m.noPassword && Boolean(m.sub));
  if (eligible.length === 1) return eligible[0];
  if (eligible.length < 2) return undefined;
  const used = eligible.filter((m) => (lastUsed[m.id] ?? 0) > 0).toSorted((a, b) => (lastUsed[b.id] ?? 0) - (lastUsed[a.id] ?? 0));
  return used[0];
}

async function lookupCredentials(url: URL, epoch: number): Promise<chrome.webRequest.BlockingResponse> {
  const settings = await getSettings();
  if (!settings.basicAuth || !(await isUnlocked()) || (await isBlocked(url.href, true))) return {};
  await ensureLoaded();
  const matches = (await coreCall<VaultItem[]>({ op: "matchUri", url: url.href, defaultMatch: settings.defaultUriMatch }))
    // Whatever the match setting: another subdomain or port may be someone else's, and nobody sees this fill.
    .filter((m) => m.uris.some((u) => parseUri(u)?.host === url.host));
  const pick = pickBasicAuthLogin(matches, (await readPrivate()).lastUsed);
  if (!pick) return {};
  const creds = await coreCall<{ username: string; password: string }>({ op: "fillData", id: pick.id });
  if (epoch !== lockEpoch() || !creds.username || !creds.password) return {};
  void markUsed(pick.id).catch(() => undefined);
  return { authCredentials: { username: creds.username, password: creds.password } };
}

async function answerChallenge(details: AuthChallenge, url: URL, realmKey: string, now: number): Promise<chrome.webRequest.BlockingResponse> {
  if ((await readSessionRealms(now))[realmKey] || !(await inOwnPage(details, url.origin))) return {};
  const epoch = lockEpoch();
  const res = await lookupCredentials(url, epoch);
  if (!res.authCredentials || epoch !== lockEpoch()) return {};
  await persistRealm(realmKey, now, epoch);
  return epoch === lockEpoch() ? res : {};
}

export async function resolveBasicAuth(details: AuthChallenge): Promise<chrome.webRequest.BlockingResponse> {
  if (details.isProxy) return {};
  const url = allowedUrl(details.url);
  if (!url || !sameOriginInitiator(details, url.origin)) return {};
  const now = Date.now();
  const realmKey = `${url.origin}|${details.realm ?? ""}`;
  pruneLocalRealms(now);
  // Reserve synchronously before the first await so concurrent 401s on the same realm cannot race.
  if (inflightRequests.has(details.requestId) || (triedRealms.get(realmKey) ?? 0) + RETRY_COOLDOWN_MS > now) return {};
  inflightRequests.add(details.requestId);
  triedRealms.set(realmKey, now);
  let answered = false;
  try {
    const res = await answerChallenge(details, url, realmKey, now);
    answered = Boolean(res.authCredentials);
    return res;
  } finally {
    if (!answered) {
      inflightRequests.delete(details.requestId);
      if (triedRealms.get(realmKey) === now) triedRealms.delete(realmKey);
    }
  }
}

function handleAuthRequired(
  details: chrome.webRequest.OnAuthRequiredDetails,
  callback?: (response: chrome.webRequest.BlockingResponse) => void,
): chrome.webRequest.BlockingResponse | undefined {
  if (!callback) return {};
  void resolveBasicAuth(details).then(callback, () => callback({}));
  return undefined;
}

export function resetBasicAuthAttempts(): void {
  inflightRequests.clear();
  triedRealms.clear();
  void chrome.storage.session.remove(SESSION_KEY).catch(() => undefined);
}

const hasWebRequest = (v: unknown): v is typeof chrome.webRequest =>
  typeof v === "object" && v !== null && "onAuthRequired" in v;

const webRequestApi = (): typeof chrome.webRequest | undefined => {
  const wr: unknown = Reflect.get(chrome, "webRequest");
  return hasWebRequest(wr) ? wr : undefined;
};

/** Registers synchronously at service-worker startup whenever optional webRequest is already granted (MV3 wakeup requirement). */
export function registerBasicAuthEarly(): void {
  const wr = webRequestApi();
  if (!wr || listenerRegistered) return;
  wr.onAuthRequired.addListener(handleAuthRequired, { urls: BASIC_AUTH_URLS }, ["asyncBlocking"]);
  listenerRegistered = true;
}

export async function syncBasicAuthListener(): Promise<void> {
  const wr = webRequestApi();
  if (!wr) { listenerRegistered = false; return; }
  const enabled = (await getSettings()).basicAuth && (await chrome.permissions.contains(BASIC_AUTH_PERMS));
  if (enabled) registerBasicAuthEarly();
  else if (listenerRegistered) {
    wr.onAuthRequired.removeListener(handleAuthRequired);
    listenerRegistered = false;
    resetBasicAuthAttempts();
  }
}

export async function setBasicAuth(enabled: boolean): Promise<void> {
  const granted = await chrome.permissions.contains(BASIC_AUTH_PERMS);
  if (enabled && !granted) throw new Error("Permission for HTTP authentication was not granted");
  await updateSettings(() => ({ basicAuth: enabled }));
  // Remove listener before revoking permissions (revoking makes chrome.webRequest undefined).
  await syncBasicAuthListener();
  if (!enabled) await chrome.permissions.remove(BASIC_AUTH_PERMS).catch(() => undefined);
}

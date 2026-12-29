// Device data that tells what the user does: sites they never save on, which items they fill and open, and the
// generator's address. It is stored like the vault, encrypted with the user key (one EncString in
// storage.local "private"), so only an unlocked vault can read it. Every read and write needs the vault unlocked.
import { MIN_LIST_SIZE as MIN_WORDS } from "../shared/wordlists.ts";
import { asObject, asString } from "../shared/validate.ts";
import { lockEpoch, onLock } from "./lock.ts";
import { getLocal, removeLocal, setLocal, updateSettings } from "./store.ts";
import { BLOCK, seal, unseal } from "./seal.ts";

export interface LoginPasskeyMeta {
  credentialId: string;
  backupEligible?: boolean;
}

interface PrivateData {
  /** Hosts the save bar never asks about. */
  neverSave: string[];
  /** Hosts (and their subdomains) where the inline menu, page-load fill and passkey prompts stay away. */
  blocked: string[];
  /** cipher id -> epoch ms of the last user-gesture fill (page-load autofill prefers it, like the clients). */
  lastUsed: Record<string, number>;
  /** cipher id -> how often and when it was last opened in the popup ("Recently opened", "Most opened" sort). */
  opened: Record<string, { n: number; at: number }>;
  /**
   * Generator: its options (they tell how the user's passwords are built), the username generator's address
   * and catch-all domain, and how many words the custom passphrase list (storage.local "wordlist") has.
   */
  generator: { options: Record<string, string | number | boolean>; email: string; domain: string; wordlist: number };
  /** Background checks (watch.ts): when each last ran, the items last found exposed, the emergency requests seen. */
  watch: WatchState;
  /** Third-party sign-in provider remembered per host (e.g. Google / Apple / GitHub / Microsoft). */
  ssoProviders: Record<string, string>;
  /** Local metadata for Vaultwarden login passkeys added from this browser (keyed by server passkey UUID). */
  loginPasskeys: Record<string, LoginPasskeyMeta>;
}

export interface WatchState { leakAt: number; exposed: string[]; emergencyAt: number; seen: string[] }

/** What the generator screen gets: everything but the word list itself, which stays here. */
export type GeneratorPrefs = { options: Record<string, string | number | boolean>; email: string; domain: string; wordlist: number };

const MAX_NEVER_SAVE = 500;
const MAX_IDS = 500;
/** Exposed item ids: past the cap, the cut ones would come back as "new" leaks every week (watch.ts leakNews). */
const MAX_EXPOSED = 20_000;

const emptyWatch = (): WatchState => ({ leakAt: 0, exposed: [], emergencyAt: 0, seen: [] });
const empty = (): PrivateData => ({ neverSave: [], blocked: [], lastUsed: {}, opened: {}, generator: { options: {}, email: "", domain: "", wordlist: 0 }, watch: emptyWatch(), ssoProviders: {}, loginPasskeys: {} });

const stamp = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const ids = (v: unknown, max = MAX_IDS): string[] => (Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === "string").slice(0, max) : []);

function sanitizeWatch(v: unknown): WatchState {
  const rec = asObject(v);
  return rec ? { leakAt: stamp(rec.leakAt), exposed: ids(rec.exposed, MAX_EXPOSED), emergencyAt: stamp(rec.emergencyAt), seen: ids(rec.seen) } : emptyWatch();
}

/** Generator options are flat: short names, short values, a bounded count. */
function options(v: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const rec = asObject(v);
  if (!rec) return out;
  for (const [k, x] of Object.entries(rec).slice(0, 40)) {
    if (!/^[A-Za-z]{1,32}$/.test(k) || k === "email" || k === "domain" || k === "wordlist") continue;
    if (typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x)) || (typeof x === "string" && x.length <= 64)) out[k] = x;
  }
  return out;
}

// Without a trailing dot, as hostOf gives them: older builds stored "example.com." as typed, and could not remove it.
const sanitizeHosts = (l: unknown, stripPort = false): string[] => {
  if (!Array.isArray(l)) return [];
  const cleaned = l.flatMap((h: unknown) => {
    if (typeof h !== "string") return [];
    const s = (stripPort ? h.replace(/:\d+$/, "") : h).replace(/\.$/, "");
    return s ? [s] : [];
  });
  return [...new Set(cleaned)].slice(-MAX_NEVER_SAVE);
};

const newestEntries = <T>(m: Record<string, T>, at: (x: T) => number): Record<string, T> =>
  Object.fromEntries(Object.entries(m).toSorted((a, b) => at(b[1]) - at(a[1])).slice(0, MAX_IDS));

function sanitizeLastUsed(v: unknown): Record<string, number> {
  const rec = asObject(v);
  if (!rec) return {};
  const out: Record<string, number> = {};
  for (const [id, at] of Object.entries(rec)) if (typeof at === "number" && Number.isFinite(at)) out[id] = at;
  return newestEntries(out, (x) => x);
}

function sanitizeOpened(v: unknown): Record<string, { n: number; at: number }> {
  const rec = asObject(v);
  if (!rec) return {};
  const out: Record<string, { n: number; at: number }> = {};
  for (const [id, raw] of Object.entries(rec)) {
    const o = asObject(raw);
    if (o && typeof o.n === "number" && typeof o.at === "number" && Number.isFinite(o.n) && Number.isFinite(o.at)) out[id] = { n: o.n, at: o.at };
  }
  return newestEntries(out, (x) => x.at);
}

function sanitizeSsoProviders(v: unknown): Record<string, string> {
  const rec = asObject(v);
  if (!rec) return {};
  const out: Record<string, string> = {};
  for (const [host, p] of Object.entries(rec).slice(-MAX_NEVER_SAVE)) {
    if (host.length <= 253 && typeof p === "string" && p.length <= 32) out[host] = p;
  }
  return out;
}

const isValidCredId = (v: string): boolean => v.length > 0 && v.length <= 1024 && v.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(v);

function parseLoginPasskeyMeta(id: string, raw: unknown): LoginPasskeyMeta | undefined {
  const o = asObject(raw);
  const cred = typeof o?.credentialId === "string" ? o.credentialId : "";
  if (!id || id.length > 64 || !isValidCredId(cred)) return undefined;
  return {
    credentialId: cred,
    ...(typeof o?.backupEligible === "boolean" ? { backupEligible: o.backupEligible } : {}),
  };
}

function sanitizeLoginPasskeys(v: unknown): Record<string, LoginPasskeyMeta> {
  const rec = asObject(v);
  if (!rec) return {};
  const out: Record<string, LoginPasskeyMeta> = {};
  for (const [id, raw] of Object.entries(rec).slice(0, 20)) {
    const entry = parseLoginPasskeyMeta(id, raw);
    if (entry) out[id] = entry;
  }
  return out;
}

export function ssoProviderFor(priv: PrivateData | undefined, url: string): string | undefined {
  const host = pageHost(url);
  return host && priv && Object.hasOwn(priv.ssoProviders, host) ? priv.ssoProviders[host] : undefined;
}

/** Keeps only well-formed entries: the record is ours, but a damaged one must not break the callers. */
export function sanitize(v: unknown): PrivateData {
  const d = empty();
  const rec = asObject(v);
  if (!rec) return d;
  // The save bar of older builds stored the host with its port; the list holds host names (see hostOf).
  d.neverSave = sanitizeHosts(rec.neverSave, true);
  d.blocked = sanitizeHosts(rec.blocked);
  d.lastUsed = sanitizeLastUsed(rec.lastUsed);
  d.opened = sanitizeOpened(rec.opened);
  d.watch = sanitizeWatch(rec.watch);
  d.ssoProviders = sanitizeSsoProviders(rec.ssoProviders);
  d.loginPasskeys = sanitizeLoginPasskeys(rec.loginPasskeys);
  const gen = asObject(rec.generator);
  if (gen) {
    const n = gen.wordlist;
    d.generator = { options: options(gen.options), email: asString(gen.email), domain: asString(gen.domain), wordlist: typeof n === "number" && n > 0 ? Math.floor(n) : 0 };
  }
  return d;
}

/** Rebuildable cache of decrypted device policy (no vault secrets), scoped to the current lock epoch and ciphertext. */
let cached: { epoch: number; enc: string; data: PrivateData } | undefined;
onLock(() => {
  cached = undefined;
});

export async function readPrivate(): Promise<PrivateData> {
  const epoch = lockEpoch();
  const enc = await getLocal("private");
  if (!enc) return empty();
  if (cached && cached.epoch === epoch && cached.enc === enc) return structuredClone(cached.data);
  const [json] = await unseal([enc]);
  // An unreadable record must not be taken as empty and then written over: that would lose it.
  if (!json) throw new Error("private data could not be decrypted");
  try {
    const data = sanitize(JSON.parse(json));
    if (epoch === lockEpoch()) cached = { epoch, enc, data };
    return structuredClone(data);
  } catch {
    throw new Error("private data is damaged");
  }
}

/** Writes run one at a time, so two quick changes (two "never save" clicks) cannot undo each other. */
let writes: Promise<unknown> = Promise.resolve();

export function updatePrivate(change: (d: PrivateData) => void): Promise<PrivateData> {
  const write = async () => {
    const epoch = lockEpoch();
    const d = await readPrivate();
    change(d);
    const next = sanitize(d);
    const [enc] = await seal([JSON.stringify(next)], BLOCK.record);
    if (!enc) throw new Error("private data could not be encrypted");
    await setLocal("private", enc);
    if (epoch === lockEpoch()) cached = { epoch, enc, data: structuredClone(next) };
    return next;
  };
  const result = writes.then(write, write);
  writes = result.catch(() => undefined);
  return result;
}

/** After an unlock: moves what older builds kept in clear text (never-save hosts, last-used stamps) in here. */
export async function migratePrivate(): Promise<void> {
  const settings = asObject((await chrome.storage.local.get<{ settings?: unknown }>("settings")).settings);
  const rawLastUsed = (await chrome.storage.local.get<{ lastUsed?: unknown }>("lastUsed")).lastUsed;
  const hasNeverSave = settings?.neverSave !== undefined;
  const legacyHosts = Array.isArray(settings?.neverSave) ? settings.neverSave.filter((h: unknown): h is string => typeof h === "string") : [];
  const legacyUsed = sanitizeLastUsed(rawLastUsed);
  const hasLastUsed = rawLastUsed !== undefined;
  if (!hasNeverSave && !hasLastUsed) return;
  await updatePrivate((d) => {
    d.neverSave = [...d.neverSave, ...legacyHosts];
    d.lastUsed = { ...legacyUsed, ...d.lastUsed };
  });
  // Only once the encrypted copy is written does the clear-text one go.
  // Through the settings queue (which drops neverSave): a raw write could undo a settings change made meanwhile.
  if (hasNeverSave) await updateSettings(() => ({}));
  if (hasLastUsed) await chrome.storage.local.remove("lastUsed");
}

// ---------- site lists ----------

/** What the user typed ("example.com", a full URL) as a lower-case host name, or undefined if it is none. */
export function hostOf(input: string): string | undefined {
  const s = input.trim();
  if (!s || s.length > 253) return undefined;
  try {
    const u = new URL(/^[a-z][\w+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    // "example.com." is example.com (the URI matcher agrees): the dot must not slip past the blocked list.
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    return /^https?:$/.test(u.protocol) && (host.includes(".") || host === "localhost") ? host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A page's host as the site lists hold it (no port, no trailing dot). Unlike hostOf (typed input) it takes hosts
 * without a dot: an intranet page (`http://nas:5000`, `http://[fd00::5]`) can be blocked and never-saved too.
 */
export function pageHost(url: string): string | undefined {
  const u = URL.parse(url);
  return u && /^https?:$/.test(u.protocol) ? u.hostname.replace(/\.$/, "") || undefined : undefined;
}

/** Blocked hosts cover their subdomains. */
export const blockedHost = (host: string, blocked: string[]) => blocked.some((b) => host === b || host.endsWith(`.${b}`));

/**
 * Is the page's site blocked? The list is encrypted, so a locked vault cannot tell: then false, and the
 * caller offers no more than an unlock (which reveals nothing).
 */
export async function isBlocked(url: string, unlocked: boolean): Promise<boolean> {
  if (!unlocked) return false;
  const host = pageHost(url);
  return !!host && blockedHost(host, await readPrivate().then((d) => d.blocked, () => []));
}

// ---------- generator ----------

const MAX_WORDS = 100_000;

export const generatorPrefs = async (): Promise<GeneratorPrefs> => (await readPrivate()).generator;

export async function setGeneratorPrefs(change: { options?: Record<string, unknown>; email?: string; domain?: string }): Promise<GeneratorPrefs> {
  const updated = await updatePrivate((d) => {
    if (change.options) d.generator.options = options(change.options);
    if (change.email !== undefined) d.generator.email = change.email;
    if (change.domain !== undefined) d.generator.domain = change.domain;
  });
  return updated.generator;
}

/** One word per spelling whatever its case: "Elma" and "elma" capitalize to the same word, so they count once. */
const distinctWords = (words: string[]): string[] => [...new Map(words.map((w) => [w.toLowerCase(), w] as const)).values()];

/** Saves (or with "" removes) the custom passphrase list: one word per line, already cleaned by the popup. */
export async function setWordlist(text: string): Promise<GeneratorPrefs> {
  const words = distinctWords(text.split("\n").map((w) => w.trim()).filter((w) => w && w.length <= 24)).slice(0, MAX_WORDS);
  if (words.length && words.length < MIN_WORDS) throw new Error(`a word list needs at least ${MIN_WORDS} words`);
  if (words.length) {
    const [enc] = await seal([words.join("\n")], BLOCK.wordlist);
    if (!enc) throw new Error("the word list could not be encrypted");
    await setLocal("wordlist", enc);
  } else await removeLocal("wordlist");
  return (await updatePrivate((d) => (d.generator.wordlist = words.length))).generator;
}

/** Generator options for the worker, with the custom word list for a passphrase. */
export async function withWordlist(o: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (o.type !== "passphrase") return o;
  const enc = await getLocal("wordlist");
  if (!enc) return o;
  const [text] = await unseal([enc]);
  const words = distinctWords((text ?? "").split("\n").filter(Boolean)); // a list saved before case-blind dedupe
  return words.length >= MIN_WORDS ? { ...o, wordlist: words } : o;
}


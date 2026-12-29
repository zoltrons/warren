// WebAuthn RP ID validation, PSL loading, L3 Related Origin Requests (.well-known/webauthn), and silent passkey ops.
import { asObject } from "../shared/validate.ts";
import { isDirect, type PasskeyCall, type PasskeyCandidate, type PasskeyResult, type PasswordCandidate, type VaultItem } from "../shared/messages.ts";
import { readBytes } from "../transport/http.ts";
import { featureFlag } from "../transport/config.ts";
import { loadPsl, type Psl } from "../autofill/match.ts";
import { checkRpId, checkRorRpId } from "../offscreen/fido2.ts";
import { coreCall } from "./core.ts";
import { assertEpoch, lockEpoch } from "./lock.ts";
import { addNotice, clearStaleNotices } from "./notices.ts";
import { isBlocked } from "./private.ts";
import { repromptPending } from "./reprompt.ts";
import { getLocal, getSession, getSettings, getTabState, setTabState } from "./store.ts";
import { ensureLoaded, isUnlocked, putCipher } from "./vault.ts";

export interface RpScope {
  rpId: string;
  origin: string;
  relatedOrigin?: boolean;
}

/** WebAuthn's own wording for a refusal, the same for every reason. */
export const NOT_ALLOWED = "The operation either timed out or was not allowed.";
export const passkeyError = (name: string, message: string): PasskeyResult => ({ error: { name, message } });

export async function candidates(rp: RpScope, ids: string[]): Promise<PasskeyCandidate[]> {
  await ensureLoaded();
  return coreCall<PasskeyCandidate[]>({
    op: "passkeyCandidates", rpId: rp.rpId, origin: rp.origin, ids, ...(rp.relatedOrigin ? { relatedOrigin: true } : {}),
  });
}

/** WebAuthn L3 Related Origin Requests (.well-known/webauthn): bounded body, short cache, 5-label spec limit. */
const ROR_MAX_BYTES = 64 * 1024;
const ROR_TIMEOUT_MS = 3000;
const ROR_TTL_MS = 10 * 60_000;
const ROR_FAIL_TTL_MS = 60_000;
const ROR_MAX_LABELS = 5;
const ROR_MAX_CACHE = 64;

/**
 * Rebuildable cache of parsed `.well-known/webauthn` allowed origins (includes negative entries), by asking origin and
 * RP ID (`rorKey`): shared between sites, a quick answer would tell one that another had just asked for that RP ID.
 */
const rorCache = new Map<string, { at: number; ttl: number; origins: Set<string> }>();
const rorKey = (rpId: string, origin: string) => `${origin} ${rpId}`;
/** Deduplicates concurrent `.well-known/webauthn` fetches of one origin for the same RP ID. */
const rorInflight = new Map<string, Promise<Set<string>>>();

/** The suffix list shipped with the extension (a rebuildable cache: read again after a worker restart). */
export const publicSuffixes = (): Promise<Psl> => loadPsl(chrome.runtime.getURL("psl.json"));

function relatedOriginCandidate(item: string, list: Psl): { origin: string; label: string } | undefined {
  const u = URL.parse(item);
  if (!u || u.protocol !== "https:") return undefined;
  const host = u.hostname.toLowerCase();
  if (!host || /^[\d.]+$/.test(host) || host.startsWith("[") || list.isPublicSuffix(host)) return undefined;
  const label = list.baseDomain(host).split(".")[0];
  return label ? { origin: u.origin, label } : undefined;
}

/**
 * Parses a `.well-known/webauthn` JSON body per WebAuthn L3 §12.4.1 (Related Origin Requests):
 * only `https:` origins count, and at most 5 distinct eTLD+1 labels (the label before the public suffix) are kept.
 */
export function parseRelatedOrigins(body: string, list: Psl): Set<string> {
  const allowed = new Set<string>();
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return allowed;
  }
  const origins = asObject(raw)?.origins;
  // WebAuthn L3 §12.4.1: `origins` must be a sequence of strings; reject the whole document if any entry is not a string.
  if (!Array.isArray(origins) || !origins.every((x): x is string => typeof x === "string")) return allowed;
  const labels = new Set<string>();
  for (const item of origins) {
    const entry = relatedOriginCandidate(item, list);
    if (!entry) continue;
    if (!labels.has(entry.label)) {
      if (labels.size >= ROR_MAX_LABELS) continue;
      labels.add(entry.label);
    }
    allowed.add(entry.origin);
  }
  return allowed;
}

function rememberRor(key: string, origins: Set<string>, ttl: number): Set<string> {
  if (rorCache.size >= ROR_MAX_CACHE) rorCache.clear();
  rorCache.set(key, { at: Date.now(), ttl, origins });
  return origins;
}

async function fetchRelatedOrigins(rpId: string, origin: string, list: Psl): Promise<Set<string>> {
  const key = rorKey(rpId, origin);
  const hit = rorCache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.origins;
  const active = rorInflight.get(key);
  if (active) return active;
  const run = (async (): Promise<Set<string>> => {
    const empty = new Set<string>();
    try {
      // WebAuthn L3: no cookies, no redirects, no referrer, bounded body.
      const res = await fetch(`https://${rpId}/.well-known/webauthn`, {
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(ROR_TIMEOUT_MS),
      });
      // WebAuthn L3 §12.4.1: status must be 200 and MIME essence must be application/json.
      const mime = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (res.status !== 200 || mime !== "application/json") return rememberRor(key, empty, ROR_FAIL_TTL_MS);
      const bytes = await readBytes(res, ROR_MAX_BYTES);
      return rememberRor(key, parseRelatedOrigins(new TextDecoder().decode(bytes), list), ROR_TTL_MS);
    } catch {
      return rememberRor(key, empty, ROR_FAIL_TTL_MS);
    }
  })().finally(() => {
    if (rorInflight.get(key) === run) rorInflight.delete(key);
  });
  rorInflight.set(key, run);
  return run;
}

/**
 * Checked before any window opens. Accepts either a same-domain RP ID (`checkRpId`) or a WebAuthn L3
 * Related Origin Request verified via `https://<rpId>/.well-known/webauthn`. Anything else goes to the browser.
 */
export async function resolveRpId(rpId: string, origin: string): Promise<{ ok: true; relatedOrigin: boolean } | { ok: false }> {
  let list: Psl;
  try {
    list = await publicSuffixes();
  } catch {
    return { ok: false };
  }
  try {
    checkRpId(rpId, origin, (d) => list.isPublicSuffix(d));
    return { ok: true, relatedOrigin: false };
  } catch {
    // Not a registrable parent: try Related Origin Requests (https only, non-public-suffix domain).
  }
  try {
    checkRorRpId(rpId, origin, (d) => list.isPublicSuffix(d));
  } catch {
    return { ok: false };
  }
  const allowed = await fetchRelatedOrigins(rpId, new URL(origin).origin, list);
  return allowed.has(new URL(origin).origin) ? { ok: true, relatedOrigin: true } : { ok: false };
}

/** Rename / stale signals handled per tab and RP ID in one window: a site signals now and then, never in a loop. */
const RENAMES_PER_WINDOW = 3;
const STALE_PER_WINDOW = 6;
const RENAME_WINDOW_MS = 60_000;
/** Rebuildable cache: "kind tabId rpId" -> the window's start and the signals taken in it. */
const renames = new Map<string, { at: number; n: number }>();

export function renamedTooOften(tabId: number, rpId: string, kind: "details" | "stale" = "details"): boolean {
  const now = Date.now();
  for (const [k, w] of renames) if (now - w.at >= RENAME_WINDOW_MS) renames.delete(k);
  const key = `${kind} ${tabId} ${rpId}`;
  const w = renames.get(key) ?? { at: now, n: 0 };
  renames.set(key, w);
  return ++w.n > (kind === "stale" ? STALE_PER_WINDOW : RENAMES_PER_WINDOW);
}

type CreateCall = Extract<PasskeyCall, { kind: "create" }>;

/**
 * The algorithm of a new passkey, as the official clients choose it: ES384 (P-384) when the site accepts it and the
 * server turned on `p384-passkeys`, else ES256. The call comes back with `algs` narrowed to that one; undefined when
 * the site accepts only ES384 and the flag is off (the browser's to handle). The flag is asked only then, fresh.
 */
export async function withChosenAlg(call: CreateCall): Promise<CreateCall | undefined> {
  const { algs } = call.options;
  const server = algs.includes(-35) ? await getLocal("server") : undefined;
  const p384 = server ? await featureFlag(server.url, "p384-passkeys").catch(() => false) : false;
  const alg = p384 ? -35 : algs.find((a) => a === -7);
  return alg ? { ...call, options: { ...call.options, algs: [alg] } } : undefined;
}

/** passkeyCreate's curve for a call withChosenAlg narrowed. */
export const curveInput = (call: CreateCall): { p384?: true } => (call.options.algs[0] === -35 ? { p384: true } : {});

/** How long after the user had Warren fill a login a site may upgrade it to a passkey without asking (conditional create). */
const UPGRADE_WINDOW_MS = 5 * 60_000;
/** Tabs with a conditional create in flight: a second one at the same moment must not pass the `filled` check too. */
const upgrading = new Set<number>();

const canUpgradeItem = (item: VaultItem | undefined, userName: string): item is VaultItem =>
  Boolean(item && !item.readOnly && !item.failed && !item.hasPasskey && !repromptPending(item) && (!item.sub || item.sub.toLowerCase() === userName.toLowerCase()));

async function eligibleUpgradeItem(call: Extract<PasskeyCall, { kind: "create" }>, origin: string, rpId: string, tabId: number): Promise<VaultItem | undefined> {
  const o = call.options;
  if (o.userVerification === "required" || !(await isUnlocked()) || (await isBlocked(origin, true))) return undefined;
  const filled = await getTabState("filled", tabId);
  if (!filled || filled.origin !== origin || Date.now() - filled.at > UPGRADE_WINDOW_MS) return undefined;
  await setTabState("filled", tabId, undefined); // one passkey per sign-in
  await ensureLoaded();
  const item = await coreCall<VaultItem>({ op: "cipherSummary", id: filled.itemId }).catch(() => undefined);
  if (!canUpgradeItem(item, o.user.name)) return undefined;
  if (o.exclude.length && (await candidates({ rpId, origin }, o.exclude)).length) return undefined;
  return item;
}

/**
 * Conditional create, the automatic passkey upgrade a site starts after a password sign-in: no window, no gesture.
 * Only right after Warren mediated that sign-in, once per fill, with neither UP nor UV, and a notification says so.
 */
export async function conditionalCreate(call: Extract<PasskeyCall, { kind: "create" }>, origin: string, rpId: string, tabId: number): Promise<PasskeyResult> {
  const refuse = passkeyError("NotAllowedError", NOT_ALLOWED);
  if (upgrading.has(tabId)) return refuse;
  upgrading.add(tabId);
  try {
    const epoch = lockEpoch();
    const item = await eligibleUpgradeItem(call, origin, rpId, tabId);
    // The server is asked for the flag only now: a page cannot make a refused upgrade send a request.
    const chosen = item && (await withChosenAlg(call));
    if (!item || !chosen) return refuse;
    const o = call.options;
    const r = await coreCall<{ cipher: Record<string, unknown>; response: Record<string, unknown> }>({
      op: "passkeyCreate",
      input: { origin, rpId, rpName: o.rpName, challenge: o.challenge, user: o.user, discoverable: o.discoverable, uv: false, up: false, ...curveInput(chosen), ...(o.prf ? { prf: o.prf } : {}) },
      itemId: item.id,
    });
    await putCipher(r.cipher, () => assertEpoch(epoch));
    void addNotice({ kind: "passkeyUpgraded", itemId: item.id, rpId }, {
      title: chrome.i18n.getMessage("passkeyUpgradedTitle"),
      message: chrome.i18n.getMessage("passkeyUpgradedNote", [item.name || rpId, o.user.name]),
    });
    return { credential: r.response };
  } catch {
    return refuse;
  } finally {
    upgrading.delete(tabId);
  }
}

export async function handleDetailsSignal(call: Extract<PasskeyCall, { kind: "details" }>, tabId: number, rp: RpScope): Promise<PasskeyResult> {
  // Signal API, no window and no answer the page reads: only an unlocked vault learns the new name.
  if (renamedTooOften(tabId, rp.rpId) || !(await isUnlocked())) return { fallback: true };
  const epoch = lockEpoch();
  await ensureLoaded();
  const items = await coreCall<Record<string, unknown>[]>({
    op: "passkeyDetails", rpId: rp.rpId, origin: rp.origin, userHandle: call.options.user.id,
    name: call.options.user.name, displayName: call.options.user.displayName,
    ...(rp.relatedOrigin ? { relatedOrigin: true } : {}),
  }).catch(() => []);
  for (const item of items) await putCipher(item, () => assertEpoch(epoch)).catch(() => undefined);
  return { fallback: true };
}

/** Direct editable logins on `origin` that a new passkey can join. */
export async function joinableLogins(origin: string): Promise<PasskeyCandidate[]> {
  await ensureLoaded();
  const { defaultUriMatch } = await getSettings();
  const items = await coreCall<VaultItem[]>({ op: "matchUri", url: origin, defaultMatch: defaultUriMatch });
  return items
    .filter((i) => !i.readOnly && !i.failed && isDirect(i))
    .map((i) => ({ itemId: i.id, name: i.name, userName: i.sub, credentialId: "", ...(i.hasPasskey ? { replaces: true } : {}) }));
}

/** Direct login matches with a username and password, for Immediate UI (`password: true`) on the page's own origin. */
export async function passwordCandidates(origin: string): Promise<PasswordCandidate[]> {
  await ensureLoaded();
  const { defaultUriMatch } = await getSettings();
  const items = await coreCall<VaultItem[]>({ op: "matchUri", url: origin, defaultMatch: defaultUriMatch });
  return items
    .filter((i) => i.type === 1 && !i.failed && !i.noPassword && Boolean(i.sub) && isDirect(i))
    .map((i) => ({ itemId: i.id, name: i.name, userName: i.sub }));
}

/** Flags passkeys the site reported removed (never hidden, SECURITY 11c) and lists non-stale ones first. */
export async function markStaleCandidates(list: PasskeyCandidate[], rpId: string): Promise<PasskeyCandidate[]> {
  if (!list.length) return list;
  const wantRp = rpId.toLowerCase();
  const stale = new Set(
    ((await getSession()).notices ?? []).flatMap((n) => (n.kind === "passkeyStale" && n.rpId.toLowerCase() === wantRp ? [n.itemId] : [])),
  );
  if (!stale.size) return list;
  const tagged = list.map((c) => (stale.has(c.itemId) ? { ...c, stale: true } : c));
  return [...tagged.filter((c) => !c.stale), ...tagged.filter((c) => c.stale)];
}

/**
 * Signal API: the site no longer accepts a passkey (`signalUnknownCredential`) or names every one it still accepts for
 * an account (`signalAllAcceptedCredentials`). A page script could send either to hide the user's passkeys, so nothing
 * is removed: disowned items get one notice (SECURITY 11c), and re-accepted items have their stale notice cleared.
 */
export async function handleStaleSignal(call: Extract<PasskeyCall, { kind: "signal" }>, tabId: number, rp: RpScope): Promise<PasskeyResult> {
  const o = call.options;
  const asked = o.unknown !== undefined || (o.user !== undefined && o.accepted !== undefined);
  if (!asked || renamedTooOften(tabId, rp.rpId, "stale") || !(await isUnlocked())) return { fallback: true };
  await ensureLoaded();
  const res = await coreCall<{ stale: string[]; accepted: string[] }>({
    op: "passkeyStale", rpId: rp.rpId, origin: rp.origin, ...(rp.relatedOrigin ? { relatedOrigin: true } : {}),
    ...(o.unknown !== undefined ? { unknown: o.unknown } : { userHandle: o.user, accepted: o.accepted }),
  }).catch(() => ({ stale: [], accepted: [] }));
  await clearStaleNotices(res.accepted, rp.rpId);
  const known = new Set(((await getSession()).notices ?? []).flatMap((n) => (n.kind === "passkeyStale" ? [n.itemId] : [])));
  for (const itemId of res.stale) if (!known.has(itemId)) await addNotice({ kind: "passkeyStale", itemId, rpId: rp.rpId });
  return { fallback: true };
}

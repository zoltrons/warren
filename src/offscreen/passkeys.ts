// Passkey index, candidate lookup, WebAuthn assertion signing, Signal API updates, and credential creation.
import type { PasskeyCandidate } from "../shared/messages.ts";
import { b64u } from "../shared/url.ts";
import { asObject as o, asString as s, ciKey } from "../shared/validate.ts";
import * as fido2 from "./fido2.ts";
import { getAnyCipher, getLiveCipher, getPsl, type IndexedPasskey, type Json, jsonList, store } from "./store-state.ts";
import { getCipher, prepareSave, summary } from "./vault.ts";

const MAX_ALLOW_IDS = 64;

const checkRp = async (rpId: string, origin: string, relatedOrigin = false): Promise<void> => {
  const p = await getPsl();
  if (relatedOrigin) fido2.checkRorRpId(rpId, origin, (d) => p.isPublicSuffix(d));
  else fido2.checkRpId(rpId, origin, (d) => p.isPublicSuffix(d));
};

function credentialId(cred: Json): string | undefined {
  try {
    return b64u(fido2.credentialIdBytes(s(cred.credentialId)));
  } catch {
    return undefined;
  }
}

function getPasskeyIndex(): Map<string, IndexedPasskey[]> {
  if (store.passkeyIndex) return store.passkeyIndex;
  const idx = new Map<string, IndexedPasskey[]>();
  for (const c of store.ciphers?.values() ?? []) {
    if (Number(c.type) !== 1) continue;
    const creds = jsonList(o(c.login)?.fido2Credentials);
    const itemId = s(c.id);
    const name = s(c.name);
    for (const cred of creds) {
      const rp = s(cred.rpId).toLowerCase();
      const id = rp ? credentialId(cred) : undefined;
      if (id === undefined) continue;
      const bucket = idx.get(rp) ?? [];
      if (!bucket.length) idx.set(rp, bucket);
      bucket.push({ itemId, name, userName: s(cred.userName), credentialId: id, discoverable: s(cred.discoverable) !== "false" });
    }
  }
  store.passkeyIndex = idx;
  return idx;
}

export async function passkeyCandidates(rpId: string, origin: string, ids: string[], relatedOrigin = false): Promise<PasskeyCandidate[]> {
  if (!store.ciphers) throw new Error("vault not loaded");
  await checkRp(rpId, origin, relatedOrigin);
  const bucket = getPasskeyIndex().get(rpId.toLowerCase());
  if (!bucket?.length) return [];
  const allow = ids.length ? new Set(ids.slice(0, MAX_ALLOW_IDS)) : undefined;
  const out: PasskeyCandidate[] = [];
  for (const entry of bucket) {
    if (allow ? !allow.has(entry.credentialId) : !entry.discoverable) continue;
    out.push({ itemId: entry.itemId, name: entry.name, userName: entry.userName, credentialId: entry.credentialId });
  }
  return out;
}

export async function passkeyAssert(req: {
  itemId: string;
  credentialId: string;
  rpId: string;
  origin: string;
  challenge: string;
  uv: boolean;
  topOrigin?: string;
  relatedOrigin?: boolean;
  prf?: fido2.PrfEval;
}): Promise<Json> {
  const { itemId, credentialId: wanted, rpId, origin, challenge, uv, topOrigin, relatedOrigin = false, prf } = req;
  await checkRp(rpId, origin, relatedOrigin);
  const creds = jsonList(o(getLiveCipher(itemId).login)?.fido2Credentials);
  const wantRp = rpId.toLowerCase();
  const cred = creds.find((x) => s(x.rpId).toLowerCase() === wantRp && credentialId(x) === wanted);
  if (!cred) throw new Error("passkey not found");
  const counter = Number(s(cred.counter)) || 0;
  if (counter === 0 || summary(getAnyCipher(itemId)).readOnly) return fido2.assert(cred, { origin, challenge, uv, topOrigin, prf });
  const next = { ...cred, [ciKey(cred, "counter")]: String(counter + 1) };
  const item = structuredClone(getLiveCipher(itemId));
  const login = o(item.login);
  if (login) login.fido2Credentials = creds.map((x) => (x === cred ? next : x));
  return { ...(await fido2.assert(next, { origin, challenge, uv, topOrigin, prf })), cipher: prepareSave(item) };
}

function updateCipherPasskeys(c: Json, wantRp: string, normHandle: string, name: string, displayName: string): Json | undefined {
  const creds = jsonList(o(c.login)?.fido2Credentials);
  if (Number(c.type) !== 1 || !creds.length || summary(c).readOnly) return undefined;
  const next: Json[] = [];
  let changed = false;
  for (const x of creds) {
    const sameCred = s(x.rpId).toLowerCase() === wantRp && s(x.userHandle).replace(/=+$/, "") === normHandle;
    if (sameCred && (s(x.userName) !== name || s(x.userDisplayName) !== displayName)) {
      changed = true;
      next.push({ ...x, [ciKey(x, "userName")]: name, [ciKey(x, "userDisplayName")]: displayName });
    } else next.push(x);
  }
  if (!changed) return undefined;
  const item = structuredClone(c);
  const login = o(item.login);
  if (login) login.fido2Credentials = next;
  return prepareSave(item);
}

export async function passkeyDetails(req: {
  rpId: string;
  origin: string;
  userHandle: string;
  name: string;
  displayName: string;
  relatedOrigin?: boolean;
}): Promise<Json[]> {
  const { rpId, origin, userHandle, name, displayName, relatedOrigin = false } = req;
  if (!store.ciphers) throw new Error("vault not loaded");
  await checkRp(rpId, origin, relatedOrigin);
  const wantRp = rpId.toLowerCase();
  const normHandle = userHandle.replace(/=+$/, "");
  const out: Json[] = [];
  for (const c of store.ciphers.values()) {
    const updated = updateCipherPasskeys(c, wantRp, normHandle, name, displayName);
    if (updated) out.push(updated);
  }
  return out;
}

export async function passkeyCreate(input: fido2.CreateInput, itemId?: string): Promise<{ cipher: Json; response: Json; undo?: Json }> {
  await checkRp(input.rpId, input.origin, input.relatedOrigin);
  const base: Json = itemId
    ? getCipher(itemId)
    : { type: 1, name: input.rpName || input.rpId, login: { username: input.user.name, uris: [{ uri: input.origin, match: null }] } };
  const { fido2Credential, response } = await fido2.createCredential(input);
  const cipher = prepareSave({ ...base, login: { ...o(base.login), fido2Credentials: [fido2Credential] } });
  return { cipher, response, ...(itemId && summary(getAnyCipher(itemId)).hasPasskey ? { undo: prepareSave(base) } : {}) };
}

type StaleState = "stale" | "accepted" | undefined;

function classifyStale(req: { unknown?: string; userHandle?: string; accepted?: string[] }): (x: Json) => StaleState {
  if (req.unknown !== undefined) return (x) => (credentialId(x) === req.unknown ? "stale" : undefined);
  const handle = (req.userHandle ?? "").replace(/=+$/, "");
  const accepted = new Set(req.accepted ?? []);
  return (x) => {
    const id = credentialId(x);
    if (s(x.userHandle).replace(/=+$/, "") !== handle || id === undefined) return undefined;
    return accepted.has(id) ? "accepted" : "stale";
  };
}

function cipherStaleState(c: Json, wantRp: string, match: (x: Json) => StaleState): StaleState {
  if (Number(c.type) !== 1 || c.failed) return undefined;
  const states = jsonList(o(c.login)?.fido2Credentials)
    .filter((x) => s(x.rpId).toLowerCase() === wantRp)
    .map(match);
  if (states.includes("stale")) return "stale";
  return states.includes("accepted") ? "accepted" : undefined;
}

/**
 * Items holding a passkey for `rpId` the site disowns (`stale`), or still accepts for `userHandle` (`accepted`,
 * reconciling earlier stale notices). Read-only: the user decides whether to remove any passkey.
 */
export async function passkeyStale(req: {
  rpId: string;
  origin: string;
  relatedOrigin?: boolean;
  unknown?: string;
  userHandle?: string;
  accepted?: string[];
}): Promise<{ stale: string[]; accepted: string[] }> {
  await checkRp(req.rpId, req.origin, req.relatedOrigin ?? false);
  const wantRp = req.rpId.toLowerCase();
  const match = classifyStale(req);
  const stale = new Set<string>();
  const accepted = new Set<string>();
  for (const c of store.ciphers?.values() ?? []) {
    const state = cipherStaleState(c, wantRp, match);
    if (state === "stale") stale.add(s(c.id));
    else if (state === "accepted") accepted.add(s(c.id));
  }
  return { stale: [...stale], accepted: [...accepted] };
}

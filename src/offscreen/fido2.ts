// Passkey authenticator, run in the crypto worker. Credentials live in Login items as
// `login.fido2Credentials[]`, using exactly the fields of the SDK's CipherFido2CredentialModel
// (bitwarden-api-api) so the SDK and the official clients read and write the same records:
// credentialId, keyType, keyAlgorithm, keyCurve, keyValue, rpId, rpName, userHandle, userName,
// userDisplayName, counter, discoverable, creationDate (all EncStrings except creationDate).
// The SDK at the pinned rev has no WebAuthn authenticator (the official browser extension
// implements WebAuthn in TypeScript as well), so ES256 lives here: ECDSA P-256 via WebCrypto, and the
// private key never leaves the worker.
import { b64u, isLoopback } from "../shared/url.ts";
import { asString as s, ci } from "../shared/validate.ts";

type Json = Record<string, unknown>;

const fromB64u = (v: string) => Uint8Array.fromBase64(v, { alphabet: "base64url" });

const isIp = (host: string) => /^[\d.]+$/.test(host) || host.startsWith("[");
const isLabelled = (id: string) => id.split(".").every(Boolean);

/** Bitwarden stores 16-byte ids as GUID strings, anything else as "b64.<base64url>". */
export function credentialIdBytes(id: string): Uint8Array {
  if (id.startsWith("b64.")) return fromB64u(id.slice(4));
  const hex = id.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("bad credential id");
  return Uint8Array.fromHex(hex);
}

/** WebAuthn: the RP ID must be the origin's host or a registrable parent of it, on a secure origin. */
export function checkRpId(rpId: string, origin: string, isPublicSuffix: (d: string) => boolean): void {
  const u = new URL(origin);
  const host = u.hostname.toLowerCase();
  // WebAuthn treats loopback as a secure context (dev servers on http).
  const secure = u.protocol === "https:" || isLoopback(host);
  const id = rpId.toLowerCase();
  // A public suffix ("com", "co.uk", "github.io") is never a registrable domain, so nothing may be
  // scoped to it - not even when it is the page's own host. Loopback names are the exception: they are
  // their own host and no rule lists them. An empty label ("com.", a dotted host's "co.uk.") would slip past the
  // suffix list, which knows only the dotless names: such an id is refused outright.
  const labelled = isLabelled(id);
  // An IP address has no parent domain: "1.1" is not a parent of 192.168.1.1 (nor of 10.0.1.1).
  if (!secure || !labelled || !(host === id || (!isIp(host) && host.endsWith(`.${id}`))) || (isPublicSuffix(id) && !isLoopback(id)))
    throw new Error("SecurityError: the relying party id is not valid for this origin");
}

/** WebAuthn L3 Related Origin Requests: `rpId` is a valid non-public-suffix domain and `origin` is `https://`. */
export function checkRorRpId(rpId: string, origin: string, isPublicSuffix: (d: string) => boolean): void {
  const id = rpId.toLowerCase();
  const host = URL.parse(`https://${id}`);
  const valid =
    new URL(origin).protocol === "https:" &&
    host?.hostname === id &&
    host.href === `https://${id}/` &&
    id.includes(".") &&
    isLabelled(id) &&
    !isIp(id) &&
    !isPublicSuffix(id) &&
    !isLoopback(id);
  if (!valid) throw new Error("SecurityError: the relying party id is not valid for a related origin request");
}

function cborHead(major: number, n: number): number[] {
  if (n < 24) return [(major << 5) | n];
  if (n < 256) return [(major << 5) | 24, n];
  return [(major << 5) | 25, n >> 8, n & 255];
}

// Minimal CBOR encoder: unsigned/negative ints, text, bytes, maps. Enough for attestation objects and COSE keys.
function cbor(v: unknown): number[] {
  if (typeof v === "number") return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    return [...cborHead(3, b.length), ...b];
  }
  if (v instanceof Uint8Array) return [...cborHead(2, v.length), ...v];
  if (v instanceof Map) return [...cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [...cbor(k), ...cbor(x)])];
  throw new Error("cbor: unsupported value");
}

function derInt(b: Uint8Array): number[] {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const v = b.subarray(i);
  return (v[0] ?? 0) & 0x80 ? [0x02, v.length + 1, 0, ...v] : [0x02, v.length, ...v];
}

/** ECDSA raw r||s (WebCrypto) to the DER encoding WebAuthn signatures use. */
export function derSignature(raw: Uint8Array): Uint8Array {
  const half = raw.length / 2; // r || s: 32 bytes each for P-256, 48 for P-384
  const body = [...derInt(raw.subarray(0, half)), ...derInt(raw.subarray(half))];
  return new Uint8Array([0x30, body.length, ...body]);
}

const sha256 = async (b: Uint8Array<ArrayBuffer> | string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", typeof b === "string" ? new TextEncoder().encode(b) : b));

// Flags: UP, UV only when the user was verified for this request, and BE | BS because the credential syncs through
// the vault. AT is added on creation.
const flags = (uv: boolean, up = true) => (up ? 0x01 : 0) | (uv ? 0x04 : 0) | 0x08 | 0x10;
const AT = 0x40;
// Bitwarden's AAGUID: the passkey lives in a Bitwarden vault and the official apps serve it too, so sites that name
// providers by AAGUID (passkey-authenticator-aaguids) show "Bitwarden" rather than an unknown authenticator.
const AAGUID = new Uint8Array([0xd5, 0x48, 0x82, 0x6e, 0x79, 0xb4, 0xdb, 0x40, 0xa3, 0xd8, 0x11, 0x11, 0x6f, 0x7e, 0x83, 0x49]); // d548826e-79b4-db40-a3d8-11116f7e8349

async function authData(rpId: string, flagBits: number, counter: number, attested: number[] = []): Promise<Uint8Array> {
  return new Uint8Array([...(await sha256(rpId)), flagBits, counter >>> 24, (counter >> 16) & 255, (counter >> 8) & 255, counter & 255, ...attested]);
}

/** `topOrigin`: set only for a call from a frame that is not same-origin with its ancestors (WebAuthn L3). */
const clientData = (type: "webauthn.create" | "webauthn.get", challenge: string, origin: string, topOrigin?: string) =>
  new TextEncoder().encode(JSON.stringify(topOrigin ? { type, challenge, origin, crossOrigin: true, topOrigin } : { type, challenge, origin, crossOrigin: false }));

/** PRF inputs for one credential (base64url), WebAuthn's `prf.eval`. */
export interface PrfEval { first: string; second?: string }

const PRF_CONTEXT = new TextEncoder().encode("WebAuthn PRF\0");
const PRF_KEY_LABEL = new TextEncoder().encode("warren webauthn prf v1");

/**
 * The PRF extension (hmac-secret): HMAC-SHA-256 under a key derived from the credential's private key, over
 * SHA-256("WebAuthn PRF" || 0 || input) as WebAuthn salts it. Derived, not stored: Bitwarden's credential record has
 * no field for it, and every copy of the passkey (another device, an export) gives the same output.
 */
export async function prfResults(keyValue: string, ev: PrfEval): Promise<PrfEval> {
  const base = await crypto.subtle.importKey("raw", fromB64u(keyValue), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derived = await crypto.subtle.sign("HMAC", base, PRF_KEY_LABEL);
  const key = await crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const one = async (input: string) => b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, await sha256(new Uint8Array([...PRF_CONTEXT, ...fromB64u(input)])))));
  return ev.second === undefined ? { first: await one(ev.first) } : { first: await one(ev.first), second: await one(ev.second) };
}

export interface CreateInput {
  origin: string;
  rpId: string;
  rpName: string;
  /** base64url */
  challenge: string;
  user: { id: string; name: string; displayName: string };
  discoverable: boolean;
  uv: boolean;
  /** UP: false only for a conditional create (no user gesture). */
  up?: boolean;
  /** The top-level origin, for a call from a cross-origin frame. */
  topOrigin?: string;
  /** ES384 (P-384) instead of ES256 (P-256). */
  p384?: boolean;
  /** True only after the service worker verified `origin` in `https://<rpId>/.well-known/webauthn`. */
  relatedOrigin?: boolean;
  /** The site asked for the PRF extension, with inputs to evaluate at once or none. */
  prf?: { eval?: PrfEval };
}

/** New ES256 (or ES384) credential: the stored fido2Credential plus the attestation response for the page. */
export async function createCredential(i: CreateInput) {
  // COSE: alg ES256 -7 / ES384 -35, crv P-256 1 / P-384 2.
  const { namedCurve, alg, crv } = i.p384 ? { namedCurve: "P-384", alg: -35, crv: 2 } : { namedCurve: "P-256", alg: -7, crv: 1 };
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve }, true, ["sign"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)); // 0x04 || x || y
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const credentialId = crypto.randomUUID();
  const rawId = credentialIdBytes(credentialId);
  const half = (pub.length - 1) / 2;
  const cose = new Map<number, unknown>([[1, 2], [3, alg], [-1, crv], [-2, pub.subarray(1, 1 + half)], [-3, pub.subarray(1 + half)]]);
  const rpId = i.rpId.toLowerCase();
  const data = await authData(rpId, flags(i.uv, i.up !== false) | AT, 0, [...AAGUID, rawId.length >> 8, rawId.length & 255, ...rawId, ...cbor(cose)]);
  const attestationObject = new Uint8Array(cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", data]])));
  return {
    fido2Credential: {
      credentialId,
      keyType: "public-key",
      keyAlgorithm: "ECDSA",
      keyCurve: namedCurve,
      keyValue: b64u(pkcs8),
      rpId,
      rpName: i.rpName,
      userHandle: i.user.id,
      userName: i.user.name,
      userDisplayName: i.user.displayName,
      counter: "0",
      discoverable: String(i.discoverable),
      creationDate: new Date().toISOString(),
    },
    response: {
      id: b64u(rawId),
      clientDataJSON: b64u(clientData("webauthn.create", i.challenge, i.origin, i.topOrigin)),
      attestationObject: b64u(attestationObject),
      authenticatorData: b64u(data),
      publicKey: b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))),
      publicKeyAlgorithm: alg,
      transports: ["internal", "hybrid"],
      // Reported back through getClientExtensionResults(): tells the site the passkey is discoverable.
      credProps: { rk: i.discoverable },
      ...(i.prf ? { prf: { enabled: true, ...(i.prf.eval ? { results: await prfResults(b64u(pkcs8), i.prf.eval) } : {}) } } : {}),
    },
  };
}

/** Signing curve of a stored credential: Bitwarden clients may create ES384 (P-384) passkeys; Warren creates P-256. */
const curveOf = (cred: Json) => (s(ci(cred, "keyCurve")) === "P-384" ? { namedCurve: "P-384", hash: "SHA-384" } : { namedCurve: "P-256", hash: "SHA-256" });

/** Assertion with a stored credential. Bitwarden keeps synced counters at 0, so we do too. */
export async function assert(cred: Json, req: { origin: string; challenge: string; uv: boolean; topOrigin?: string; prf?: PrfEval }) {
  const { origin, challenge, uv, topOrigin, prf } = req;
  const { namedCurve, hash } = curveOf(cred);
  const key = await crypto.subtle.importKey("pkcs8", fromB64u(s(ci(cred, "keyValue"))), { name: "ECDSA", namedCurve }, false, ["sign"]);
  const data = await authData(s(ci(cred, "rpId")).toLowerCase(), flags(uv), Number(s(ci(cred, "counter"))) || 0);
  const cd = clientData("webauthn.get", challenge, origin, topOrigin);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash }, key, new Uint8Array([...data, ...(await sha256(cd))])));
  return {
    id: b64u(credentialIdBytes(s(ci(cred, "credentialId")))),
    clientDataJSON: b64u(cd),
    authenticatorData: b64u(data),
    signature: b64u(derSignature(sig)),
    userHandle: s(ci(cred, "userHandle")) || null,
    ...(prf ? { prf: { results: await prfResults(s(ci(cred, "keyValue")), prf) } } : {}),
  };
}

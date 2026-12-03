// Log in with a passkey (Vaultwarden after 1.37.5): the WebAuthn half, which needs a document (popup, tab or side
// panel). The RP ID is the server's domain, which an extension may claim for a host it has permission for
// (Chromium 122+); the server must list Warren's origin in PASSKEY_LOGIN_EXTRA_ORIGINS.
//
// The PRF extension, with the salt every Bitwarden client uses (SHA-256 of "passwordless-login", bitwarden-fido
// `device_auth_key.rs`), gives the 32 bytes whose key opens the passkey's key set. They go to the crypto worker,
// never to the server: the assertion sent there is rebuilt field by field, without the extension results.
import type { PasskeyAssertion, PasskeyAttestation } from "../shared/messages.ts";
import { t } from "./dom.ts";

type Json = Record<string, unknown>;
type PrfResults = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };

const PRF_SALT = crypto.subtle.digest("SHA-256", new TextEncoder().encode("passwordless-login"));

/** webauthn-rs writes absent members as null, which the JSON parsers refuse. */
const withoutNulls = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(withoutNulls) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, withoutNulls(x)])) : v;

function friendly(e: unknown): Error {
  if (e instanceof DOMException && e.name === "NotAllowedError") return new Error(t("biometricCancelled"));
  if (e instanceof DOMException && (e.name === "SecurityError" || e.name === "NotSupportedError")) return new Error(t("passkeyLoginUnavailable", e.message));
  return e instanceof Error ? e : new Error(String(e));
}

const prfOf = (c: PublicKeyCredential) => (c.getClientExtensionResults() as PrfResults).prf;

async function assert(publicKey: PublicKeyCredentialRequestOptions): Promise<PublicKeyCredential> {
  publicKey.userVerification = "required"; // the PRF output differs with and without it: always the same one
  publicKey.extensions = { ...publicKey.extensions, prf: { eval: { first: await PRF_SALT } } } as AuthenticationExtensionsClientInputs;
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  } catch (e) {
    throw friendly(e);
  }
  if (!c) throw new Error(t("biometricCancelled"));
  return c;
}

const prfBase64 = (first: ArrayBuffer | undefined): string => {
  if (!first) throw new Error(t("passkeyNoPrf"));
  return new Uint8Array(first).toBase64();
};

/** The assertion for the server's login challenge, and the PRF output for the crypto worker. */
export async function passkeyAssertion(options: Json): Promise<{ deviceResponse: PasskeyAssertion; prf: string }> {
  const c = await assert(PublicKeyCredential.parseRequestOptionsFromJSON(withoutNulls(options) as PublicKeyCredentialRequestOptionsJSON));
  const prf = prfBase64(prfOf(c)?.results?.first);
  const j = c.toJSON() as AuthenticationResponseJSON;
  const { authenticatorData, clientDataJSON, signature, userHandle } = j.response;
  return { deviceResponse: { id: j.id, rawId: j.rawId, type: "public-key", response: { authenticatorData, clientDataJSON, signature, userHandle } }, prf };
}

/** A new login passkey for the server's registration challenge, with its PRF output (refused without one). */
export async function passkeyRegistration(options: Json): Promise<{ deviceResponse: PasskeyAttestation; prf: string }> {
  const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(withoutNulls(options) as PublicKeyCredentialCreationOptionsJSON);
  publicKey.extensions = { ...publicKey.extensions, prf: { eval: { first: await PRF_SALT } } } as AuthenticationExtensionsClientInputs;
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  } catch (e) {
    throw friendly(e);
  }
  if (!c) throw new Error(t("biometricCancelled"));
  const created = prfOf(c);
  if (created?.enabled === false) throw new Error(t("passkeyNoPrf"));
  // Many authenticators only evaluate the PRF on an assertion: ask the new passkey once, as a login would.
  const first =
    created?.results?.first ??
    prfOf(await assert({ challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: publicKey.rp.id, allowCredentials: [{ type: "public-key", id: c.rawId }] }))?.results?.first;
  const j = c.toJSON() as RegistrationResponseJSON;
  const { attestationObject, clientDataJSON } = j.response;
  return { deviceResponse: { id: j.id, rawId: j.rawId, type: "public-key", response: { attestationObject, clientDataJSON } }, prf: prfBase64(first) };
}

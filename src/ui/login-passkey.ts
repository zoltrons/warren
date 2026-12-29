// Log in with a passkey (Vaultwarden after 1.37.5): the WebAuthn half, which needs a document (popup, tab or side
// panel). The RP ID is the server's domain, which an extension may claim for a host it has permission for
// (Chromium 122+); the server must list Warren's origin in PASSKEY_LOGIN_EXTRA_ORIGINS.
//
// The PRF extension, with the salt every Bitwarden client uses (SHA-256 of "passwordless-login", bitwarden-fido
// `device_auth_key.rs`), gives the 32 bytes whose key opens the passkey's key set. They go to the crypto worker,
// never to the server: the assertion sent there is rebuilt field by field, without the extension results.
import type { PasskeyAssertion, PasskeyAttestation } from "../shared/messages.ts";
import { errMsg, isRecord, t } from "./dom.ts";

type Json = Record<string, unknown>;

const PRF_SALT = crypto.subtle.digest("SHA-256", new TextEncoder().encode("passwordless-login"));

/** webauthn-rs writes absent members as null, which the JSON parsers refuse. */
function withoutNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutNulls);
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, withoutNulls(x)]));
  return v;
}

function friendly(e: unknown): Error {
  if (e instanceof DOMException && e.name === "NotAllowedError") return new Error(t("biometricCancelled"));
  if (e instanceof DOMException && (e.name === "SecurityError" || e.name === "NotSupportedError")) return new Error(t("passkeyLoginUnavailable", e.message));
  return new Error(errMsg(e));
}

async function assert(publicKey: PublicKeyCredentialRequestOptions): Promise<PublicKeyCredential> {
  publicKey.userVerification = "required"; // the PRF output differs with and without it: always the same one
  publicKey.extensions = { ...publicKey.extensions, prf: { eval: { first: await PRF_SALT } } };
  let c: Credential | null;
  try {
    c = await navigator.credentials.get({ publicKey });
  } catch (e) {
    throw friendly(e);
  }
  if (!(c instanceof PublicKeyCredential)) throw new Error(t("biometricCancelled"));
  return c;
}

const prfBase64 = (first: BufferSource | undefined): string => {
  if (!first) throw new Error(t("passkeyNoPrf"));
  const bytes = ArrayBuffer.isView(first) ? new Uint8Array(first.buffer, first.byteOffset, first.byteLength) : new Uint8Array(first);
  return bytes.toBase64();
};

const reqStr = (o: Json, k: string): string => (typeof o[k] === "string" ? o[k] : "");

function credentialParts(c: PublicKeyCredential): { id: string; rawId: string; res: Json } {
  const j: unknown = c.toJSON();
  const root = isRecord(j) ? j : {};
  const res = isRecord(root.response) ? root.response : {};
  return { id: reqStr(root, "id"), rawId: reqStr(root, "rawId"), res };
}

function isRequestOptionsJson(v: unknown): v is PublicKeyCredentialRequestOptionsJSON {
  return isRecord(v) && typeof v.challenge === "string";
}

function isCreationOptionsJson(v: unknown): v is PublicKeyCredentialCreationOptionsJSON {
  return isRecord(v) && typeof v.challenge === "string" && isRecord(v.rp) && isRecord(v.user) && Array.isArray(v.pubKeyCredParams);
}

/** The assertion for the server's login challenge, and the PRF output for the crypto worker. */
export async function passkeyAssertion(options: Json): Promise<{ deviceResponse: PasskeyAssertion; prf: string }> {
  const cleaned = withoutNulls(options);
  if (!isRequestOptionsJson(cleaned)) throw new Error(t("passkeyLoginUnavailable", "invalid options"));
  const c = await assert(PublicKeyCredential.parseRequestOptionsFromJSON(cleaned));
  const prf = prfBase64(c.getClientExtensionResults().prf?.results?.first);
  const { id, rawId, res } = credentialParts(c);
  const userHandle = typeof res.userHandle === "string" ? res.userHandle : undefined;
  return {
    deviceResponse: {
      id,
      rawId,
      type: "public-key",
      response: { authenticatorData: reqStr(res, "authenticatorData"), clientDataJSON: reqStr(res, "clientDataJSON"), signature: reqStr(res, "signature"), userHandle },
    },
    prf,
  };
}

function backupEligibleOf(c: PublicKeyCredential): { backupEligible?: boolean } {
  if (!(c.response instanceof AuthenticatorAttestationResponse)) return {};
  const authData = new Uint8Array(c.response.getAuthenticatorData());
  const flags = authData.length > 32 ? authData[32] : undefined;
  return flags === undefined ? {} : { backupEligible: Boolean(flags & 0x08) };
}

/** A new login passkey for the server's registration challenge, with its PRF output (refused without one). */
export async function passkeyRegistration(
  options: Json,
): Promise<{ deviceResponse: PasskeyAttestation; prf: string; backupEligible?: boolean }> {
  const cleaned = withoutNulls(options);
  if (!isCreationOptionsJson(cleaned)) throw new Error(t("passkeyLoginUnavailable", "invalid options"));
  const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(cleaned);
  publicKey.extensions = { ...publicKey.extensions, prf: { eval: { first: await PRF_SALT } } };
  let c: Credential | null;
  try {
    c = await navigator.credentials.create({ publicKey });
  } catch (e) {
    throw friendly(e);
  }
  if (!(c instanceof PublicKeyCredential)) throw new Error(t("biometricCancelled"));
  const created = c.getClientExtensionResults().prf;
  if (created?.enabled === false) throw new Error(t("passkeyNoPrf"));
  // Many authenticators only evaluate the PRF on an assertion: ask the new passkey once, as a login would.
  const first =
    created?.results?.first ??
    (await assert({ challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: publicKey.rp.id, allowCredentials: [{ type: "public-key", id: c.rawId }] }))
      .getClientExtensionResults()
      .prf?.results?.first;
  const { id, rawId, res } = credentialParts(c);
  return {
    deviceResponse: { id, rawId, type: "public-key", response: { attestationObject: reqStr(res, "attestationObject"), clientDataJSON: reqStr(res, "clientDataJSON") } },
    prf: prfBase64(first),
    ...backupEligibleOf(c),
  };
}

const isBase64Url = (v: string): boolean => v.length > 0 && v.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(v);

/** Best-effort Signal API notification after removing a Vaultwarden login passkey. */
export async function signalUnknownLoginPasskey(rpId: string, credentialId: string): Promise<void> {
  if (!rpId || !isBase64Url(credentialId)) return;
  const fn: unknown = typeof PublicKeyCredential === "function" ? Reflect.get(PublicKeyCredential, "signalUnknownCredential") : undefined;
  if (typeof fn !== "function") return;
  try {
    await Reflect.apply(fn, PublicKeyCredential, [{ rpId, credentialId }]);
  } catch (e) {
    console.warn("signalUnknownCredential", e);
  }
}

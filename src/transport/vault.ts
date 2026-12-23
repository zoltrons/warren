// Vault endpoints (mirrors vaultwarden src/api/core/ciphers.rs, see upstream-map.yaml).
import { arr, asString, bool, ci, literal, obj, opt, parse, record, str, u32, unknownValue } from "../shared/validate.ts";
import { ApiError, call, NetworkError, readBytes, STALL_MS, stallTimeout } from "./http.ts";

const syncResponse = obj({
  ciphers: arr(unknownValue),
  folders: arr(unknownValue),
  sends: opt(arr(unknownValue)),
  collections: opt(arr(unknownValue)),
  policies: opt(arr(unknownValue)),
  policiesNew: opt(arr(unknownValue)),
  domains: opt(obj({
    equivalentDomains: opt(arr(arr(str))),
    globalEquivalentDomains: opt(arr(obj({ domains: opt(arr(str)), excluded: opt(bool) }))),
  })),
  profile: obj({ organizations: opt(arr(obj({ id: str, key: opt(str), name: opt(str), type: opt(u32) }))) }),
  // The account's current KDF (null without a master password); older servers leave it out.
  userDecryption: opt(obj({
    masterPasswordUnlock: opt(obj({ kdf: obj({ kdfType: literal(0, 1), iterations: u32, memory: opt(u32), parallelism: opt(u32) }) })),
  })),
});
type SyncResponse = ReturnType<typeof syncResponse>;

export async function fullSync(base: string, token: string): Promise<SyncResponse> {
  return parse(syncResponse, await call(base, "GET", "/api/sync?excludeDomains=false", { token }));
}

/** The default request timeout is too short for a 25 MB body on a slow uplink, or a server saving thousands of items. */
const uploadTimeout = () => AbortSignal.timeout(5 * 60_000);

const cipherPath = (id: string, suffix = "") => `/api/ciphers/${encodeURIComponent(id)}${suffix}`;
const sendPath = (id: string, suffix = "") => `/api/sends/${encodeURIComponent(id)}${suffix}`;

/**
 * `cipher` is the encrypted CipherData; Vaultwarden requires `encryptedFor` (the user id). A new organization item
 * goes to /ciphers/create with its collections.
 */
export async function saveCipher(base: string, token: string, cipher: Record<string, unknown>, collectionIds?: string[]): Promise<Record<string, unknown>> {
  const id = asString(cipher.id);
  if (!id && collectionIds?.length) return parse(record, await call(base, "POST", "/api/ciphers/create", { token, json: { cipher, collectionIds } }));
  return parse(record, await call(base, id ? "PUT" : "POST", id ? cipherPath(id) : "/api/ciphers", { token, json: cipher }));
}

/** Moves a personal item into an organization (`cipher` encrypted with the organization's key). */
export async function shareCipher(base: string, token: string, id: string, cipher: Record<string, unknown>, collectionIds: string[]): Promise<void> {
  await call(base, "PUT", cipherPath(id, "/share"), { token, json: { cipher, collectionIds } });
}

export async function setCipherCollections(base: string, token: string, id: string, collectionIds: string[]): Promise<boolean> {
  const response = await call(base, "PUT", cipherPath(id, "/collections_v2"), { token, json: { collectionIds } });
  return ci(response, "unavailable") === true;
}

export async function restoreCipher(base: string, token: string, id: string): Promise<void> {
  await call(base, "PUT", cipherPath(id, "/restore"), { token });
}

/** Vaultwarden 1.36.0+ (PUT /ciphers/{id}/archive); no premium check there. */
export async function archiveCipher(base: string, token: string, id: string, archived: boolean): Promise<void> {
  await call(base, "PUT", cipherPath(id, archived ? "/archive" : "/unarchive"), { token });
}

/** Permanent delete (from the trash). */
export async function purgeCipher(base: string, token: string, id: string): Promise<void> {
  await call(base, "DELETE", cipherPath(id), { token });
}

/** `name` is the encrypted folder name. */
export async function saveFolder(base: string, token: string, name: string, id?: string): Promise<void> {
  await call(base, id ? "PUT" : "POST", id ? `/api/folders/${encodeURIComponent(id)}` : "/api/folders", { token, json: { name } });
}

export async function deleteFolder(base: string, token: string, id: string): Promise<void> {
  await call(base, "DELETE", `/api/folders/${encodeURIComponent(id)}`, { token });
}

/** Moves the item to the trash (restorable from the web vault). */
export async function trashCipher(base: string, token: string, id: string): Promise<void> {
  await call(base, "PUT", cipherPath(id, "/delete"), { token });
}

/** Several items to the trash in one request. */
export async function trashCiphers(base: string, token: string, ids: string[]): Promise<void> {
  await call(base, "PUT", "/api/ciphers/delete", { token, json: { ids } });
}

export async function importCiphers(base: string, token: string, data: { ciphers: unknown[]; folders: unknown[]; folderRelationships: unknown[] }): Promise<void> {
  await call(base, "POST", "/api/ciphers/import", { token, json: data, signal: uploadTimeout() });
}

/** Re-checks the master password (400 when wrong). */
export async function verifyPassword(base: string, token: string, masterPasswordHash: string): Promise<void> {
  await call(base, "POST", "/api/accounts/verify-password", { token, json: { masterPasswordHash } });
}

// ---------- Attachments (vaultwarden src/api/core/ciphers.rs) ----------

const attachmentPath = (cipherId: string, attachmentId?: string) =>
  cipherPath(cipherId, `/attachment${attachmentId ? `/${encodeURIComponent(attachmentId)}` : ""}`);

/** An encrypted attachment for a 25 MB file, with the EncArrayBuffer framing: 40 MB is ample. */
const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024;

function fileForm(fileName: string, body: Uint8Array): FormData {
  const data = new FormData();
  const view = body.buffer instanceof ArrayBuffer ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength) : body.slice();
  data.append("data", new Blob([view]), fileName);
  return data;
}

const attachmentUrlResponse = obj({ url: str });
const attachmentCreateResponse = obj({ attachmentId: str });

/** The encrypted body, through the signed download URL the server hands out. */
export async function downloadAttachment(base: string, token: string, cipherId: string, attachmentId: string): Promise<Uint8Array> {
  const { url } = parse(attachmentUrlResponse, await call(base, "GET", attachmentPath(cipherId, attachmentId), { token }));
  // The URL is server-supplied and the extension holds host permissions for every origin, so it must
  // stay on the configured server: Vaultwarden builds it from its own domain, so no cross-origin (or
  // metadata-endpoint) target is ever legitimate here. Redirects are refused too: one could leave the
  // server. (An attachment store that answers with a redirect, e.g. S3, therefore cannot be downloaded.)
  const target = URL.parse(url, base);
  if (!target) throw new ApiError(0, null, "The server returned an invalid attachment URL");
  if (target.origin !== new URL(base).origin) throw new ApiError(0, null, "The server returned an attachment URL that is not on this server");
  const stall = stallTimeout(STALL_MS);
  try {
    const res = await fetch(target, { credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal: stall.signal }).catch((e: unknown) => {
      throw new NetworkError(e instanceof Error ? e.message : String(e));
    });
    if (!res.ok) throw new ApiError(res.status, null, `Attachment download failed (${res.status})`);
    stall.poke();
    return await readBytes(res, MAX_ATTACHMENT_BYTES, "attachment", stall.poke);
  } finally {
    stall.stop();
  }
}

export async function deleteAttachment(base: string, token: string, cipherId: string, attachmentId: string): Promise<void> {
  await call(base, "DELETE", attachmentPath(cipherId, attachmentId), { token });
}

/** Registers a new attachment (encrypted key and name) and uploads its encrypted body. */
export async function addAttachment(base: string, token: string, cipherId: string, meta: { key: string; fileName: string }, body: Uint8Array): Promise<void> {
  const { attachmentId } = parse(attachmentCreateResponse, await call(base, "POST", `${attachmentPath(cipherId)}/v2`, { token, json: { ...meta, fileSize: body.length } }));
  // Without its body the attachment is broken: remove it again if the upload fails.
  await call(base, "POST", attachmentPath(cipherId, attachmentId), { token, data: fileForm(meta.fileName, body), signal: uploadTimeout() }).catch(async (e: unknown) => {
    await call(base, "DELETE", attachmentPath(cipherId, attachmentId), { token }).catch(() => undefined);
    throw e;
  });
}

// ---------- Send (vaultwarden src/api/core/sends.rs) ----------

export async function createSend(base: string, token: string, send: Record<string, unknown>): Promise<Record<string, unknown>> {
  return parse(record, await call(base, "POST", "/api/sends", { token, json: send }));
}

const fileSendResponse = obj({ sendResponse: record });

/** Creates a file send; the encrypted body is uploaded separately with uploadSendFile. */
export async function createFileSend(base: string, token: string, send: Record<string, unknown>): Promise<Record<string, unknown>> {
  return parse(fileSendResponse, await call(base, "POST", "/api/sends/file/v2", { token, json: send })).sendResponse;
}

/** `fileName` must be the encrypted name the server stored for the send. */
export async function uploadSendFile(base: string, token: string, ...[sendId, fileId, fileName, body]: [sendId: string, fileId: string, fileName: string, body: Uint8Array]): Promise<void> {
  await call(base, "POST", sendPath(sendId, `/file/${encodeURIComponent(fileId)}`), { token, data: fileForm(fileName, body), signal: uploadTimeout() });
}

/** The send as the server has it now: an edit merges with this, not with a cache another client may have outdated. */
export async function getSend(base: string, token: string, id: string): Promise<Record<string, unknown>> {
  return parse(record, await call(base, "GET", sendPath(id), { token }));
}

export async function updateSend(base: string, token: string, id: string, send: Record<string, unknown>): Promise<Record<string, unknown>> {
  return parse(record, await call(base, "PUT", sendPath(id), { token, json: send }));
}

export async function deleteSend(base: string, token: string, id: string): Promise<void> {
  await call(base, "DELETE", sendPath(id), { token });
}

/** Clears the send's access password (vaultwarden src/api/core/sends.rs, put_remove_password). */
export async function removeSendPassword(base: string, token: string, id: string): Promise<Record<string, unknown>> {
  return parse(record, await call(base, "PUT", sendPath(id, "/remove-password"), { token }));
}

/** What the server's HIBP proxy knows about one e-mail address. */
export type EmailBreaches = { status: "none" | "unconfigured" } | { status: "found"; names: string[] };

/**
 * GET /api/hibp/breach (Vaultwarden core/mod.rs): the server asks Have I Been Pwned with the admin's HIBP_API_KEY.
 * 404 = no breach; without a key it answers 200 with one stand-in entry whose dataClasses say so.
 */
export async function emailBreaches(base: string, token: string, email: string): Promise<EmailBreaches> {
  let list: unknown;
  try {
    list = await call(base, "GET", `/api/hibp/breach?username=${encodeURIComponent(email)}`, { token });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { status: "none" };
    throw e;
  }
  const entries: unknown[] = Array.isArray(list) ? list : [];
  const isUnconfigured = entries.some((b) => {
    const classes = ci(b, "dataClasses");
    return Array.isArray(classes) && classes.includes("Error - No API key set!");
  });
  if (isUnconfigured) return { status: "unconfigured" };
  const names = entries.map((b) => asString(ci(b, "title")) || asString(ci(b, "name"))).filter(Boolean).slice(0, 50);
  return names.length ? { status: "found", names } : { status: "none" };
}

// Dedicated crypto worker inside the offscreen document: owns core-wasm, keys, and the decrypted vault.
// Running Argon2id off the extension renderer's main thread keeps the popup responsive and lets `lock` terminate WASM immediately.
import init, * as core from "../../dist/wasm/core_wasm.js";
import { type CoreRequest, type CoreResult, parseCoreRequest } from "../shared/messages.ts";
import type { FilterView } from "../shared/filter-memory.ts";
import { dispatchBy } from "../shared/validate.ts";
import { loadCommonWords } from "../shared/strength.ts";
import { prepareMerge } from "./merge.ts";
import { emergencyItem, emergencyView } from "./emergency.ts";
import * as vault from "./vault.ts";

let wasmReady: ReturnType<typeof init> | undefined;
const ensureWasm = (): ReturnType<typeof init> =>
  (wasmReady ??= init({ module_or_path: new URL("core_wasm_bg.wasm", import.meta.url) }).catch((e: unknown) => {
    wasmReady = undefined;
    throw e;
  }));

/** Server auth hash per pending master key handle (needed again for 2FA / email code requests). */
const authHashes = new Map<number, string>();

type WorkerRequest = Exclude<CoreRequest, { op: "lock" | "vaultLoaded" | "writeClipboard" | "clearClipboard" | "readClipboard" }>;
type HandlerMap = { [K in WorkerRequest["op"]]: (req: Extract<WorkerRequest, { op: K }>) => unknown };

// Separate popup and side panel histories. The worker is destroyed on lock.
const filterViews = new Map<boolean, FilterView[]>();

const ops: HandlerMap = {
  vaultFilters: ({ panel, views }) => {
    if (!views) return filterViews.get(panel) ?? [];
    filterViews.set(panel, views);
    return null;
  },
  prepareKey: ({ email, password, kdf: { type, iterations, memory, parallelism } }) => {
    const handle = core.deriveMasterKey(password, email, type, iterations, memory, parallelism);
    const authHash = core.makeAuthHash(handle, password, false);
    authHashes.set(handle, authHash);
    return { handle, authHash };
  },
  authHash: ({ handle }) => {
    const h = authHashes.get(handle);
    if (h === undefined) throw new Error("unknown master key handle");
    return h;
  },
  unlock: ({ handle, protectedUserKey, encryptedPrivateKey }) => {
    core.unlockUserKey(handle, protectedUserKey, encryptedPrivateKey);
    authHashes.delete(handle);
    return true;
  },
  pinProtect: ({ pin, email, kdf: { type, iterations, memory, parallelism } }) =>
    core.pinProtectUserKey(pin, email, type, iterations, memory, parallelism),
  prfProtect: ({ prf }) => core.prfProtectUserKey(prf),
  unlockPrf: ({ prf, protectedUserKey, encryptedPrivateKey }) => (core.unlockWithPrf(prf, protectedUserKey, encryptedPrivateKey), true),
  unlockPin: ({ pin, email, kdf: { type, iterations, memory, parallelism }, protectedUserKey, encryptedPrivateKey }) =>
    (core.unlockWithPin(pin, email, type, iterations, memory, parallelism, protectedUserKey, encryptedPrivateKey), true),
  freeKey: ({ handle }) => (core.freeMasterKey(handle), authHashes.delete(handle), true),
  authRequestCreate: ({ email }) => JSON.parse(core.authRequestCreate(email)) as unknown,
  passkeyKeySet: ({ prf }) => JSON.parse(core.passkeyKeySet(prf)) as unknown,
  unlockPasskey: ({ prf, keySetPrivateKey, keySetUserKey, encryptedPrivateKey }) =>
    (core.unlockWithPasskey(prf, keySetPrivateKey, keySetUserKey, encryptedPrivateKey), true),
  authRequestUnlock: ({ key, encryptedPrivateKey }) => (core.authRequestUnlock(key, encryptedPrivateKey), true),
  accountIdentity: () => JSON.parse(core.accountIdentity()) as unknown,
  authRequestApprove: ({ publicKey }) => core.authRequestApprove(publicKey),
  authRequestFingerprint: ({ email, publicKey }) => core.authRequestFingerprint(email, publicKey),
  emergencyView: ({ grantId, keyEncrypted, ciphers }) => emergencyView(grantId, keyEncrypted, ciphers),
  emergencyItem: ({ grantId, id }) => emergencyItem(grantId, id),
  emergencyTakeover: ({ keyEncrypted, password, email, kdf: { type, iterations, memory, parallelism } }) =>
    JSON.parse(core.emergencyTakeover(keyEncrypted, password, email, type, iterations, memory, parallelism)) as unknown,
  loadVault: (r) => vault.loadVault(r),
  upsertCipher: ({ cipher }) => vault.upsertCipher(cipher),
  listVault: () => loadCommonWords().then(vault.listVault),
  getCipher: ({ id }) => vault.getCipher(id),
  cipherSummary: ({ id }) => vault.cipherSummary(id),
  securityReport: () => loadCommonWords().then(vault.securityReport),
  exposedRange: ({ prefix, body }) => vault.exposedFromRange(prefix, body),
  breachedSites: ({ breaches }) => vault.breachedSites(breaches),
  prepareSave: ({ item }) => vault.prepareSave(item),
  prepareShare: ({ id, organizationId }) => vault.prepareShare(id, organizationId),
  prepareMerge: ({ ids }) => prepareMerge(ids),
  preparePassword: ({ id, password, revisionDate, username }) => vault.preparePassword(id, password, revisionDate, username),
  totp: ({ id }) => vault.totp(id),
  generate: ({ options }) => vault.generate(options),
  encryptText: ({ values }) => values.map(vault.encryptName),
  decryptText: ({ values }) => vault.decryptText(values),
  matchUri: ({ url, defaultMatch }) => vault.matchUri(url, defaultMatch),
  checkLookalike: ({ url }) => vault.checkLookalike(url),
  passwordOwners: ({ password, url }) => vault.passwordOwners(password, url),
  formExists: ({ kind, key }) => vault.formExists(kind, key),
  fillData: ({ id }) => vault.fillData(id),
  formValues: ({ id }) => vault.formValues(id),
  customFieldValues: ({ id }) => vault.customFieldValues(id),
  stashDraft: ({ draft }) => vault.stashDraft(draft),
  takeDraft: () => vault.takeDraft(),
  exportVault: ({ format, password, kdf }) => vault.exportVault(format, password, kdf),
  prepareImport: ({ text, password }) => vault.prepareImport(text, password),
  decryptAttachment: ({ cipherId, attachmentId, data }) => vault.decryptAttachment(cipherId, attachmentId, data),
  encryptAttachment: ({ cipherId, fileName, data }) => vault.encryptAttachment(cipherId, fileName, data),
  listSends: ({ base }) => vault.listSends(base),
  getSend: ({ id }) => vault.getSend(id),
  prepareSend: ({ send, current, open }) => vault.prepareSend(send, current, open),
  encryptSendFile: ({ key, data }) => vault.encryptSendFile(key, data),
  upsertSend: ({ send }) => vault.upsertSend(send),
  removeSend: ({ id }) => vault.removeSend(id),
  passkeyCandidates: ({ rpId, origin, ids, relatedOrigin }) => vault.passkeyCandidates(rpId, origin, ids, relatedOrigin),
  passkeyAssert: (r) => vault.passkeyAssert(r),
  passkeyDetails: (r) => vault.passkeyDetails(r),
  passkeyStale: (r) => vault.passkeyStale(r),
  passkeyCreate: ({ input, itemId }) => vault.passkeyCreate(input, itemId),
};

async function run(raw: unknown): Promise<unknown> {
  const req = parseCoreRequest(raw);
  if (req.op === "vaultLoaded") return vault.loaded();
  if (req.op === "lock" || req.op === "writeClipboard" || req.op === "clearClipboard" || req.op === "readClipboard") throw new Error("not a worker op");
  await ensureWasm();
  return dispatchBy("op", ops, req);
}

self.addEventListener("message", (ev: MessageEvent<{ id: number; req: unknown }>) => {
  const { id, req } = ev.data;
  void run(req).then(
    (value): CoreResult => ({ ok: true, value }),
    (e: unknown): CoreResult => ({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  ).then((result) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage takes no targetOrigin
    self.postMessage({ id, result });
  });
});

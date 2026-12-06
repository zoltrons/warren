// Dedicated worker spawned by the offscreen document. The only place the WASM module, the master
// key and the unlocked user key live. Terminating the worker drops all of it (incl. the WASM
// memory that Argon2id grew to 64+ MiB).
import init, * as core from "../../dist/wasm/core_wasm.js";
import { type CoreRequest, type CoreResult, parseCoreRequest } from "../shared/messages.ts";
import { loadCommonWords } from "../shared/strength.ts";
import * as vault from "./vault.ts";

const ready = init({ module_or_path: new URL("core_wasm_bg.wasm", import.meta.url) });

/** Server auth hash per pending master key handle (needed again for 2FA / email code requests). */
const authHashes = new Map<number, string>();

function run(req: CoreRequest): unknown {
  switch (req.op) {
    case "prepareKey": {
      const { type, iterations, memory, parallelism } = req.kdf;
      const handle = core.deriveMasterKey(req.password, req.email, type, iterations, memory, parallelism);
      const authHash = core.makeAuthHash(handle, req.password, false);
      authHashes.set(handle, authHash);
      return { handle, authHash };
    }
    case "authHash": {
      const h = authHashes.get(req.handle);
      if (!h) throw new Error("unknown master key handle");
      return h;
    }
    case "unlock":
      core.unlockUserKey(req.handle, req.protectedUserKey, req.encryptedPrivateKey);
      authHashes.delete(req.handle);
      return true;
    case "pinProtect": {
      const { type, iterations, memory, parallelism } = req.kdf;
      return core.pinProtectUserKey(req.pin, req.email, type, iterations, memory, parallelism);
    }
    case "prfProtect":
      return core.prfProtectUserKey(req.prf);
    case "unlockPrf":
      core.unlockWithPrf(req.prf, req.protectedUserKey, req.encryptedPrivateKey);
      return true;
    case "unlockPin": {
      const { type, iterations, memory, parallelism } = req.kdf;
      core.unlockWithPin(req.pin, req.email, type, iterations, memory, parallelism, req.protectedUserKey, req.encryptedPrivateKey);
      return true;
    }
    case "freeKey":
      core.freeMasterKey(req.handle);
      authHashes.delete(req.handle);
      return true;
    case "authRequestCreate":
      return JSON.parse(core.authRequestCreate(req.email)) as unknown;
    case "passkeyKeySet":
      return JSON.parse(core.passkeyKeySet(req.prf)) as unknown;
    case "unlockPasskey":
      core.unlockWithPasskey(req.prf, req.keySetPrivateKey, req.keySetUserKey, req.encryptedPrivateKey);
      return true;
    case "authRequestUnlock":
      core.authRequestUnlock(req.key, req.encryptedPrivateKey);
      return true;
    case "authRequestApprove":
      return core.authRequestApprove(req.publicKey);
    case "authRequestFingerprint":
      return core.authRequestFingerprint(req.email, req.publicKey);
    case "emergencyView":
      return vault.emergencyView(req.grantId, req.keyEncrypted, req.ciphers);
    case "emergencyItem":
      return vault.emergencyItem(req.grantId, req.id);
    case "emergencyTakeover": {
      const { type, iterations, memory, parallelism } = req.kdf;
      return JSON.parse(core.emergencyTakeover(req.keyEncrypted, req.password, req.email, type, iterations, memory, parallelism)) as unknown;
    }
    case "lock":
      core.lock();
      authHashes.clear();
      return true;
    case "vaultLoaded":
      return vault.loaded();
    case "loadVault":
      return vault.loadVault(req.ciphers, req.folders, req.sends, req.orgKeys, req.collections, req.orgs);
    case "upsertCipher":
      return vault.upsertCipher(req.cipher);
    case "listVault":
      return loadCommonWords().then(vault.listVault);
    case "getCipher":
      return vault.getCipher(req.id);
    case "cipherSummary":
      return vault.cipherSummary(req.id);
    case "securityReport":
      return loadCommonWords().then(vault.securityReport);
    case "exposedRange":
      return vault.exposedFromRange(req.prefix, req.body);
    case "prepareSave":
      return vault.prepareSave(req.item);
    case "prepareShare":
      return vault.prepareShare(req.id, req.organizationId);
    case "preparePassword":
      return vault.preparePassword(req.id, req.password, req.revisionDate, req.username);
    case "totp":
      return vault.totp(req.id);
    case "generate":
      return vault.generate(req.options);
    case "encryptText":
      return req.values.map(vault.encryptName);
    case "decryptText":
      return vault.decryptText(req.values);
    case "matchUri":
      return vault.matchUri(req.url, req.defaultMatch);
    case "fillData":
      return vault.fillData(req.id);
    case "formValues":
      return vault.formValues(req.id);
    case "customFieldValues":
      return vault.customFieldValues(req.id);
    case "stashDraft":
      return vault.stashDraft(req.draft);
    case "takeDraft":
      return vault.takeDraft();
    case "exportVault":
      return vault.exportVault(req.format, req.password, req.kdf);
    case "prepareImport":
      return vault.prepareImport(req.text, req.password);
    case "decryptAttachment":
      return vault.decryptAttachment(req.cipherId, req.attachmentId, req.data);
    case "encryptAttachment":
      return vault.encryptAttachment(req.cipherId, req.fileName, req.data);
    case "listSends":
      return vault.listSends();
    case "getSend":
      return vault.getSend(req.id);
    case "prepareSend":
      return vault.prepareSend(req.send, req.current, req.open);
    case "encryptSendFile":
      return vault.encryptSendFile(req.key, req.data);
    case "upsertSend":
      return vault.upsertSend(req.send);
    case "removeSend":
      return vault.removeSend(req.id);
    case "passkeyCandidates":
      return vault.passkeyCandidates(req.rpId, req.origin, req.ids, req.relatedOrigin);
    case "passkeyAssert":
      return vault.passkeyAssert(req.itemId, req.credentialId, req.rpId, req.origin, req.challenge, req.uv, req.topOrigin, req.relatedOrigin);
    case "passkeyDetails":
      return vault.passkeyDetails(req.rpId, req.origin, req.userHandle, req.name, req.displayName, req.relatedOrigin);
    case "passkeyCreate":
      return vault.passkeyCreate(req.input, req.itemId);
  }
}

self.onmessage = async (ev: MessageEvent<{ id: number; req: unknown }>) => {
  const { id, req } = ev.data;
  let result: CoreResult;
  try {
    await ready;
    result = { ok: true, value: await run(parseCoreRequest(req)) };
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  self.postMessage({ id, result });
};

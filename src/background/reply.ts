import type { ErrorCode, Request, Response } from "../shared/messages.ts";
import { ValidationError } from "../shared/validate.ts";
import { NetworkError } from "../transport/http.ts";
import { UserError, msg } from "./errors.ts";
import { assertEpoch, lockEpoch } from "./lock.ts";

export function toError(e: unknown): Response<unknown> {
  let code: ErrorCode | undefined;
  let error = e instanceof Error ? e.message : String(e);
  if (e instanceof UserError) code = e.code;
  else if (e instanceof ValidationError) code = "invalid";
  else if (e instanceof NetworkError) {
    code = "network";
    error = msg("errCannotReachServer");
  } else console.error(e);
  return { ok: false, error, ...(code ? { code } : {}) };
}

const parallelReads = new Set<Request["type"]>([
  // It writes, but guards itself (vault.ts commit, lock and owner epochs). Queued, a server that never answers would hold
  // every fill and save behind it for the 30 s the request takes to give up.
  "sync",
  "getState", "loginRequests", "notices", "vaultList", "getItem", "totp", "generate", "aliasSettings",
  "generatorHistory", "downloadAttachment", "pageMatches", "takeNewLogin", "takeFieldPick",
  "vaultFilters", "stashDraft", "readPageLogin", "sendList", "getSend", "passkeyPrompt", "repromptGranted",
]);

// Some reads must wait for writes but still lose their result on lock.
// Send mutations also return the whole list, including the decryption keys in the links.
const queuedReads = new Set<Request["type"]>([
  "exportVault", "emergencyView", "emergencyItem", "emergencyList", "emergencyFingerprint",
  "securityReport", "breachEmails", "exposedRange", "generatorPrefs", "loginPasskeys", "saveSend", "deleteSend",
]);

export function requestMode(type: Request["type"]): "parallel" | "queuedRead" | "write" {
  if (parallelReads.has(type)) return "parallel";
  return queuedReads.has(type) ? "queuedRead" : "write";
}

/** Capture the epoch when the request arrives, before it can wait behind another operation.
 * Writes can themselves lock or log in and must keep their actual outcome. */
export function replyToRequest(run: () => Promise<unknown>, read: boolean, reply: (r: Response<unknown>) => void): () => Promise<void> {
  const epoch = lockEpoch();
  return async () => {
    let result: Response<unknown>;
    try {
      if (read) assertEpoch(epoch);
      const data = await run();
      if (read) assertEpoch(epoch);
      result = { ok: true, data };
    } catch (e) {
      result = toError(e);
    }
    reply(result);
  };
}

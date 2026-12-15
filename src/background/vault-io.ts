// Vault import and export: the worker reads or writes the file, the server takes the import in one request.
import { PIN_KDF } from "../shared/constants.ts";
import type { ExportFormat } from "../shared/messages.ts";
import { ci } from "../shared/validate.ts";
import { ApiError } from "../transport/http.ts";
import { importCiphers } from "../transport/vault.ts";
import { auth, UserError, verifyMasterPassword } from "./account.ts";
import { coreCall } from "./core.ts";
import { msg } from "./errors.ts";
import { safeKdf } from "./kdf.ts";
import { assertEpoch, lockEpoch, ownerEpoch } from "./lock.ts";
import { getLocal } from "./store.ts";
import { ensureLoaded, noteChange, refreshAfter, sync } from "./vault.ts";

export async function exportVault(password: string, format: ExportFormat, filePassword?: string): Promise<string> {
  const epoch = lockEpoch();
  // The whole vault in clear text: ask the server to confirm the master password first, like the official clients.
  await verifyMasterPassword(password);
  assertEpoch(epoch);
  if (format === "encrypted" && !filePassword) throw new UserError("invalid", msg("errEnterAFilePassword"));
  await ensureLoaded();
  // A file can be attacked offline: it gets the account's KDF only when that is a strong one.
  const account = await getLocal("account");
  const kdf = account && safeKdf(account.kdf) ? account.kdf : { ...PIN_KDF };
  return coreCall<string>({ op: "exportVault", format, ...(format === "encrypted" ? { password: filePassword, kdf } : {}) }, () => assertEpoch(epoch));
}

export async function importVault(text: string, password?: string): Promise<{ imported: number; skipped: number }> {
  const epoch = lockEpoch();
  const owner = ownerEpoch();
  const account = await getLocal("account");
  if (!account?.userId) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
  await ensureLoaded();
  const r = await coreCall<{ ciphers: Record<string, unknown>[]; folders: unknown[]; folderRelationships: unknown[]; skipped: number; longNotes: { index: number; name: string }[] }>({ op: "prepareImport", text, ...(password ? { password } : {}) }).catch((e: unknown) => {
    throw new UserError("invalid", e instanceof Error ? e.message : String(e));
  });
  if (!r.ciphers.length) throw new UserError("invalid", msg("errNothingToImport"));
  const ciphers = r.ciphers.map((c) => ({ ...c, encryptedFor: account.userId }));
  const { base, token } = await auth(owner);
  assertEpoch(epoch);
  await importCiphers(base, token, { ciphers, folders: r.folders, folderRelationships: r.folderRelationships }).catch((e: unknown) => {
    throw longNotesError(e, r.longNotes) ?? e;
  });
  noteChange();
  // Imported is imported: a failed refresh must not invite a second import of the same items.
  await refreshAfter(sync(true));
  return { imported: ciphers.length, skipped: r.skipped };
}

/** The server refused the import over notes too long (Vaultwarden validates every item first and imports none): the
 * error names those items, which the server knows only by index. */
export function longNotesError(e: unknown, longNotes: { index: number; name: string }[]): UserError | undefined {
  if (!(e instanceof ApiError) || !longNotes.length) return undefined;
  const errors = ci(e.body, "validationErrors");
  const refused = new Set(Object.keys(errors && typeof errors === "object" ? errors : {}).flatMap((k) => /^ciphers\[(\d+)\]\.notes$/i.exec(k)?.[1] ?? []).map(Number));
  const names = longNotes.filter((n) => refused.has(n.index)).map((n) => n.name);
  return names.length ? new UserError("invalid", msg("errImportNotesTooLong", names.join(", "))) : undefined;
}

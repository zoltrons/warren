// Merging duplicate logins: the worker builds the one that stays, the server takes it, then the copies go to the trash.
import type { VaultList } from "../shared/messages.ts";
import { trashCiphers } from "../transport/vault.ts";
import { UserError } from "./account.ts";
import { coreCall } from "./core.ts";
import { msg } from "./errors.ts";
import { assertEpoch, lockEpoch } from "./lock.ts";
import { putCipher, requireWritable, sync, thenSync } from "./vault.ts";

/** `given`: the duplicates, the one whose password stays first. The copies are trashed only once the server has the merged login. */
export async function mergeItems(given: string[]): Promise<VaultList> {
  const epoch = lockEpoch();
  // Another device may have changed a copy since: merge what the server has now.
  await sync(false);
  const ids: string[] = [];
  for (const id of given) ids.push(await requireWritable(id, "canDelete"));
  const merged = await coreCall<{ cipher: Record<string, unknown>; replaced: string[] } | null>({ op: "prepareMerge", ids }, () => assertEpoch(epoch));
  if (!merged) throw new UserError("invalid", msg("errMerge"));
  await putCipher(merged.cipher, () => assertEpoch(epoch));
  return thenSync((b, t) => trashCiphers(b, t, merged.replaced), epoch);
}

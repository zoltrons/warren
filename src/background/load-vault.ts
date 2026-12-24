import { type LoadedOrgKeys, noteOrgKeys, orgPins } from "./account-pins.ts";
import { coreCall } from "./core.ts";
import { assertEpoch } from "./lock.ts";
import { setLocal, type VaultCache } from "./store.ts";

/**
 * Into the worker, only while `epoch` holds: after a lock it would land in a new, keyless worker as undecryptable items.
 * `known` (orgPins) is read before the caller stores `c`: the popup asks for the new list as soon as it is stored, and
 * the worker must have been sent it by then.
 */
export async function load(c: VaultCache, epoch: number, known: Record<string, string>): Promise<void> {
  const r = await coreCall<LoadedOrgKeys | null>({
    op: "loadVault", ciphers: c.ciphers, folders: c.folders, sends: c.sends ?? [], orgKeys: c.orgKeys, orgPins: known,
    collections: c.collections ?? [], orgs: c.orgs ?? [], sendControls: c.sendControls, equivalentDomains: c.equivalentDomains,
  }, () => assertEpoch(epoch));
  await noteOrgKeys(r, c.orgs);
}

export async function storeAndLoad(c: VaultCache, epoch: number): Promise<void> {
  const known = await orgPins();
  await setLocal("vault", c);
  await load(c, epoch, known);
}

import { type LoadedOrgKeys, noteOrgKeys, orgPins } from "./account-pins.ts";
import { coreCall } from "./core.ts";
import { assertEpoch } from "./lock.ts";
import type { VaultCache } from "./store.ts";

/** Into the worker, only while `epoch` holds: after a lock it would land in a new, keyless worker as undecryptable items. */
export async function load(c: VaultCache, epoch: number): Promise<void> {
  const known = await orgPins();
  const r = await coreCall<LoadedOrgKeys | null>({
    op: "loadVault", ciphers: c.ciphers, folders: c.folders, sends: c.sends ?? [], orgKeys: c.orgKeys, orgPins: known,
    collections: c.collections ?? [], orgs: c.orgs ?? [], sendControls: c.sendControls, equivalentDomains: c.equivalentDomains,
  }, () => assertEpoch(epoch));
  await noteOrgKeys(r, c.orgs);
}

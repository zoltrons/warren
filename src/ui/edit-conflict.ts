// An editor whose item changed on the server meanwhile, about to be saved over that change.
import { asObject, asString } from "../shared/validate.ts";

type Json = Record<string, unknown>;

const passkeysOf = (item: Json): Json[] => {
  const list = asObject(item.login)?.fido2Credentials;
  return Array.isArray(list) ? list.map(asObject).filter((c) => c !== undefined) : [];
};

/**
 * The draft's item for a second save, which replaces the newer one: it takes that one's revision, and the passkeys added
 * since the editor opened. A passkey has no history to come back from, and losing it can lock the user out of the site.
 * One the user removed in the editor stays removed. `opened`: the item as the editor opened it.
 */
export function afterConflict(base: Json, opened: Json, fresh: Json): Json {
  // `base` too: a second conflict in a row must not add the same passkey twice.
  const known = new Set([...passkeysOf(opened), ...passkeysOf(base)].map((c) => asString(c.credentialId)));
  const added = passkeysOf(fresh).filter((c) => !known.has(asString(c.credentialId)));
  const next = { ...base, revisionDate: fresh.revisionDate };
  return added.length ? { ...next, login: { ...asObject(base.login), fido2Credentials: [...passkeysOf(base), ...added] } } : next;
}

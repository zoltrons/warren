// Shared in-memory decrypted vault state inside the offscreen crypto worker. Terminated on lock.
import type { Collection, Folder, VaultList } from "../shared/messages.ts";
import type { SendControls } from "../shared/send-access.ts";
import { asObject, asString, normalizeKeys } from "../shared/validate.ts";
import { loadPsl, type Psl } from "../autofill/match.ts";

export type Json = Record<string, unknown>;

export interface IndexedPasskey {
  itemId: string;
  name: string;
  userName: string;
  credentialId: string;
  discoverable: boolean;
}

export const store = {
  ciphers: undefined as Map<string, Json> | undefined,
  folders: [] as Folder[],
  brokenFolders: 0,
  collections: [] as Collection[],
  organizations: [] as Folder[],
  sends: new Map<string, Json>(),
  sendControls: undefined as SendControls | undefined,
  equivalentDomains: [] as string[][],
  trash: new Map<string, Json>(),
  archive: new Map<string, Json>(),
  cachedList: undefined as { version: string; value: VaultList } | undefined,
  /** Passwords already scored, with the item's name and username (vault-check.ts isWeak), for one version of the word list. */
  weak: { version: -1, seen: new Map<string, boolean>() },
  uriIndex: undefined as { defaultMatch: number; byBase: Map<string, Set<Json>>; always: Set<Json>; equiv: Map<string, Set<string>> } | undefined,
  savedBases: undefined as Set<string> | undefined,
  passkeyIndex: undefined as Map<string, IndexedPasskey[]> | undefined,
  reportHashes: new Map<string, { hash: string; rev: string }>(),
  emergency: undefined as { grantId: string; items: Map<string, Json> } | undefined,
  stashedDraft: undefined as string | undefined,
};

export const getPsl = (): Promise<Psl> => loadPsl(new URL("psl.json", import.meta.url).href);

export function invalidateCaches(): void {
  store.cachedList = undefined;
  store.uriIndex = undefined;
  store.savedBases = undefined;
  store.passkeyIndex = undefined;
}

/** Parses JSON returned by core-wasm into a plain object with camelCase keys. */
export function parseJsonObj(raw: string): Json {
  const parsed: unknown = JSON.parse(raw);
  return asObject(parsed) ?? {};
}

/** Normalizes a decrypted Vaultwarden object's keys once on ingress (PascalCase -> camelCase). */
export function normalizeObj(raw: unknown): Json {
  return asObject(normalizeKeys(raw)) ?? {};
}

export function putCipher(raw: Json, invalidate = true): void {
  if (!store.ciphers) throw new Error("vault not loaded");
  const c = normalizeObj(raw);
  const id = asString(c.id);
  store.ciphers.delete(id);
  store.trash.delete(id);
  store.archive.delete(id);
  let target = store.ciphers;
  if (c.deletedDate) target = store.trash;
  else if (c.archivedDate) target = store.archive;
  target.set(id, c);
  if (invalidate) invalidateCaches();
}

export function getAnyCipher(id: string): Json {
  const c = store.ciphers?.get(id) ?? store.archive.get(id) ?? store.trash.get(id);
  if (!c) throw new Error("item not found");
  return c;
}

export function getLiveCipher(id: string): Json {
  const c = store.ciphers?.get(id);
  if (!c) throw new Error("item not found");
  return c;
}

export const jsonList = (v: unknown): Json[] =>
  Array.isArray(v) ? v.flatMap((x) => { const o = asObject(x); return o ? [o] : []; }) : [];

export const collator = new Intl.Collator();
export const byName = (a: { name: string }, b: { name: string }): number => collator.compare(a.name, b.name);

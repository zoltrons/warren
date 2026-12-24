// Emergency access: a grantor's vault, kept apart from this account's for one view (SECURITY.md 8d).
import * as core from "../../dist/wasm/core_wasm.js";
import type { VaultItem } from "../shared/messages.ts";
import { asString as s } from "../shared/validate.ts";
import { withoutPasskeyKeys } from "./passkey-keys.ts";
import { byName, type Json, jsonList, normalizeObj, parseJsonObj, store } from "./store-state.ts";
import { summary } from "./vault.ts";

export function emergencyView(grantId: string, keyEncrypted: string, encCiphers: unknown[]): VaultItem[] {
  const r = parseJsonObj(core.emergencyView(keyEncrypted, JSON.stringify(encCiphers)));
  if (encCiphers.length && !jsonList(r.ciphers).length) throw new Error("The key from the server opens none of their items");
  const items = new Map(jsonList(r.ciphers).map(normalizeObj).filter((c) => !c.deletedDate).map((c) => [s(c.id), c]));
  store.emergency = { grantId, items };
  return [...items.values()].map((c) => ({ ...summary(c), readOnly: true, canDelete: false, canRestore: false })).toSorted(byName);
}

export function emergencyItem(grantId: string, id: string): Json {
  const c = store.emergency?.grantId === grantId ? store.emergency.items.get(id) : undefined;
  if (!c) throw new Error("Open the vault again");
  return withoutPasskeyKeys(c);
}

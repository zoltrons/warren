// What this browser remembers of an account's keys. The protocol wraps some of them unsigned, so a server can hand out
// ones it made itself: the user key that answers "log in with device", organization keys, and the keys an account had
// before its upgrade to V2. Each is compared with what a secret of the user's opened here before.
import type { VaultCache } from "./store.ts";
import { coreCall } from "./core.ts";
import { msg, UserError } from "./errors.ts";
import { addNotice } from "./notices.ts";
import { getLocal, getSession, setLocal } from "./store.ts";

/** SHA-256 over `<server>|<email>`: names an account on disk without leaving its email there after a logout. */
export const rememberKey = async (serverUrl: string, email: string): Promise<string> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${serverUrl}|${email}`))).toHex();

/** Kept over a logout, like kdfFloors: public-key hash and highest security version (`account_identity`, api.rs). */
export interface AccountPin {
  key: string;
  version: number;
  /** Organization keys as first seen, wrapped by the user key; dropped by the user's own logout, which accepts new ones. */
  orgs?: Record<string, string>;
}

const pinId = (base: string, email: string) => rememberKey(`keys|${base}`, email);

function refusalOf(now: AccountPin, pin: AccountPin | undefined, proven: boolean): string | undefined {
  if (!pin) return proven ? undefined : "errDeviceLoginFirst";
  // From V2 back to V1, or to an older signed state: an answer the server kept from before.
  if (now.version < pin.version) return "errAccountKeysChanged";
  return proven || (now.key && now.key === pin.key) ? undefined : "errAccountKeysChanged";
}

/**
 * Right after a session opened. `proven`: the master password, PIN, biometrics or a passkey opened the user key, so it is
 * the account's; a key another device sent must match what was proven here before.
 */
export async function guardAccountKeys(base: string, email: string, proven: boolean): Promise<void> {
  const now = await coreCall<{ key: string; version: number }>({ op: "accountIdentity" });
  const id = await pinId(base, email);
  const pins = (await getLocal("accountPins")) ?? {};
  const pin = pins[id];
  const refusal = refusalOf(now, pin, proven);
  if (refusal) {
    await coreCall({ op: "lock" }).catch(() => undefined);
    throw new UserError("badServer", msg(refusal));
  }
  if (pin?.key !== now.key || pin.version !== now.version) await setLocal("accountPins", { ...pins, [id]: { ...pin, ...now } });
}

async function mine(): Promise<{ id: string; pins: Record<string, AccountPin> } | undefined> {
  const [server, account] = await Promise.all([getLocal("server"), getLocal("account")]);
  return server && account ? { id: await pinId(server.url, account.email), pins: (await getLocal("accountPins")) ?? {} } : undefined;
}

export async function orgPins(): Promise<Record<string, string>> {
  const own = await mine();
  return own?.pins[own.id]?.orgs ?? {};
}

export interface LoadedOrgKeys {
  pins?: Record<string, string>;
  changed?: string[];
}

async function rememberOrgKeys(orgs: Record<string, string>): Promise<void> {
  const own = await mine();
  const pin = own?.pins[own.id];
  if (!own || !pin || Object.entries(orgs).every(([id, p]) => pin.orgs?.[id] === p)) return;
  await setLocal("accountPins", { ...own.pins, [own.id]: { ...pin, orgs: { ...pin.orgs, ...orgs } } });
}

/** `r`: what the worker's loadVault answered. A changed key is not used (`set_org_keys`, api.rs); the user hears of it once. */
export async function noteOrgKeys(r: LoadedOrgKeys | null, orgs: VaultCache["orgs"] = []): Promise<void> {
  const { pins = {}, changed = [] } = r ?? {};
  await rememberOrgKeys(pins);
  if (!changed.length) return;
  const told = (await getSession()).notices ?? [];
  for (const id of changed) {
    const org = orgs.find((o) => o.id.toLowerCase() === id)?.name || id;
    if (!told.some((n) => n.kind === "orgKeyChanged" && n.org === org)) await addNotice({ kind: "orgKeyChanged", org });
  }
}

/** The user's own logout: at the next login the organizations' keys are taken as they come. */
export async function forgetOrgPins(): Promise<void> {
  const own = await mine();
  const pin = own?.pins[own.id];
  if (own && pin?.orgs) await setLocal("accountPins", { ...own.pins, [own.id]: { key: pin.key, version: pin.version } });
}

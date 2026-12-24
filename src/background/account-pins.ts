// What this browser remembers of an account's keys. The protocol wraps some of them unsigned, so a server can hand out
// ones it made itself: the user key that answers "log in with device", organization keys, and the keys an account had
// before its upgrade to V2. Each is compared with what a secret of the user's opened here before.
import type { VaultCache } from "./store.ts";
import { coreCall } from "./core.ts";
import { msg, UserError } from "./errors.ts";
import { addNotice } from "./notices.ts";
import { getLocal, setLocal } from "./store.ts";

/** SHA-256 over `<server>|<email>`: names an account on disk without leaving its email there after a logout. */
export const rememberKey = async (serverUrl: string, email: string): Promise<string> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${serverUrl}|${email}`))).toHex();

/** Kept over a logout, like kdfFloors: public-key hash and highest security version (`account_identity`, api.rs). */
export interface AccountPin {
  key: string;
  version: number;
  /** Organization keys as first seen, wrapped by the user key; dropped by the user's own logout, which accepts new ones. */
  orgs?: Record<string, string>;
  /** Organizations whose changed key the user was told of. */
  toldOrgs?: string[];
  /** The type each wrapped item key was first seen with (item-types.ts). */
  types?: Record<string, number>;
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
  if (pin?.key !== now.key || pin.version !== now.version) await change(id, (old) => ({ ...old, ...now }));
}

let writes: Promise<unknown> = Promise.resolve();
/** One read-modify-write at a time: a sync and a worker that loads again may both have something to add. */
function change(id: string, next: (pin: AccountPin | undefined) => AccountPin | undefined): Promise<void> {
  const done = writes.then(async () => {
    const pins = (await getLocal("accountPins")) ?? {};
    const pin = next(pins[id]);
    if (pin && pin !== pins[id]) await setLocal("accountPins", { ...pins, [id]: pin });
  });
  writes = done.catch(() => undefined);
  return done;
}

async function ownId(): Promise<string | undefined> {
  const [server, account] = await Promise.all([getLocal("server"), getLocal("account")]);
  return server && account ? pinId(server.url, account.email) : undefined;
}

/** Changes what is kept for the signed-in account; `next` returns its argument to leave it. */
export async function changeOwnPin(next: (pin: AccountPin) => AccountPin): Promise<void> {
  const id = await ownId();
  if (id) await change(id, (pin) => pin && next(pin));
}

export async function orgPins(): Promise<Record<string, string>> {
  const id = await ownId();
  return (id && (await getLocal("accountPins"))?.[id]?.orgs) || {};
}

export interface LoadedOrgKeys {
  pins?: Record<string, string>;
  changed?: string[];
}

/** `r`: what the worker's loadVault answered. A changed key is not used (`set_org_keys`, api.rs); the user hears of it once. */
export async function noteOrgKeys(r: LoadedOrgKeys | null, orgs: VaultCache["orgs"] = []): Promise<void> {
  const { pins = {}, changed = [] } = r ?? {};
  let news: string[] = [];
  await changeOwnPin((pin) => {
    news = changed.filter((id) => !pin.toldOrgs?.includes(id));
    if (!news.length && Object.entries(pins).every(([id, p]) => pin.orgs?.[id] === p)) return pin;
    return { ...pin, orgs: { ...pin.orgs, ...pins }, toldOrgs: [...(pin.toldOrgs ?? []), ...news] };
  });
  for (const id of news) await addNotice({ kind: "orgKeyChanged", org: orgs.find((o) => o.id.toLowerCase() === id)?.name || id });
}

/** The user's own logout: at the next login the organizations' keys are taken as they come. */
export const forgetOrgPins = (): Promise<void> => changeOwnPin((pin) => {
  const { orgs: _, toldOrgs: __, ...rest } = pin;
  return rest;
});

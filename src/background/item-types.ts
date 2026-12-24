// An item's type is not encrypted, and all of an item's fields share one key: a server could send a login again as a card
// or an identity, with its password in a field that is offered on every site. No client gives two types one wrapped key,
// so the type a key was first seen with is kept (over a logout, account-pins.ts), and an item of another type is not taken.
import { ci } from "../shared/validate.ts";
import { changeOwnPin } from "./account-pins.ts";

const LOGIN = 1;
const typeOf = (c: unknown) => Number(ci(c, "type"));
/** The end of the wrapped key: part of its MAC, which the server cannot change. Undefined for an item without a key. */
const tagOf = (c: unknown): string | undefined => {
  const k = ci(c, "key");
  return typeof k === "string" && k ? k.slice(-24) : undefined;
};

/** `items` without those of another type than their key's; `types` is `known` with the new keys, a login's first. */
export function keepTypes(items: unknown[], known: Record<string, number> = {}): { kept: unknown[]; types: Record<string, number> } {
  const types = new Map(Object.entries(known));
  for (const c of [...items.filter((i) => typeOf(i) === LOGIN), ...items]) {
    const tag = tagOf(c);
    if (tag && !types.has(tag)) types.set(tag, typeOf(c));
  }
  const kept = items.filter((c) => {
    const tag = tagOf(c);
    return !tag || types.get(tag) === typeOf(c);
  });
  return { kept, types: Object.fromEntries(types) };
}

/** shortcut: about 30 bytes stay per wrapped key ever seen; prune if an account ever holds hundreds of thousands. */
export async function dropRetyped(items: unknown[]): Promise<unknown[]> {
  let { kept } = keepTypes(items);
  await changeOwnPin((pin) => {
    const r = keepTypes(items, pin.types);
    ({ kept } = r);
    return Object.keys(r.types).length === Object.keys(pin.types ?? {}).length ? pin : { ...pin, types: r.types };
  });
  return kept;
}

/** The server's copy of an item just saved, with the type it was sent with. */
export const asSent = (sent: Record<string, unknown>, answer: Record<string, unknown>): Record<string, unknown> => ({
  ...Object.fromEntries(Object.entries(answer).filter(([k]) => k.toLowerCase() !== "type")),
  type: ci(sent, "type") ?? ci(answer, "type"),
});

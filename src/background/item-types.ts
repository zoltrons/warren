// An item's type is not encrypted, and all of an item's fields share one key: a server could send a login again as a card
// or an identity, with its password in a field that is offered on every site.
import { ci } from "../shared/validate.ts";

const LOGIN = 1;
const idOf = (c: unknown) => ci(c, "id");
const typeOf = (c: unknown) => Number(ci(c, "type"));
const keyOf = (c: unknown): string | undefined => {
  const k = ci(c, "key");
  return typeof k === "string" && k ? k : undefined;
};

/**
 * The synced items `next` against the cached ones `before`: no client changes an item's type, so one whose type changed
 * stays as it was; and no client gives two types one wrapped key, so only the type known for a key (else the login)
 * stays. An item seen here for the first time with no key of its own cannot be checked.
 */
export function keepTypes(next: unknown[], before: unknown[]): unknown[] {
  const known = new Map(before.map((c) => [idOf(c), c]));
  const byKey = new Map<string, number>();
  for (const c of [...before, ...next.filter((n) => typeOf(n) === LOGIN), ...next]) {
    const key = keyOf(c);
    if (key && !byKey.has(key)) byKey.set(key, typeOf(c));
  }
  return next.flatMap((c) => {
    const old = known.get(idOf(c));
    if (old !== undefined && !Object.is(typeOf(old), typeOf(c))) return [old];
    const key = keyOf(c);
    return key && !Object.is(byKey.get(key), typeOf(c)) ? [] : [c];
  });
}

/** The server's copy of an item just saved, with the type it was sent with. */
export const asSent = (sent: Record<string, unknown>, answer: Record<string, unknown>): Record<string, unknown> => ({
  ...Object.fromEntries(Object.entries(answer).filter(([k]) => k.toLowerCase() !== "type")),
  type: ci(sent, "type") ?? ci(answer, "type"),
});

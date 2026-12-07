// Schema-first runtime validators. Zero dependencies; tolerant of unknown fields and (via `ci`)
// Vaultwarden's mixed PascalCase/camelCase keys.

export class ValidationError extends Error {
  override name = "ValidationError";
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export const asString = (v: unknown): string => (typeof v === "string" ? v : "");
export const asObject = (v: unknown): Record<string, unknown> | undefined => (isPlainObject(v) ? v : undefined);

export type Validator<T> = (v: unknown, path: string) => T;
export type Infer<V> = V extends Validator<infer T> ? T : never;

const fail = (path: string, want: string, v: unknown): never => {
  throw new ValidationError(`${path || "value"}: expected ${want}, got ${v === null ? "null" : typeof v}`);
};

export const str: Validator<string> = (v, p) => (typeof v === "string" ? v : fail(p, "string", v));
export const num: Validator<number> = (v, p) => (typeof v === "number" && Number.isFinite(v) ? v : fail(p, "number", v));
export const u32: Validator<number> = (v, p) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 0xffff_ffff ? v : fail(p, "whole number 0..4294967295", v);
export const bool: Validator<boolean> = (v, p) => (typeof v === "boolean" ? v : fail(p, "boolean", v));
export const unknownValue: Validator<unknown> = (v) => v;
export const record: Validator<Record<string, unknown>> = (v, p) => (isPlainObject(v) ? v : fail(p, "object", v));

export const strRecord: Validator<Record<string, string>> = (v, p) => {
  const rec = record(v, p);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(rec)) out[k] = str(val, `${p}.${k}`);
  return out;
};

export const capped =
  (max: number): Validator<string> =>
  (v, p) => {
    const s = str(v, p);
    if (s.length > max) throw new ValidationError(`${p}: too long`);
    return s;
  };

export const opt =
  <T>(inner: Validator<T>): Validator<T | undefined> =>
  (v, p) =>
    v === undefined || v === null ? undefined : inner(v, p);

export const arr =
  <T>(inner: Validator<T>): Validator<T[]> =>
  (v, p) =>
    Array.isArray(v) ? v.map((x, i) => inner(x, `${p}[${i}]`)) : fail(p, "array", v);

export const bounded =
  <T>(max: number, inner: Validator<T>): Validator<T[]> =>
  (v, p) => {
    if (Array.isArray(v) && v.length > max) throw new ValidationError(`${p}: too many`);
    return arr(inner)(v, p);
  };

export const literal =
  <const T extends readonly (string | number)[]>(...values: T): Validator<T[number]> =>
  (v, p) => {
    for (const candidate of values) if (v === candidate) return candidate;
    return fail(p, values.join("|"), v);
  };

export const refine =
  <T>(inner: Validator<T>, check: (val: T, path: string) => void): Validator<T> =>
  (v, p) => {
    const out = inner(v, p);
    check(out, p);
    return out;
  };

/** Case-insensitive own-property lookup. */
export function ci(o: unknown, key: string): unknown {
  if (!isPlainObject(o)) return undefined;
  if (Object.hasOwn(o, key)) return o[key];
  const k = key.toLowerCase();
  for (const name of Object.keys(o)) if (name.toLowerCase() === k) return o[name];
  return undefined;
}

/** The own key `ci` would read for `key` (Vaultwarden's own casing), or `key` itself: for writing a field back. */
export const ciKey = (o: object, key: string): string => Object.keys(o).find((n) => n.toLowerCase() === key.toLowerCase()) ?? key;

/** Lower-cases the leading character of every object key recursively (PascalCase -> camelCase) once at a boundary. */
export function normalizeKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalizeKeys);
  if (!isPlainObject(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    const nk = k.length > 0 && k[0] !== k[0]?.toLowerCase() ? `${k[0]?.toLowerCase() ?? ""}${k.slice(1)}` : k;
    Object.defineProperty(out, nk, { value: normalizeKeys(val), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export type Shape = Record<string, Validator<unknown>>;
type OptKeys<S extends Shape> = { [K in keyof S]: undefined extends ReturnType<S[K]> ? K : never }[keyof S];
type ReqKeys<S extends Shape> = Exclude<keyof S, OptKeys<S>>;
export type Out<S extends Shape> = { [K in ReqKeys<S>]: ReturnType<S[K]> } & { [K in OptKeys<S>]?: Exclude<ReturnType<S[K]>, undefined> };

/** Object validator. Keys are matched case-insensitively; unknown keys are ignored; omitted optional keys stay absent. */
export const obj =
  <S extends Shape>(shape: S): Validator<Out<S>> =>
  (v, p) => {
    if (!isPlainObject(v)) fail(p, "object", v);
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(shape)) {
      const parsed = val(ci(v, k), p ? `${p}.${k}` : k);
      if (parsed !== undefined) out[k] = parsed;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated field-by-field against S above
    return out as Out<S>;
  };

type VariantEntry = Shape | Validator<Record<string, unknown>>;
type VariantOut<Tag extends string, K extends string, E extends VariantEntry> =
  E extends Validator<infer R> ? R & Record<Tag, K> : E extends Shape ? Record<Tag, K> & Out<E> : never;

/** Schema-first discriminated union: define each variant once and infer both the TS union and the runtime parser. */
export function taggedUnion<Tag extends string, M extends Record<string, VariantEntry>>(
  tag: Tag,
  variants: M,
  unknownMsg = `unknown ${tag}`,
): Validator<{ [K in keyof M & string]: VariantOut<Tag, K, M[K]> }[keyof M & string]> {
  const compiled = new Map<string, Validator<unknown>>();
  for (const [k, entry] of Object.entries(variants)) {
    compiled.set(
      k,
      typeof entry === "function"
        ? (v, p) => ({ ...entry(v, p), [tag]: literal(k)(ci(v, tag), p ? `${p}.${tag}` : tag) })
        : obj({ ...entry, [tag]: literal(k) }),
    );
  }
  type Union = { [K in keyof M & string]: VariantOut<Tag, K, M[K]> }[keyof M & string];
  return (v, p) => {
    const k = isPlainObject(v) ? v[tag] : undefined;
    const validator = typeof k === "string" ? compiled.get(k) : undefined;
    if (!validator) throw new ValidationError(unknownMsg);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- matched by exact tag key k in compiled map
    return validator(v, p) as Union;
  };
}

/** Strictly-typed exhaustive table dispatch over a discriminated union (single verified bridge for correlated union lookup). */
export function dispatchBy<Tag extends string, R extends Record<Tag, string>, Ret>(
  tag: Tag,
  handlers: { [K in R[Tag]]: (req: Extract<R, Record<Tag, K>>) => Ret },
  req: R,
): Ret {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- handlers[req[tag]] is correlated to req by Tag
  const fn = handlers[req[tag]] as (r: R) => Ret;
  return fn(req);
}

export const parse = <T>(validator: Validator<T>, v: unknown): T => validator(v, "");

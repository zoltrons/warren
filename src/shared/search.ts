// Vault search language: words, "quoted phrases", -exclusions and `qualifier:value` (title, username, url, ...).
// Only the qualifiers below are special, so a query like `https://github` is still plain text.

import type { VaultItem } from "./messages.ts";
import { isInsecureUri } from "./uri-tools.ts";
import { website } from "./url.ts";

const FIELDS = ["title", "name", "username", "email", "url", "domain", "host", "folder", "type", "is"] as const;
type Field = (typeof FIELDS)[number];

export interface Clause {
  not: boolean;
  field?: Field;
  value: string;
}

/** What a clause can look at, already passed through `folded` (once per list, not once per keystroke). */
export interface Searchable {
  name: string;
  sub: string;
  uris: string[];
  folder: string;
  /** Names the type answers to (localised and English). */
  type: string[];
  flags: string[];
}

const TOKEN = /(-?)(?:([a-z]+):)?(?:"([^"]*)"|(\S+))/gi;

/**
 * Case-, accent- and dotted/dotless-i-blind form of a text for matching: "Zürich" and "zurich", "İstanbul" and
 * "istanbul", "KILIT" and "kılıt" all meet. NFD first, so "İ" splits into "I" plus a mark that is then dropped.
 */
export const fold = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i");

/** An item's search text folded, for matchesQuery. */
export const folded = (i: Searchable): Searchable => ({ ...i, name: fold(i.name), sub: fold(i.sub), uris: i.uris.map(fold), folder: fold(i.folder), type: i.type.map(fold) });

const asField = (raw: string | undefined): Field | undefined => {
  const lower = raw?.toLowerCase();
  return FIELDS.find((f) => f === lower);
};

export function parseQuery(query: string): Clause[] {
  const out: Clause[] = [];
  for (const m of query.matchAll(TOKEN)) {
    const field = asField(m[2]);
    const raw = m[3] ?? m[4] ?? "";
    // An unknown "word:" prefix belongs to the text (a URL scheme, a time like 10:30, ...).
    const text = fold(field ? raw : `${m[2] ? `${m[2]}:` : ""}${raw}`);
    if (!text) continue;
    // A pasted address finds its site whatever the path: its host as domain:. "https://git" (no dot) is still being typed.
    const pasted = !field && /^https?:\/\/[^/]+\.[^/]/.test(text) ? hostOf(text).replace(/^www\./, "") : "";
    if (pasted) out.push({ not: m[1] === "-", field: "domain", value: pasted });
    else out.push({ not: m[1] === "-", ...(field ? { field } : {}), value: text });
  }
  return out;
}

const hostOf = (u: string): string => URL.parse(/^[a-z][\w+.-]*:/i.test(u) ? u : `https://${u}`)?.hostname.toLowerCase() ?? "";

const MATCHERS: Record<Field, (v: string, i: Searchable) => boolean> = {
  title: (v, i) => i.name.includes(v),
  name: (v, i) => i.name.includes(v),
  username: (v, i) => i.sub.includes(v),
  email: (v, i) => i.sub.includes("@") && i.sub.includes(v),
  url: (v, i) => i.uris.some((u) => u.includes(v)),
  domain: (v, i) => i.uris.some((u) => hostOf(u).includes(v)),
  host: (v, i) => i.uris.some((u) => hostOf(u).includes(v)),
  folder: (v, i) => i.folder.includes(v),
  type: (v, i) => i.type.some((n) => n.startsWith(v)),
  is: (v, i) => i.flags.includes(v),
};

function clauseMatches(c: Clause, i: Searchable): boolean {
  if (c.field) return MATCHERS[c.field](c.value, i);
  return i.name.includes(c.value) || i.sub.includes(c.value) || i.uris.some((u) => u.includes(c.value));
}

/** Every positive clause must match and no excluded clause may. */
export const matchesQuery = (clauses: Clause[], item: Searchable): boolean => clauses.every((c) => clauseMatches(c, item) !== c.not);

function rankName(name: string, q: string): number {
  if (name.startsWith(q)) return 0;
  if (name.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q))) return 1;
  if (name.includes(q)) return 2;
  return 3;
}

/**
 * Search results, best first: the name starting with the query, then a word of the name starting with it, then the
 * name containing it, then the rest (a username or website match). Ties keep the chosen sort order.
 */
export function byRelevance<T extends { name: string }>(items: T[], query: string, foldedName?: (item: T) => string): T[] {
  const q = fold(query.trim());
  return items
    .map((item, at) => ({ item, at, r: rankName(foldedName ? foldedName(item) : fold(item.name), q) }))
    .toSorted((a, b) => a.r - b.r || a.at - b.at)
    .map((x) => x.item);
}

type Listed = Pick<VaultItem, "id" | "type" | "sub" | "uris">;

function grouped<T extends Listed>(items: readonly T[], owner: (i: T) => string): T[][] {
  const byKey = new Map<string, T[]>();
  for (const i of items) {
    // With its port: services on one home server are different sites.
    const host = i.type === 1 ? (i.uris.map(website).find(Boolean)?.host.replace(/^www\./, "") ?? "") : "";
    if (!host) continue;
    const key = `${host}\n${fold(i.sub)}\n${owner(i)}`;
    const group = byKey.get(key);
    if (group) group.push(i);
    else byKey.set(key, [i]);
  }
  return [...byKey.values()].filter((g) => g.length > 1);
}

/** Ids of logins that share a site (host and port of the first website) and a username with another login: import leftovers. */
export const duplicateIds = (items: readonly Listed[]): Set<string> => new Set(grouped(items, () => "").flatMap((g) => g.map((i) => i.id)));

/**
 * The duplicates that can become one item: the user may change and delete them all, and the same people see each. Their
 * username is one but for its case: "ayşe" and "ayse" are two accounts, and two logins without a username may be too.
 */
export const duplicateGroups = (items: readonly VaultItem[]): VaultItem[][] =>
  grouped(
    items.filter((i) => i.sub.trim() && !i.readOnly && i.canDelete !== false && !i.hidesPassword),
    (i) => [i.sub.trim().toLowerCase(), i.organizationId ?? "", ...(i.collectionIds ?? []).toSorted()].join(),
  );

const YEAR_MS = 365 * 24 * 3600 * 1000;

/** A login password not changed for over a year (never changed: counted from the item's creation). */
export const passwordIsOld = (i: VaultItem): boolean => i.type === 1 && !i.noPassword && Date.now() - (i.passwordDate ?? i.creationDate ?? Date.now()) > YEAR_MS;

/** What `is:` answers to from an item alone (the popup adds `duplicate`, which needs the whole list). */
export const ITEM_FLAGS: Record<string, (i: VaultItem) => boolean> = {
  favorite: (i) => i.favorite, reused: (i) => !!i.reused, weak: (i) => !!i.weak, totp: (i) => i.hasTotp, reprompt: (i) => !!i.reprompt,
  passkey: (i) => !!i.hasPasskey, nopassword: (i) => !!i.noPassword, readonly: (i) => i.readOnly, insecure: (i) => i.uris.some(isInsecureUri),
  expired: (i) => !!i.expired, old: passwordIsOld,
};

export const itemFlags = (i: VaultItem): string[] => Object.keys(ITEM_FLAGS).filter((f) => ITEM_FLAGS[f]?.(i));

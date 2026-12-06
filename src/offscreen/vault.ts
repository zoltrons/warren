// Decrypted vault held in the crypto worker's memory. Dropped when the worker is terminated (lock).
import * as core from "../../dist/wasm/core_wasm.js";
import type { Collection, Folder, KdfParams, PasskeyCandidate, SecurityReport, SendItem, VaultItem, VaultList } from "../shared/messages.ts";
import { csvToExport, itemsToCsv } from "../shared/csv.ts";
import { shownBrand } from "../shared/card.ts";
import { linkedValue } from "../shared/linked-fields.ts";
import { commonWordsVersion, passwordLevel } from "../shared/strength.ts";
import { parseRange, sha1Hex } from "../shared/pwned-range.ts";
import { isInsecureUri } from "../shared/uri-tools.ts";
import { b64u, emailAt } from "../shared/url.ts";
import { loadTotpSites, offersTotp } from "../shared/totp-sites.ts";
import { asObject as o, asString as s, ci, ciKey } from "../shared/validate.ts";
import { MATCH, Psl, parseUri, uriMatches } from "../autofill/match.ts";
import * as fido2 from "./fido2.ts";
import { restorePasskeyKeys, withoutPasskeyKeys } from "./passkey-keys.ts";
import { hidesPasswords, restoreHiddenPasswords, withoutHiddenPasswords } from "./hidden-passwords.ts";

type Json = Record<string, unknown>;

let ciphers: Map<string, Json> | undefined;
let folders: Folder[] = [];
/** Folders that did not decrypt: the list goes on without them, an export does not (see exportJson). */
let brokenFolders = 0;
let collections: Collection[] = [];
let organizations: Folder[] = [];
let sends = new Map<string, Json>();


/** Trashed items: shown only in the trash view, never matched or filled. */
let trash = new Map<string, Json>();
/** Archived items: listed only in the archive view, never matched, filled or offered for a passkey sign-in. */
let archive = new Map<string, Json>();

const collator = new Intl.Collator();
const byName = (a: { name: string }, b: { name: string }) => collator.compare(a.name, b.name);

/** Cached listVault() result, URI domain index, and passkey RP ID index; invalidated on vault mutations. */
let cachedList: { version: number; value: VaultList } | undefined;
let uriIndex: { defaultMatch: number; byBase: Map<string, Set<Json>>; always: Set<Json> } | undefined;
interface IndexedPasskey {
  itemId: string;
  name: string;
  userName: string;
  credentialId: string;
  discoverable: boolean;
}
let passkeyIndex: Map<string, IndexedPasskey[]> | undefined;

function invalidateCaches(): void {
  cachedList = undefined;
  uriIndex = undefined;
  passkeyIndex = undefined;
}

function put(c: Json): void {
  const id = s(ci(c, "id"));
  ciphers!.delete(id);
  trash.delete(id);
  archive.delete(id);
  (ci(c, "deletedDate") ? trash : ci(c, "archivedDate") ? archive : ciphers!).set(id, c);
  invalidateCaches();
}

export function loadVault(encCiphers: unknown[], encFolders: unknown[], encSends: unknown[], orgKeys: Record<string, string>, encCollections: unknown[], orgs: Folder[]): void {
  // Organization keys are an extra: a key we cannot open (or an account without an RSA private key)
  // must leave the personal vault usable. Items under it are reported as undecryptable instead.
  if (Object.keys(orgKeys).length) {
    try {
      core.setOrgKeys(JSON.stringify(orgKeys));
    } catch {
      /* org items end up in `failed` below, everything else still decrypts */
    }
  }
  const r = JSON.parse(core.decryptCipherList(JSON.stringify(encCiphers))) as { ciphers: Json[]; failed: { id: string }[] };
  ciphers = new Map();
  trash = new Map();
  archive = new Map();
  invalidateCaches();
  for (const c of r.ciphers) put(c);
  // Keep undecryptable items visible instead of silently hiding them.
  // `personal`: a live personal item, which an export must not leave out without saying so.
  const enc = new Map((encCiphers as Json[]).map((c) => [s(ci(c, "id")), c]));
  for (const f of r.failed) {
    const c = enc.get(f.id);
    ciphers.set(f.id, { id: f.id, type: 0, name: "", failed: true, personal: !ci(c, "organizationId") && !ci(c, "deletedDate") });
  }
  const fr = JSON.parse(core.decryptFolders(JSON.stringify(encFolders))) as { folders: Json[]; failed: unknown[] };
  brokenFolders = fr.failed.length;
  const sr = JSON.parse(core.decryptSendList(JSON.stringify(encSends))) as { sends: Json[]; failed: { id: string }[] };
  sends = new Map([...sr.sends, ...sr.failed.map((f) => ({ id: f.id, failed: true }))].map((x) => [s(ci(x, "id")), x]));
  const named = (r: { folders: Json[] }) => r.folders.map((f) => ({ id: s(ci(f, "id")), name: s(ci(f, "name")) })).sort((a, b) => a.name.localeCompare(b.name));
  folders = named(fr);
  // Collection names use their organization's key (decryptFolders picks it by organizationId).
  const decrypted = (JSON.parse(core.decryptFolders(JSON.stringify(encCollections))) as { folders: Json[] }).folders;
  const byId = new Map(decrypted.map((c) => [s(ci(c, "id")), c]));
  // Type 1 is the user's own "My Items" collection (Vaultwarden after 1.37.5): listed first, like the official apps.
  // One that outlived its owner's membership is shared and named after them (`defaultUserCollectionEmail`).
  collections = named({ folders: decrypted })
    .map((c) => {
      const raw = byId.get(c.id);
      return { ...c, name: s(ci(raw, "defaultUserCollectionEmail")) || c.name, organizationId: s(ci(raw, "organizationId")), readOnly: ci(raw, "readOnly") === true, ...(ci(raw, "type") === 1 ? { myItems: true as const } : {}) };
    })
    .sort((a, b) => Number(!!b.myItems) - Number(!!a.myItems) || a.name.localeCompare(b.name));
  organizations = orgs;
  invalidateCaches();
}

export function upsertCipher(enc: Json): void {
  if (!ciphers) throw new Error("vault not loaded");
  put(JSON.parse(core.decryptCipher(JSON.stringify(enc))) as Json);
}

export const loaded = (): boolean => ciphers !== undefined;

export function summary(c: Json): VaultItem {
  const type = Number(ci(c, "type"));
  const login = o(ci(c, "login"));
  const sub =
    type === 1 ? s(ci(login, "username"))
    : type === 3 ? s(ci(o(ci(c, "card")), "cardholderName"))
    : type === 4 ? [ci(o(ci(c, "identity")), "firstName"), ci(o(ci(c, "identity")), "lastName")].map(s).join(" ").trim()
    : type === 5 ? s(ci(o(ci(c, "sshKey")), "keyFingerprint"))
    : type === 6 ? s(ci(o(ci(c, "bankAccount")), "bankName"))
    : type === 7 ? [ci(o(ci(c, "driversLicense")), "firstName"), ci(o(ci(c, "driversLicense")), "lastName")].map(s).join(" ").trim()
    : type === 8 ? [ci(o(ci(c, "passport")), "givenName"), ci(o(ci(c, "passport")), "surname")].map(s).join(" ").trim()
    : "";
  const uris = (Array.isArray(ci(login, "uris")) ? (ci(login, "uris") as unknown[]) : []).map((u) => s(ci(u, "uri"))).filter(Boolean);
  const time = (v: unknown) => {
    const n = Date.parse(s(v));
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    id: s(ci(c, "id")),
    type,
    name: s(ci(c, "name")),
    sub,
    uris,
    folderId: s(ci(c, "folderId")) || undefined,
    favorite: ci(c, "favorite") === true,
    // An undecryptable item must never be re-encrypted from its empty placeholder.
    readOnly: ci(c, "edit") === false || c.failed === true,
    hasTotp: !!s(ci(login, "totp")),
    ...(type === 1 && !s(ci(login, "password")) ? { noPassword: true } : {}),
    ...(Array.isArray(ci(login, "fido2Credentials")) && (ci(login, "fido2Credentials") as unknown[]).length ? { hasPasskey: true } : {}),
    ...(Number(ci(c, "reprompt")) === 1 ? { reprompt: true } : {}),
    ...(hidesPasswords(c) ? { hidesPassword: true } : {}),
    ...(typeof ci(login, "autofillOnPageLoad") === "boolean" ? { autofillOnPageLoad: ci(login, "autofillOnPageLoad") as boolean } : {}),
    revisionDate: time(ci(c, "revisionDate")),
    creationDate: time(ci(c, "creationDate")),
    ...(type === 3 ? { brand: shownBrand(s(ci(o(ci(c, "card")), "brand")), s(ci(o(ci(c, "card")), "number"))) } : {}),
    ...(c.failed ? { failed: true } : {}),
  };
}

export function listVault(): VaultList | null {
  if (!ciphers) return null;
  const version = commonWordsVersion();
  if (cachedList && cachedList.version === version) return cachedList.value;
  const sorted = (m: Map<string, Json>) => [...m.values()].map(summary).sort(byName);
  // Reuse and weakness are worked out here so the list can flag them without ever receiving a password.
  const uses = new Map<string, number>();
  const passwords = new Map<Json, string>();
  for (const c of ciphers.values()) {
    const pw = Number(ci(c, "type")) === 1 ? s(ci(o(ci(c, "login")), "password")) : "";
    if (pw) {
      passwords.set(c, pw);
      uses.set(pw, (uses.get(pw) ?? 0) + 1);
    }
  }
  const items = [...ciphers.values()]
    .map((c) => {
      const pw = passwords.get(c);
      const item = summary(c);
      if (!pw) return item;
      const count = uses.get(pw)!;
      return { ...item, ...(count > 1 ? { reused: count } : {}), ...(passwordLevel(pw) === 0 ? { weak: true } : {}) };
    })
    .sort(byName);
  const value: VaultList = { items, folders, trash: sorted(trash), archive: sorted(archive), organizations, collections };
  cachedList = { version, value };
  return value;
}

/**
 * id -> SHA-1 of the item's password and the revision it was taken at, kept from the last report so range answers can
 * be matched without the passwords. A sync in between keeps it; an item edited since no longer matches (exposedFromRange).
 */
let reportHashes = new Map<string, { hash: string; rev: string }>();

/**
 * Reused, weak and insecure-site logins as item ids, plus the SHA-1 prefixes a breach check has to ask for. No password
 * and no suffix leaves the worker: the popup fetches the ranges and hands the answers back (exposedFromRange).
 */
export async function securityReport(): Promise<SecurityReport> {
  if (!ciphers) throw new Error("vault not loaded");
  await loadTotpSites();
  const logins = [...ciphers.values()].filter((c) => !c.failed && Number(ci(c, "type")) === 1);
  const pw = (c: Json) => s(ci(o(ci(c, "login")), "password"));
  const uses = new Map<string, number>();
  for (const c of logins) if (pw(c)) uses.set(pw(c), (uses.get(pw(c)) ?? 0) + 1);
  const id = (c: Json) => s(ci(c, "id"));
  reportHashes = new Map();
  const uniquePws = [...uses.keys()];
  const hashed = new Map<string, string>(await Promise.all(uniquePws.map(async (p) => [p, await sha1Hex(p)] as const)));
  for (const c of logins) {
    const p = pw(c);
    if (p) reportHashes.set(id(c), { hash: hashed.get(p)!, rev: s(ci(c, "revisionDate")) });
  }
  return {
    reused: logins.filter((c) => pw(c) && uses.get(pw(c))! > 1).map(id),
    weak: logins.filter((c) => pw(c) && passwordLevel(pw(c)) === 0).map(id),
    noTotp: logins.filter((c) => !s(ci(o(ci(c, "login")), "totp")) && (ci(o(ci(c, "login")), "uris") as unknown[] | undefined)?.some((u) => offersTotp(URL.parse(s(ci(u, "uri")))?.hostname ?? ""))).map(id),
    insecure: logins.filter((c) => (ci(o(ci(c, "login")), "uris") as unknown[] | undefined)?.some((u) => isInsecureUri(s(ci(u, "uri"))))).map(id),
    prefixes: [...new Set([...reportHashes.values()].map((h) => h.hash.slice(0, 5)))],
  };
}

/** The items whose password hash starts with `prefix` and appears in the range answer `body`, with its count. */
export function exposedFromRange(prefix: string, body: string): { id: string; count: number }[] {
  const range = parseRange(body);
  const out: { id: string; count: number }[] = [];
  for (const [id, { hash, rev }] of reportHashes) {
    const count = hash.startsWith(prefix) && s(ci(ciphers?.get(id) ?? {}, "revisionDate")) === rev ? range.get(hash.slice(5)) : undefined;
    if (count) out.push({ id, count });
  }
  return out;
}

function get(id: string): Json {
  const c = ciphers?.get(id) ?? archive.get(id) ?? trash.get(id);
  if (!c) throw new Error("item not found");
  return c;
}

/** An item that may be filled or signed with: never one in the trash. */
function live(id: string): Json {
  const c = ciphers?.get(id);
  if (!c) throw new Error("item not found");
  return c;
}

/**
 * Full decrypted item for the item view / edit form, minus each passkey's private key: nothing outside this worker
 * signs, so it never leaves. prepareSave puts it back from the worker's copy.
 */
export const getCipher = (id: string): Json => withoutHiddenPasswords(withoutPasskeyKeys(get(id)));

export const cipherSummary = (id: string): VaultItem => summary(get(id));

/** Emergency access: the one grantor vault being viewed. Only here, never stored; the worker dies with the lock. */
let emergency: { grantId: string; items: Map<string, Json> } | undefined;

export function emergencyView(grantId: string, keyEncrypted: string, encCiphers: unknown[]): VaultItem[] {
  const r = JSON.parse(core.emergencyView(keyEncrypted, JSON.stringify(encCiphers))) as { ciphers: Json[] };
  const items = new Map(r.ciphers.filter((c) => !ci(c, "deletedDate")).map((c) => [s(ci(c, "id")), c]));
  emergency = { grantId, items };
  return [...items.values()].map((c) => ({ ...summary(c), readOnly: true })).sort((a, b) => a.name.localeCompare(b.name));
}

export function emergencyItem(grantId: string, id: string): Json {
  const c = emergency?.grantId === grantId ? emergency.items.get(id) : undefined;
  if (!c) throw new Error("Open the vault again");
  return withoutPasskeyKeys(c);
}

/**
 * Encrypts an edited/new personal Login or Note. Mirrors the official clients: a changed password, and a hidden field
 * changed or removed, is pushed to passwordHistory (max 5), and edits carry lastKnownRevisionDate so the server refuses
 * to overwrite a newer copy.
 */
export function prepareSave(input: Json): Json {
  const id = s(input.id);
  const existing = id ? get(id) : undefined;
  const item = restoreHiddenPasswords(restorePasskeyKeys(input, existing), existing);
  if (existing && summary(existing).readOnly) throw new Error("item is read-only");
  // An edit never moves an item between vaults (that is prepareShare). A new one may be created in an organization
  // the user can add to (the server checks the collections).
  if (existing) item.organizationId = ci(existing, "organizationId") ?? null;
  else if (ci(item, "organizationId") && !collections.some((c) => c.organizationId === ci(item, "organizationId") && !c.readOnly))
    throw new Error("You cannot add items to this organization");
  if (existing) {
    const now = new Date().toISOString();
    const old: string[] = [];
    const oldPw = s(ci(o(ci(existing, "login")), "password"));
    const login = o(item.login);
    if (Number(item.type) === 1 && login && oldPw && oldPw !== s(login.password)) {
      old.push(oldPw);
      login.passwordRevisionDate = now;
    }
    // A hidden field whose value changed or that went keeps its old value too, as "name: value" (official clients).
    const hidden = (x: Json) => (Array.isArray(ci(x, "fields")) ? (ci(x, "fields") as Json[]) : []).filter((f) => Number(ci(f, "type")) === 1 && s(ci(f, "name")));
    const kept = hidden(item);
    for (const f of hidden(existing)) {
      const [name, value] = [s(ci(f, "name")), s(ci(f, "value"))];
      if (value && !kept.some((g) => s(ci(g, "name")) === name && s(ci(g, "value")) === value)) old.push(`${name}: ${value}`);
    }
    if (old.length) {
      const history = Array.isArray(ci(existing, "passwordHistory")) ? (ci(existing, "passwordHistory") as unknown[]) : [];
      item.passwordHistory = [...old.map((password) => ({ password, lastUsedDate: now })), ...history].slice(0, 5);
    }
  }
  // A new item (also a clone or a passkey's new login) gets its own key, which binds its URIs to it (cipher.rs).
  const enc = JSON.parse(core.encryptCipher(JSON.stringify(item), !existing)) as Json;
  // The revision the draft was read at, not the worker's: a sync since then must make the server refuse a stale draft.
  if (existing) enc.lastKnownRevisionDate = ci(item, "revisionDate") ?? ci(existing, "revisionDate");
  // Vaultwarden un-archives an item saved without its archivedDate, so an edit has to carry it.
  if (existing && ci(existing, "archivedDate")) enc.archivedDate = ci(existing, "archivedDate");
  return enc;
}

/** A personal item, encrypted for organization `orgId` (its own key re-wrapped), for PUT /ciphers/{id}/share. */
export function prepareShare(id: string, orgId: string): Json {
  const c = get(id);
  if (ci(c, "organizationId")) throw new Error("The item already belongs to an organization");
  if (!organizations.some((o) => o.id === orgId)) throw new Error("Unknown organization");
  // The worker's own copy: it still holds the passkey private keys the popup never sees.
  const enc = JSON.parse(core.moveCipherToOrg(JSON.stringify(c), orgId)) as Json;
  enc.lastKnownRevisionDate = ci(c, "revisionDate");
  return enc;
}

/**
 * Any text sealed with the user key: folder names, and every `encryptText` caller (seal.ts: PIN, private records,
 * generator history). Never give it an item key: nothing would store that key, and the text could not be read again.
 */
export const encryptName = (name: string): string => s(o(JSON.parse(core.encryptCipher(JSON.stringify({ type: 2, name }), false)))?.name);

/**
 * Save bar: the item with a new password, encrypted for the server, as of the revision the prompt was made for. A
 * copy that changed since (a sync, an edit elsewhere) is not overwritten, here or on the server (lastKnownRevisionDate).
 */
export function preparePassword(id: string, password: string, revisionDate: number | undefined, username?: string): Json {
  const item = withoutPasskeyKeys(get(id));
  if (hidesPasswords(item)) throw new Error("Your organization hides this login's password, so it cannot be changed here");
  if (summary(item).revisionDate !== revisionDate) throw new Error("This login changed after the prompt was shown, so nothing was saved");
  return prepareSave({ ...item, login: { ...o(item.login), password, ...(username === undefined ? {} : { username }) } });
}

/** The current code, and the next one so a code about to expire is not a race. */
export function totp(id: string): { code: string; next: string; period: number; remaining: number } {
  const secret = s(ci(o(ci(get(id), "login")), "totp"));
  if (!secret) throw new Error("item has no TOTP");
  const now = Date.now();
  const cur = JSON.parse(core.totp(secret, now)) as { code: string; period: number; remaining: number };
  // remaining is in whole seconds to the boundary, so this lands inside the next period.
  return { ...cur, next: (JSON.parse(core.totp(secret, now + cur.remaining * 1000)) as { code: string }).code };
}

const gen = (options: Json) => core.generatePassword(JSON.stringify(options));
/** `n` random characters from a-z0-9 (or 0-9), from the core CSPRNG generator (minimum length 5). */
const randomChars = (n: number, digitsOnly = false) =>
  gen({ length: Math.max(n, 5), lowercase: !digitsOnly, uppercase: false, numbers: true, special: false, minNumber: 0 }).slice(0, n);

/** Uniform integer in `0..n` (rejection sampling, no modulo bias). */
function randBelow(n: number): number {
  const zone = 2 ** 32 - (2 ** 32 % n);
  const b = new Uint32Array(1);
  do crypto.getRandomValues(b);
  while (b[0]! >= zone);
  return b[0]! % n;
}

/** A passphrase from the user's own list (core only knows the EFF list). */
function customPassphrase(o: Json, words: string[]): string {
  const n = Math.min(Math.max(Number(o.numWords) || 5, 3), 20);
  const picked = Array.from({ length: n }, () => words[randBelow(words.length)]!);
  const cased = o.capitalize === true ? picked.map((w) => w.charAt(0).toUpperCase() + w.slice(1)) : picked;
  if (o.includeNumber === true) cased[randBelow(n)] += String(randBelow(10));
  return cased.join(s(o.wordSeparator));
}

/** Passwords and passphrases come from core; PINs and usernames (word / plus / catch-all / subdomain) are built on it. */
export function generate(o: Json): string {
  if (o.type === "pin") return randomChars(Math.min(Math.max(Number(o.length) || 4, 3), 12), true);
  if (o.type === "passphrase" && Array.isArray(o.wordlist) && o.wordlist.length >= 100) return customPassphrase(o, o.wordlist.filter((w): w is string => typeof w === "string" && !!w));
  if (o.type !== "username") return gen(o);
  if (o.usernameType === "subdomain") {
    const email = s(o.email).trim();
    const at = emailAt(email);
    if (at === undefined) throw new Error("Enter an email address");
    return `${email.slice(0, at)}@${randomChars(8)}.${email.slice(at + 1)}`;
  }
  if (o.usernameType === "plus") {
    const email = s(o.email).trim();
    const at = emailAt(email);
    if (at === undefined) throw new Error("Enter an email address");
    return `${email.slice(0, at)}+${randomChars(8)}${email.slice(at)}`;
  }
  if (o.usernameType === "catchall") {
    const domain = s(o.domain).trim().replace(/^@/, "");
    if (!domain) throw new Error("Enter a domain");
    return `${randomChars(8)}@${domain}`;
  }
  // Space never occurs in the EFF word list, so the first word comes out whole.
  const word = gen({ type: "passphrase", numWords: 3, wordSeparator: " ", capitalize: o.capitalize === true }).split(" ")[0]!;
  return o.includeNumber === true ? word + randomChars(4, true) : word;
}

let psl: Psl | undefined;

// Loaded on first use only: ~170 KB of rules that the worker otherwise never needs.
async function getPsl(): Promise<Psl> {
  psl ??= new Psl((await (await fetch(new URL("psl.json", import.meta.url))).json()) as string[]);
  return psl;
}

function getUriIndex(p: Psl, defaultMatch: number): { byBase: Map<string, Set<Json>>; always: Set<Json> } {
  if (uriIndex && uriIndex.defaultMatch === defaultMatch) return uriIndex;
  const byBase = new Map<string, Set<Json>>();
  const always = new Set<Json>();
  for (const c of ciphers!.values()) {
    if (Number(ci(c, "type")) !== 1) continue;
    const uris = ci(o(ci(c, "login")), "uris");
    if (!Array.isArray(uris)) continue;
    for (const u of uris) {
      const raw = s(ci(u, "uri"));
      if (!raw) continue;
      const m = (ci(u, "match") as number | null | undefined) ?? defaultMatch;
      if (m === MATCH.Never) continue;
      if (m === MATCH.RegularExpression) {
        always.add(c);
        continue;
      }
      const parsed = parseUri(raw);
      if (parsed?.hostname) {
        const base = p.baseDomain(parsed.hostname);
        let bucket = byBase.get(base);
        if (!bucket) byBase.set(base, (bucket = new Set()));
        bucket.add(c);
      } else {
        always.add(c);
      }
    }
  }
  uriIndex = { defaultMatch, byBase, always };
  return uriIndex;
}

/** Personal and org logins whose URIs match `url`; `defaultMatch` applies to URIs without one. */
export async function matchUri(url: string, defaultMatch: number): Promise<VaultItem[]> {
  if (!ciphers) throw new Error("vault not loaded");
  const p = await getPsl();
  const page = new URL(url);
  const pageBase = p.baseDomain(page.hostname);
  const idx = getUriIndex(p, defaultMatch);
  const candidates = new Set<Json>(idx.byBase.get(pageBase));
  for (const c of idx.always) candidates.add(c);
  const out: VaultItem[] = [];
  for (const c of candidates) {
    const hit = loginMatch(c, page, p, defaultMatch, core.regexTest, pageBase);
    if (hit) out.push(hit);
  }
  return out.sort(byName);
}

/** The login's summary when one of its URIs matches `page`. */
export function loginMatch(
  c: Json,
  page: URL,
  psl: Psl,
  defaultMatch: number,
  regexTest?: (pattern: string, text: string) => boolean,
  pageBase?: string,
): VaultItem | undefined {
  if (Number(ci(c, "type")) !== 1) return undefined;
  const uris = ci(o(ci(c, "login")), "uris");
  const hits = Array.isArray(uris)
    ? uris.filter((u) => uriMatches(s(ci(u, "uri")), ci(u, "match") as number | null, page, psl, defaultMatch, regexTest, pageBase))
    : [];
  if (!hits.length) return undefined;
  // A URI's match type is not encrypted: a server can turn "https://bank.test" into an unanchored regular
  // expression that matches any page. A login only such a URI matches is offered, but never filled unasked.
  // A null match is the server's to set too: it falls back to the default, which may be a regular expression.
  const regexOnly = hits.every((u) => ((ci(u, "match") as number | null | undefined) ?? defaultMatch) === MATCH.RegularExpression);
  return { ...summary(c), ...(regexOnly ? { regexOnly: true as const } : {}) };
}

/** User-key strings (a failed one comes back empty). */
export function decryptText(values: string[]): string[] {
  const r = JSON.parse(core.decryptFolders(JSON.stringify(values.map((name, i) => ({ id: String(i), name }))))) as { folders: Json[] };
  const plain = new Map(r.folders.map((f) => [s(ci(f, "id")), s(ci(f, "name"))]));
  return values.map((_, i) => plain.get(String(i)) ?? "");
}

/** `totp` is the current code, for copying after the fill. */
export function fillData(id: string): { username: string; password: string; totp?: string } {
  const login = o(ci(live(id), "login"));
  const secret = s(ci(login, "totp"));
  return { username: s(ci(login, "username")), password: s(ci(login, "password")), ...(secret ? { totp: JSON.parse(core.totp(secret, Date.now())).code as string } : {}) };
}

/** An unsaved item editor: while the user picks a field on the page (background/picker.ts), or after the popup closed on it. */
let stashedDraft: string | undefined;

export function stashDraft(draft: string): void {
  stashedDraft = draft;
}

export function takeDraft(): string | null {
  const draft = stashedDraft ?? null;
  stashedDraft = undefined;
  return draft;
}

const LINKED_OBJECT: Record<number, string> = { 1: "login", 3: "card", 4: "identity" };

/** The item's custom fields as a fill uses them, in order: an empty name matches nothing and keeps its place. */
export function customFieldValues(id: string): { name: string; value: string }[] {
  const c = live(id);
  const type = Number(ci(c, "type"));
  const fields = ci(c, "fields");
  return (Array.isArray(fields) ? (fields as Json[]) : []).map((f) => {
    const kind = Number(ci(f, "type"));
    const value = kind === 3 ? linkedValue(type, ci(f, "linkedId"), o(ci(c, LINKED_OBJECT[type] ?? ""))) : s(ci(f, "value")) || (kind === 2 ? "false" : "");
    return { name: s(ci(f, "name")), value };
  });
}

// ---------- Import / export (Bitwarden's unencrypted JSON format) ----------

const EXPORT_KEYS = ["id", "folderId", "type", "reprompt", "name", "notes", "favorite", "login", "secureNote", "card", "identity", "sshKey", "bankAccount", "driversLicense", "passport", "fields", "passwordHistory", "revisionDate", "creationDate", "archivedDate"];

/**
 * Personal items (not the trash, not organization items) and folders, like the official individual export: Bitwarden
 * JSON, CSV (logins and notes only, like upstream), or JSON protected by a file password.
 */
export function exportVault(format: "json" | "csv" | "encrypted", password?: string, kdf?: KdfParams): string {
  const data = exportData();
  if (format === "csv") {
    const folderNames = new Map(data.folders.map((f) => [f.id, f.name]));
    return itemsToCsv(data.items, (id) => folderNames.get(id) ?? "").csv;
  }
  const plain = JSON.stringify(data, null, 2);
  if (format === "json") return plain;
  if (!password || !kdf) throw new Error("A file password is needed");
  return core.passwordProtectExport(plain, password, kdf.type, kdf.iterations, kdf.memory, kdf.parallelism);
}

function exportData(): { encrypted: false; folders: Folder[]; items: Json[] } {
  if (!ciphers) throw new Error("vault not loaded");
  const broken = [...ciphers.values()].filter((c) => c.failed && c.personal).length;
  if (broken) throw new Error(`${broken} item(s) could not be decrypted, so the export would be incomplete. Nothing was exported.`);
  // Items would keep a folderId the export has no folder for: the backup would lose names and grouping.
  if (brokenFolders) throw new Error(`${brokenFolders} folder(s) could not be decrypted, so the export would be incomplete. Nothing was exported.`);
  const items = [...ciphers.values(), ...archive.values()]
    .filter((c) => !c.failed && !ci(c, "organizationId"))
    .map((c) => ({ ...Object.fromEntries(EXPORT_KEYS.map((k) => [k, ci(c, k) ?? null])), organizationId: null, collectionIds: null, deletedDate: null }));
  return { encrypted: false, folders, items };
}

interface ImportRequest {
  ciphers: Json[];
  folders: { name: string }[];
  folderRelationships: { key: number; value: number }[];
  skipped: number;
  /** Items whose encrypted note is over Vaultwarden's default limit (10 000; 100 000 when the server raises it), by
   * index: named only if the server refuses them. */
  longNotes: { index: number; name: string }[];
}

/**
 * Parses a Bitwarden JSON export (unencrypted, or password protected with `password`) or a Bitwarden CSV, and
 * encrypts it for POST /api/ciphers/import.
 */
export function prepareImport(text: string, password?: string): ImportRequest {
  let data: Json | undefined;
  if (!text.trimStart().startsWith("{")) data = csvToExport(text);
  else
    try {
      data = o(JSON.parse(text));
      if (data?.passwordProtected === true) {
        if (!password) throw new Error("This export is protected by a file password");
        data = o(JSON.parse(core.passwordOpenExport(text, password)));
      }
    } catch (e) {
      if (e instanceof SyntaxError) data = undefined;
      else throw e;
    }
  if (!data || data.encrypted === true || !Array.isArray(data.items))
    throw new Error(data?.encrypted === true ? "Account-encrypted exports cannot be imported here; export with a file password instead" : "This is not a Bitwarden JSON or CSV export");
  const srcFolders = (Array.isArray(data.folders) ? data.folders : []).map(o).filter((f): f is Json => typeof f?.name === "string");
  const folderIndex = new Map(srcFolders.map((f, i) => [s(f.id), i]));
  const out: ImportRequest = { ciphers: [], folders: srcFolders.map((f) => ({ name: encryptName(s(f.name)) })), folderRelationships: [], skipped: 0, longNotes: [] };
  for (const raw of data.items) {
    const item = o(raw);
    const type = Number(item?.type);
    // bitwarden-vault CipherType: login 1 ... SSH key 5, bank account 6, driver's license 7, passport 8.
    if (!item || !(Number.isInteger(type) && type >= 1 && type <= 8) || typeof item.name !== "string") {
      out.skipped++;
      continue;
    }
    // Server-assigned fields are dropped; the item lands in the personal vault.
    const { id: _id, folderId, organizationId: _org, collectionIds: _coll, revisionDate: _rev, creationDate: _cr, deletedDate: _del, attachments: _att, key: _key, ...rest } = item;
    const fi = folderIndex.get(s(folderId));
    if (fi !== undefined) out.folderRelationships.push({ key: out.ciphers.length, value: fi });
    const enc = JSON.parse(core.encryptCipher(JSON.stringify({ ...rest, type }), true)) as Json;
    if (s(enc.notes).length > 10_000) out.longNotes.push({ index: out.ciphers.length, name: s(item.name) });
    out.ciphers.push(enc);
  }
  return out;
}

// ---------- Attachments ----------

/** The file and its name: the service worker never needs the item for it. */
export function decryptAttachment(cipherId: string, attachmentId: string, data: string): { fileName: string; data: string } {
  const c = get(cipherId);
  const att = (ci(c, "attachments") as Json[] | undefined)?.find((a) => ci(a, "id") === attachmentId);
  if (!att) throw new Error("Attachment not found");
  return { fileName: s(ci(att, "fileName")) || "attachment", data: core.decryptAttachment(JSON.stringify(c), attachmentId, Uint8Array.fromBase64(data)).toBase64() };
}

/** Editable items only, like editing. Result: { key, fileName, data } for the upload. */
export function encryptAttachment(cipherId: string, fileName: string, data: string): Json {
  const c = get(cipherId);
  if (summary(c).readOnly) throw new Error("item is read-only");
  return JSON.parse(core.encryptAttachment(JSON.stringify(c), fileName, Uint8Array.fromBase64(data))) as Json;
}

// ---------- Send ----------

type SendEntry = Omit<SendItem, "link"> & { accessId: string; urlKey: string };

/** List entries without the text/file content. The service worker turns accessId + urlKey into the link. */
export function listSends(): SendEntry[] {
  return [...sends.values()]
    .map((x) => ({
      id: s(ci(x, "id")),
      type: Number(ci(x, "type")),
      name: s(ci(x, "name")),
      accessId: s(ci(x, "accessId")),
      urlKey: s(ci(x, "urlKey")),
      deletionDate: s(ci(x, "deletionDate")),
      hasPassword: !!ci(x, "password"),
      disabled: ci(x, "disabled") === true,
      accessCount: Number(ci(x, "accessCount") ?? 0),
      maxAccessCount: typeof ci(x, "maxAccessCount") === "number" ? (ci(x, "maxAccessCount") as number) : undefined,
      ...(x.failed ? { failed: true } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The edit `send` on top of the stored send `cur`. `cur.password` is the server's own hash and the server hashes
 * whatever `password` it receives, so sending it back would double-hash it and lock everyone out. Leaving
 * `password` out keeps the stored one (vaultwarden `update_send_from_data`); only a newly typed password is sent,
 * hashed by the core. Keys compare case-insensitively: the stored send keeps the server's casing (`Password`,
 * `Text`), and the core takes either spelling, so a stored one next to the edit's could win.
 */
export function sendEdit(cur: Json, send: Json): Json {
  const edited = new Set(Object.keys(send).map((k) => k.toLowerCase()));
  const kept = Object.entries(cur).filter(([k]) => k.toLowerCase() !== "password" && !edited.has(k.toLowerCase()));
  // A text edit carries only what changed (the text, or Hide text): the other one stays the stored send's.
  const text = ci(send, "text");
  const stored = ci(cur, "text");
  const merged =
    text && typeof text === "object" && stored && typeof stored === "object"
      ? { text: { text: ci(stored, "text"), hidden: ci(stored, "hidden"), ...(text as Json) } }
      : {};
  return { ...Object.fromEntries(kept), ...send, ...merged };
}

/**
 * Vaultwarden after 1.37.5 requires `authType` (0 email codes, 1 password, 2 none) and applies it on every save:
 * a newly typed password is 1; an edit keeps the server's authType (a stored password's hash stays when no `password`
 * is sent); a send without one is 1 with a stored password, else open (2). Older servers ignore the field.
 */
export function withAuthType(send: Json, cur?: Json, open = false): Json {
  const stored = open ? 2 : cur && ci(cur, "authType");
  // An edit keeps the server's own value as it is, even one it can't satisfy (0 without emails refuses everyone).
  const authType = s(ci(send, "password")) ? 1 : stored === 0 || stored === 1 || stored === 2 ? stored : cur && s(ci(cur, "password")) ? 1 : 2;
  return { ...Object.fromEntries(Object.entries(send).filter(([k]) => k.toLowerCase() !== "authtype")), authType };
}

/** A send with an `id` is an edit: the changes go on top of the stored send, with its key (the link stays). */
/** `open`: the edit removes the access password (authType 2; a newly typed one still wins). */
export function prepareSend(send: Json, current?: Json, open = false): Json {
  const id = s(ci(send, "id"));
  if (current && (!id || s(ci(current, "id")) !== id)) throw new Error("send not found");
  if (current) upsertSend(current);
  const cur = id ? sends.get(id) : undefined;
  if (id && (!cur || cur.failed)) throw new Error("send not found");
  const plain = withAuthType(cur ? sendEdit(cur, send) : send, cur, open);
  return JSON.parse(core.encryptSend(JSON.stringify(plain))) as Json;
}

export const encryptSendFile = (key: string, data: string): string => core.encryptSendFile(key, Uint8Array.fromBase64(data)).toBase64();

/** The full decrypted send, for editing (never leaves the popup). */
export function getSend(id: string): Json {
  const send = sends.get(id);
  if (!send || send.failed) throw new Error("send not found");
  return send;
}

/** One that no longer decrypts replaces the cached copy too (as failed): an edit must never fall back to a stale one. */
export function upsertSend(enc: Json): void {
  const id = s(ci(enc, "id"));
  const r = JSON.parse(core.decryptSendList(JSON.stringify([enc]))) as { sends: Json[] };
  sends.set(id, r.sends[0] ?? { id, failed: true });
}

export const removeSend = (id: string): void => void sends.delete(id);

// ---------- Passkeys ----------

/** Page-supplied allowCredentials can be arbitrarily long: only this many are considered. */
const MAX_ALLOW_IDS = 64;

const checkRp = async (rpId: string, origin: string, relatedOrigin = false) => {
  const p = await getPsl();
  if (relatedOrigin) fido2.checkRorRpId(rpId, origin, (d) => p.isPublicSuffix(d));
  else fido2.checkRpId(rpId, origin, (d) => p.isPublicSuffix(d));
};

/** A stored credential's id as base64url, or undefined when it is malformed (it then matches nothing). */
function credentialId(cred: unknown): string | undefined {
  try {
    return b64u(fido2.credentialIdBytes(s(ci(cred, "credentialId"))));
  } catch {
    return undefined;
  }
}

/** O(1) passkey lookup index by lower-case RP ID (credential ids decoded once per vault load/mutation). */
function getPasskeyIndex(): Map<string, IndexedPasskey[]> {
  if (passkeyIndex) return passkeyIndex;
  const idx = new Map<string, IndexedPasskey[]>();
  for (const c of ciphers!.values()) {
    const creds = ci(o(ci(c, "login")), "fido2Credentials");
    if (Number(ci(c, "type")) !== 1 || !Array.isArray(creds)) continue;
    const itemId = s(ci(c, "id"));
    const name = s(ci(c, "name"));
    for (const cred of creds) {
      const rp = s(ci(cred, "rpId")).toLowerCase();
      if (!rp) continue;
      const id = credentialId(cred);
      if (id === undefined) continue;
      const bucket = idx.get(rp) ?? [];
      if (!bucket.length) idx.set(rp, bucket);
      bucket.push({ itemId, name, userName: s(ci(cred, "userName")), credentialId: id, discoverable: s(ci(cred, "discoverable")) !== "false" });
    }
  }
  passkeyIndex = idx;
  return idx;
}

/** Stored passkeys for `rpId`; with `ids` (base64url) only those, otherwise only discoverable ones. */
export async function passkeyCandidates(rpId: string, origin: string, ids: string[], relatedOrigin = false): Promise<PasskeyCandidate[]> {
  if (!ciphers) throw new Error("vault not loaded");
  await checkRp(rpId, origin, relatedOrigin);
  // `ids` comes from the page's allowCredentials: bound the work it can ask for.
  const bucket = getPasskeyIndex().get(rpId.toLowerCase());
  if (!bucket?.length) return [];
  const allow = ids.length ? new Set(ids.slice(0, MAX_ALLOW_IDS)) : undefined;
  const out: PasskeyCandidate[] = [];
  for (const entry of bucket) {
    if (allow ? !allow.has(entry.credentialId) : !entry.discoverable) continue;
    out.push({ itemId: entry.itemId, name: entry.name, userName: entry.userName, credentialId: entry.credentialId });
  }
  return out;
}

export async function passkeyAssert(itemId: string, wanted: string, rpId: string, origin: string, challenge: string, uv: boolean, topOrigin?: string, relatedOrigin = false) {
  await checkRp(rpId, origin, relatedOrigin);
  const creds = ci(o(ci(live(itemId), "login")), "fido2Credentials");
  const wantRp = rpId.toLowerCase();
  // A malformed sibling credential must not break the one the user picked.
  const cred = (Array.isArray(creds) ? creds : []).find((x) => s(ci(x, "rpId")).toLowerCase() === wantRp && credentialId(x) === wanted);
  if (!cred) throw new Error("passkey not found");
  const counter = Number(s(ci(cred, "counter"))) || 0;
  // Passkeys made by Warren or Bitwarden keep a counter of 0 for good. One imported with a counter must count up, or
  // sites that check it take the passkey for a clone: the raised counter is saved before the site gets the signature.
  // A read-only item cannot be saved, so it keeps its counter.
  if (counter === 0 || summary(get(itemId)).readOnly) return fido2.assert(cred as Json, origin, challenge, uv, topOrigin);
  const next = { ...(cred as Json), [ciKey(cred as Json, "counter")]: String(counter + 1) };
  const item = structuredClone(live(itemId));
  o(ci(item, "login"))!.fido2Credentials = (creds as unknown[]).map((x) => (x === cred ? next : x));
  return { ...(await fido2.assert(next, origin, challenge, uv, topOrigin)), cipher: prepareSave(item) };
}

/**
 * signalCurrentUserDetails: the passkeys of `rpId` for `userHandle` take the site's new account name. Only the name
 * fields change, in editable items; returns those items, encrypted, for the service worker to save.
 */
export async function passkeyDetails(rpId: string, origin: string, userHandle: string, name: string, displayName: string, relatedOrigin = false): Promise<Json[]> {
  if (!ciphers) throw new Error("vault not loaded");
  await checkRp(rpId, origin, relatedOrigin);
  const wantRp = rpId.toLowerCase();
  const out: Json[] = [];
  for (const c of ciphers.values()) {
    const creds = ci(o(ci(c, "login")), "fido2Credentials");
    if (Number(ci(c, "type")) !== 1 || !Array.isArray(creds) || summary(c).readOnly) continue;
    let changed = false;
    const next = creds.map((x) => {
      if (s(ci(x, "rpId")).toLowerCase() !== wantRp || s(ci(x, "userHandle")).replace(/=+$/, "") !== userHandle.replace(/=+$/, "")) return x;
      if (s(ci(x, "userName")) === name && s(ci(x, "userDisplayName")) === displayName) return x;
      changed = true;
      return { ...(x as Json), [ciKey(x as Json, "userName")]: name, [ciKey(x as Json, "userDisplayName")]: displayName };
    });
    if (!changed) continue;
    const item = structuredClone(c);
    o(ci(item, "login"))!.fido2Credentials = next;
    out.push(prepareSave(item));
  }
  return out;
}

/**
 * A new passkey, saved into the login `itemId` (replacing its passkey) or a new login, and encrypted here: the
 * private key goes to the server only inside the item's ciphertext, never to the service worker. Replacing one also
 * gives `undo`, the item as it is now: if the site never gets the new passkey, the old one goes back.
 */
export async function passkeyCreate(input: fido2.CreateInput, itemId?: string): Promise<{ cipher: Json; response: Json; undo?: Json }> {
  await checkRp(input.rpId, input.origin, input.relatedOrigin);
  const base: Json = itemId ? getCipher(itemId) : { type: 1, name: input.rpName || input.rpId, login: { username: input.user.name, uris: [{ uri: input.origin, match: null }] } };
  const { fido2Credential, response } = await fido2.createCredential(input);
  const cipher = prepareSave({ ...base, login: { ...o(base.login), fido2Credentials: [fido2Credential] } });
  return { cipher, response, ...(itemId && summary(get(itemId)).hasPasskey ? { undo: prepareSave(base) } : {}) };
}

// ---------- card / identity fill ----------

/** Values keyed by HTML autocomplete token, for fillForm in the page. */
export function formValues(id: string): Record<string, string> {
  const c = live(id);
  const type = Number(ci(c, "type"));
  const f = (k: string, obj: Json | undefined) => s(ci(obj, k));
  if (type === 3) {
    const card = o(ci(c, "card"));
    const mm = f("expMonth", card).padStart(2, "0");
    const yyyy = f("expYear", card);
    return {
      "cc-name": f("cardholderName", card),
      "cc-number": f("number", card),
      "cc-csc": f("code", card),
      "cc-type": f("brand", card),
      "cc-exp-month": f("expMonth", card) ? mm : "",
      "cc-exp-year": yyyy,
      "cc-exp": f("expMonth", card) && yyyy ? `${mm}/${yyyy.slice(-2)}` : "",
    };
  }
  if (type === 4) {
    const i = o(ci(c, "identity"));
    const lines = ["address1", "address2", "address3"].map((k) => f(k, i)).filter(Boolean);
    return {
      name: [f("firstName", i), f("middleName", i), f("lastName", i)].filter(Boolean).join(" "),
      "given-name": f("firstName", i),
      "additional-name": f("middleName", i),
      "family-name": f("lastName", i),
      email: f("email", i),
      tel: f("phone", i),
      organization: f("company", i),
      username: f("username", i),
      "street-address": lines.join("\n"),
      "address-line1": f("address1", i),
      "address-line2": f("address2", i),
      "address-line3": f("address3", i),
      "address-level2": f("city", i),
      "address-level1": f("state", i),
      "postal-code": f("postalCode", i),
      country: f("country", i),
      "country-name": f("country", i),
    };
  }
  throw new Error("not a card or identity");
}

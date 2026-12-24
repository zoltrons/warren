// Decrypted vault held in the offscreen crypto worker's memory. Keys are normalized once on ingress (store-state.ts).
import * as core from "../../dist/wasm/core_wasm.js";
import type { Collection, Folder, SecurityReport, VaultItem, VaultList } from "../shared/messages.ts";
import { shownBrand } from "../shared/card.ts";
import { linkedValue } from "../shared/linked-fields.ts";
import { commonWordsVersion } from "../shared/strength.ts";
import { parseRange, sha1Hex } from "../shared/pwned-range.ts";
import { isInsecureUri } from "../shared/uri-tools.ts";
import { loadTotpSites, offersTotp } from "../shared/totp-sites.ts";
import { asObject as o, asString as s, ci } from "../shared/validate.ts";
import { buildEquivMap, MATCH, type Psl, parseUri, uriMatches } from "../autofill/match.ts";
import { restorePasskeyKeys, withoutPasskeyKeys } from "./passkey-keys.ts";
import { hidesPasswords, restoreHiddenPasswords, withoutHiddenPasswords } from "./hidden-passwords.ts";
import {
  byName, getAnyCipher, getLiveCipher, getPsl, invalidateCaches, type Json,
  jsonList, normalizeObj, parseJsonObj, putCipher, store,
} from "./store-state.ts";

export {
  decryptAttachment, encryptAttachment, encryptSendFile, exportVault, generate,
  getSend, listSends, prepareImport, prepareSend, removeSend, sendEdit, upsertSend, withAuthType,
} from "./io.ts";
export { passkeyAssert, passkeyCandidates, passkeyCreate, passkeyDetails, passkeyStale } from "./passkeys.ts";
export { breachedSites, checkLookalike, formExists, passwordOwners } from "./vault-check.ts";
import { documentFormValues, isWeak } from "./vault-check.ts";

export const loaded = (): boolean => store.ciphers !== undefined;

const namedList = (raw: Json[]): Folder[] =>
  raw.map((f) => ({ id: s(f.id), name: s(f.name) })).toSorted(byName);

function loadCollections(encCollections: unknown[]): Collection[] {
  const decrypted = jsonList(parseJsonObj(core.decryptFolders(JSON.stringify(encCollections))).folders).map(normalizeObj);
  const byId = new Map(decrypted.map((c) => [s(c.id), c]));
  return namedList(decrypted)
    .map((c): Collection => {
      const raw = byId.get(c.id);
      return {
        ...c,
        name: s(raw?.defaultUserCollectionEmail) || c.name,
        organizationId: s(raw?.organizationId),
        readOnly: raw?.readOnly === true,
        ...(raw?.type === 1 ? { myItems: true as const } : {}),
      };
    })
    .toSorted((a, b) => Number(Boolean(b.myItems)) - Number(Boolean(a.myItems)) || byName(a, b));
}

export function loadVault(input: {
  ciphers: unknown[];
  folders: unknown[];
  sends: unknown[];
  orgKeys: Record<string, string>;
  collections: unknown[];
  orgs: Folder[];
  sendControls?: typeof store.sendControls;
  equivalentDomains?: string[][];
}): void {
  const { ciphers: encCiphers, folders: encFolders, sends: encSends, orgKeys, collections: encCollections, orgs } = input;
  if (Object.keys(orgKeys).length) {
    try { core.setOrgKeys(JSON.stringify(orgKeys)); } catch { /* org items surface as failed below */ }
  }
  const r = parseJsonObj(core.decryptCipherList(JSON.stringify(encCiphers)));
  store.ciphers = new Map();
  store.trash = new Map();
  store.archive = new Map();
  invalidateCaches();
  for (const c of jsonList(r.ciphers)) putCipher(c, false);
  const enc = new Map(jsonList(encCiphers).map((c) => [s(ci(c, "id")), c]));
  for (const f of jsonList(r.failed)) {
    const id = s(f.id);
    const raw = enc.get(id);
    const organizationId = ci(raw, "organizationId");
    store.ciphers.set(id, { id, type: 0, name: "", failed: true, organizationId, personal: !organizationId && !ci(raw, "deletedDate") });
  }
  const fr = parseJsonObj(core.decryptFolders(JSON.stringify(encFolders)));
  store.brokenFolders = jsonList(fr.failed).length;
  store.folders = namedList(jsonList(fr.folders).map(normalizeObj));
  const sr = parseJsonObj(core.decryptSendList(JSON.stringify(encSends)));
  const sendEntries = [...jsonList(sr.sends).map(normalizeObj), ...jsonList(sr.failed).map((f) => ({ id: s(f.id), failed: true }))];
  store.sends = new Map(sendEntries.map((x) => [s(x.id), x]));
  store.collections = loadCollections(encCollections);
  store.organizations = orgs;
  store.sendControls = input.sendControls;
  store.equivalentDomains = input.equivalentDomains ?? [];
  invalidateCaches();
}

export function upsertCipher(enc: Json): void {
  if (!store.ciphers) throw new Error("vault not loaded");
  putCipher(parseJsonObj(core.decryptCipher(JSON.stringify(enc))));
}

const joinPair = (box: Json | undefined, a: string, b: string): string => [s(box?.[a]), s(box?.[b])].join(" ").trim();

function cipherSubtitle(c: Json, type: number): string {
  switch (type) {
    case 1: return s(o(c.login)?.username);
    case 3: return s(o(c.card)?.cardholderName);
    case 4: return joinPair(o(c.identity), "firstName", "lastName");
    case 5: return s(o(c.sshKey)?.keyFingerprint);
    case 6: return s(o(c.bankAccount)?.bankName);
    case 7: return joinPair(o(c.driversLicense), "firstName", "lastName");
    case 8: return joinPair(o(c.passport), "givenName", "surname");
    default: return "";
  }
}

const parseTime = (v: unknown): number | undefined => {
  const n = Date.parse(s(v));
  return Number.isFinite(n) ? n : undefined;
};

function loginSummaryExtras(type: number, login: Json | undefined): Partial<VaultItem> {
  const autoLoad = login?.autofillOnPageLoad;
  return {
    ...(type === 1 && !s(login?.password) ? { noPassword: true } : {}),
    ...(jsonList(login?.fido2Credentials).length ? { hasPasskey: true } : {}),
    ...(login?.passwordRevisionDate ? { passwordDate: parseTime(login.passwordRevisionDate) } : {}),
    ...(typeof autoLoad === "boolean" ? { autofillOnPageLoad: autoLoad } : {}),
  };
}

/** A card past the end of its expiry month (a card works through that month). */
function cardExpired(card: Json | undefined): boolean {
  const m = Number(s(card?.expMonth));
  const y = Number(s(card?.expYear));
  if (!(m >= 1 && m <= 12) || !(y > 0)) return false;
  return new Date(y < 100 ? 2000 + y : y, m, 1).getTime() <= Date.now();
}

function summaryExtras(c: Json, type: number, login: Json | undefined): Partial<VaultItem> {
  const card = o(c.card);
  return {
    ...loginSummaryExtras(type, login),
    ...(Number(c.reprompt) === 1 ? { reprompt: true } : {}),
    ...(hidesPasswords(c) ? { hidesPassword: true } : {}),
    ...(type === 3 ? { brand: shownBrand(s(card?.brand), s(card?.number)) } : {}),
    ...(type === 3 && cardExpired(card) ? { expired: true } : {}),
    ...(c.failed ? { failed: true } : {}),
  };
}

export function summary(c: Json): VaultItem {
  const type = Number(c.type);
  const login = o(c.login);
  return {
    id: s(c.id), type, name: s(c.name), sub: cipherSubtitle(c, type),
    uris: jsonList(login?.uris).map((u) => s(u.uri)).filter(Boolean),
    folderId: s(c.folderId) || undefined,
    favorite: c.favorite === true,
    readOnly: c.edit === false || c.failed === true,
    canDelete: itemPermission(c, "delete"),
    canRestore: itemPermission(c, "restore"),
    hasTotp: Boolean(s(login?.totp)),
    revisionDate: parseTime(c.revisionDate),
    creationDate: parseTime(c.creationDate),
    ...summaryExtras(c, type, login),
  };
}

// Only the vault list carries ownership, for its filters; other summaries stay as they were.
const ownership = (c: Json) => ({ organizationId: s(c.organizationId), collectionIds: Array.isArray(c.collectionIds) ? c.collectionIds.map(s).filter(Boolean) : [] });
export const listSummary = (c: Json): VaultItem => (c.organizationId ? { ...summary(c), ...ownership(c) } : summary(c));
const sortedSummaries = (m: Map<string, Json>): VaultItem[] => [...m.values()].map(listSummary).toSorted(byName);
const loginPasswordOf = (c: Json): string => s(o(c.login)?.password);
const loginUriStrings = (c: Json): string[] => jsonList(o(c.login)?.uris).map((u) => s(u.uri));
const hiddenFieldsOf = (x: Json): Json[] => jsonList(x.fields).filter((f) => Number(f.type) === 1 && Boolean(s(f.name)));
const uriMatchNum = (u: Json): number | null => (typeof u.match === "number" ? u.match : null);

export function listVault(): VaultList | null {
  if (!store.ciphers) return null;
  // The month too: a card's expired flag turns on at a month's end, the list cached before it does not.
  const now = new Date();
  const version = `${commonWordsVersion()}:${now.getFullYear()}-${now.getMonth()}`;
  if (store.cachedList?.version === version) return store.cachedList.value;
  const uses = new Map<string, number>();
  for (const c of store.ciphers.values()) {
    const pw = Number(c.type) === 1 ? loginPasswordOf(c) : "";
    if (pw) uses.set(pw, (uses.get(pw) ?? 0) + 1);
  }
  const items = [...store.ciphers.values()]
    .map((c): VaultItem => {
      const item = listSummary(c);
      const pw = item.type === 1 ? loginPasswordOf(c) : "";
      const count = uses.get(pw) ?? 0;
      if (count > 1) item.reused = count;
      if (pw && isWeak(c, pw)) item.weak = true;
      return item;
    })
    .toSorted(byName);
  const value: VaultList = {
    items, folders: store.folders, trash: sortedSummaries(store.trash), archive: sortedSummaries(store.archive),
    organizations: store.organizations, collections: store.collections,
  };
  store.cachedList = { version, value };
  return value;
}

export async function securityReport(): Promise<SecurityReport> {
  if (!store.ciphers) throw new Error("vault not loaded");
  await loadTotpSites();
  const logins = [...store.ciphers.values()].filter((c) => !c.failed && Number(c.type) === 1);
  const uses = new Map<string, number>();
  for (const c of logins) if (loginPasswordOf(c)) uses.set(loginPasswordOf(c), (uses.get(loginPasswordOf(c)) ?? 0) + 1);
  store.reportHashes = new Map();
  const hashed = new Map(await Promise.all([...uses.keys()].map(async (p) => [p, await sha1Hex(p)] as const)));
  for (const c of logins) {
    const h = hashed.get(loginPasswordOf(c));
    if (h) store.reportHashes.set(s(c.id), { hash: h, rev: s(c.revisionDate) });
  }
  return {
    reused: logins.filter((c) => (uses.get(loginPasswordOf(c)) ?? 0) > 1).map((c) => s(c.id)),
    weak: logins.filter((c) => loginPasswordOf(c) && isWeak(c, loginPasswordOf(c))).map((c) => s(c.id)),
    noTotp: logins.filter((c) => !s(o(c.login)?.totp) && loginUriStrings(c).some((u) => offersTotp(URL.parse(u)?.hostname ?? ""))).map((c) => s(c.id)),
    insecure: logins.filter((c) => loginUriStrings(c).some(isInsecureUri)).map((c) => s(c.id)),
    prefixes: [...new Set([...store.reportHashes.values()].map((h) => h.hash.slice(0, 5)))],
  };
}

export function exposedFromRange(prefix: string, body: string): { id: string; count: number }[] {
  const range = parseRange(body);
  const out: { id: string; count: number }[] = [];
  for (const [id, { hash, rev }] of store.reportHashes) {
    const count = hash.startsWith(prefix) && s(store.ciphers?.get(id)?.revisionDate) === rev ? range.get(hash.slice(5)) : undefined;
    if (count) out.push({ id, count });
  }
  return out;
}

export const getCipher = (id: string): Json => withoutHiddenPasswords(withoutPasskeyKeys(getAnyCipher(id)));
function itemPermission(c: Json, action: string): boolean {
  const grant = ci(c.permissions, action);
  return !c.failed && (typeof grant === "boolean" ? grant : c.edit !== false);
}

export const cipherSummary = (id: string): VaultItem => summary(getAnyCipher(id));

export function emergencyView(grantId: string, keyEncrypted: string, encCiphers: unknown[]): VaultItem[] {
  const r = parseJsonObj(core.emergencyView(keyEncrypted, JSON.stringify(encCiphers)));
  const items = new Map(jsonList(r.ciphers).map(normalizeObj).filter((c) => !c.deletedDate).map((c) => [s(c.id), c]));
  store.emergency = { grantId, items };
  return [...items.values()].map((c) => ({ ...summary(c), readOnly: true, canDelete: false, canRestore: false })).toSorted(byName);
}

export function emergencyItem(grantId: string, id: string): Json {
  const c = store.emergency?.grantId === grantId ? store.emergency.items.get(id) : undefined;
  if (!c) throw new Error("Open the vault again");
  return withoutPasskeyKeys(c);
}

function appendPasswordHistory(item: Json, existing: Json): void {
  const now = new Date().toISOString();
  const old: string[] = [];
  const oldPw = s(o(existing.login)?.password);
  const login = o(item.login);
  if (Number(item.type) === 1 && login && oldPw && oldPw !== s(login.password)) {
    old.push(oldPw);
    login.passwordRevisionDate = now;
  }
  const kept = hiddenFieldsOf(item);
  for (const f of hiddenFieldsOf(existing)) {
    const [name, value] = [s(f.name), s(f.value)];
    if (value && !kept.some((g) => s(g.name) === name && s(g.value) === value)) old.push(`${name}: ${value}`);
  }
  if (!old.length) return;
  const history: unknown[] = Array.isArray(existing.passwordHistory) ? existing.passwordHistory : [];
  item.passwordHistory = [...old.map((password) => ({ password, lastUsedDate: now })), ...history].slice(0, 5);
}

function assertWritableOrg(item: Json, existing: Json | undefined): void {
  if (existing && summary(existing).readOnly) throw new Error("item is read-only");
  if (existing) item.organizationId = existing.organizationId ?? null;
  else if (item.organizationId && !store.collections.some((c) => c.organizationId === item.organizationId && !c.readOnly))
    throw new Error("You cannot add items to this organization");
}

export function prepareSave(input: Json): Json {
  const id = s(input.id);
  const existing = id ? getAnyCipher(id) : undefined;
  const item = normalizeObj(restoreHiddenPasswords(restorePasskeyKeys(input, existing), existing));
  assertWritableOrg(item, existing);
  if (existing) appendPasswordHistory(item, existing);
  const enc = parseJsonObj(core.encryptCipher(JSON.stringify(item), !existing));
  if (existing) enc.lastKnownRevisionDate = item.revisionDate ?? existing.revisionDate;
  if (existing?.archivedDate) enc.archivedDate = existing.archivedDate;
  return enc;
}

export function prepareShare(id: string, orgId: string): Json {
  const c = getAnyCipher(id);
  if (c.organizationId) throw new Error("The item already belongs to an organization");
  if (!store.organizations.some((org) => org.id === orgId)) throw new Error("Unknown organization");
  const enc = parseJsonObj(core.moveCipherToOrg(JSON.stringify(c), orgId));
  enc.lastKnownRevisionDate = c.revisionDate;
  return enc;
}

export const encryptName = (name: string): string => s(parseJsonObj(core.encryptCipher(JSON.stringify({ type: 2, name }), false)).name);

export function preparePassword(id: string, password: string, revisionDate: number | undefined, username?: string): Json {
  const item = withoutPasskeyKeys(getAnyCipher(id));
  if (hidesPasswords(item)) throw new Error("Your organization hides this login's password, so it cannot be changed here");
  if (summary(item).revisionDate !== revisionDate) throw new Error("This login changed after the prompt was shown, so nothing was saved");
  return prepareSave({ ...item, login: { ...o(item.login), password, ...(username === undefined ? {} : { username }) } });
}

export function totp(id: string): { code: string; next: string; period: number; remaining: number } {
  const secret = s(o(getAnyCipher(id).login)?.totp);
  if (!secret) throw new Error("item has no TOTP");
  const now = Date.now();
  const cur = parseJsonObj(core.totp(secret, now));
  const remaining = Number(cur.remaining);
  const next = parseJsonObj(core.totp(secret, now + remaining * 1000));
  return { code: s(cur.code), next: s(next.code), period: Number(cur.period), remaining };
}

function indexCipherUris(c: Json, p: Psl, defaultMatch: number, byBase: Map<string, Set<Json>>, always: Set<Json>): void {
  if (Number(c.type) !== 1) return;
  for (const u of jsonList(o(c.login)?.uris)) {
    const raw = s(u.uri);
    if (!raw) continue;
    const m = typeof u.match === "number" ? u.match : defaultMatch;
    if (m === MATCH.Never) continue;
    const parsed = m === MATCH.RegularExpression ? undefined : parseUri(raw);
    if (!parsed?.hostname) {
      always.add(c);
      continue;
    }
    const base = p.baseDomain(parsed.hostname);
    let bucket = byBase.get(base);
    if (!bucket) byBase.set(base, (bucket = new Set()));
    bucket.add(c);
  }
}

function getUriIndex(p: Psl, defaultMatch: number): { byBase: Map<string, Set<Json>>; always: Set<Json>; equiv: Map<string, Set<string>> } {
  if (store.uriIndex?.defaultMatch === defaultMatch) return store.uriIndex;
  const byBase = new Map<string, Set<Json>>();
  const always = new Set<Json>();
  for (const c of store.ciphers?.values() ?? []) indexCipherUris(c, p, defaultMatch, byBase, always);
  store.uriIndex = { defaultMatch, byBase, always, equiv: buildEquivMap(store.equivalentDomains, p) };
  return store.uriIndex;
}

export async function matchUri(url: string, defaultMatch: number): Promise<VaultItem[]> {
  if (!store.ciphers) throw new Error("vault not loaded");
  const p = await getPsl();
  const page = new URL(url);
  const pageBase = p.baseDomain(page.hostname);
  const idx = getUriIndex(p, defaultMatch);
  const equiv = idx.equiv.get(pageBase);
  const candidates = new Set<Json>([...(idx.byBase.get(pageBase) ?? []), ...idx.always]);
  if (equiv) for (const eq of equiv) for (const c of idx.byBase.get(eq) ?? []) candidates.add(c);
  const out: VaultItem[] = [];
  // Shared items can bring any number of patterns: past half a second the rest match nothing on this page.
  const until = performance.now() + 500;
  const regexTest = (pattern: string, text: string) => performance.now() < until && core.regexTest(pattern, text);
  for (const c of candidates) {
    const hit = loginMatch(c, page, p, defaultMatch, { regexTest, pageBase, equiv });
    if (hit) out.push(hit);
  }
  return out.toSorted(byName);
}

export function loginMatch(
  c: Json,
  page: URL,
  psl: Psl,
  defaultMatch: number,
  opts?: { regexTest?: (pattern: string, text: string) => boolean; pageBase?: string; equiv?: ReadonlySet<string> },
): VaultItem | undefined {
  if (Number(c.type) !== 1) return undefined;
  const uris = jsonList(o(c.login)?.uris);
  const hits = uris.filter((u) => uriMatches(s(u.uri), uriMatchNum(u), page, psl, defaultMatch, opts?.regexTest, opts?.pageBase, opts?.equiv));
  if (!hits.length) return undefined;
  const regexOnly = hits.every((u) => (uriMatchNum(u) ?? defaultMatch) === MATCH.RegularExpression);
  // Direct means a non-regex URI matches without the equivalent domains: a regex hit must not clear equivOnly.
  const isRegex = (u: Json) => (uriMatchNum(u) ?? defaultMatch) === MATCH.RegularExpression;
  const direct = !opts?.equiv || hits.some((u) => !isRegex(u) && uriMatches(s(u.uri), uriMatchNum(u), page, psl, defaultMatch, opts.regexTest, opts.pageBase));
  return { ...summary(c), ...(regexOnly ? { regexOnly: true as const } : {}), ...(!direct ? { equivOnly: true as const } : {}) };
}

export function decryptText(values: string[]): string[] {
  const r = parseJsonObj(core.decryptFolders(JSON.stringify(values.map((name, i) => ({ id: String(i), name })))));
  const plain = new Map(jsonList(r.folders).map((f) => [s(f.id), s(f.name)]));
  return values.map((_, i) => plain.get(String(i)) ?? "");
}

export function fillData(id: string): { username: string; password: string; totp?: string } {
  const login = o(getLiveCipher(id).login);
  const secret = s(login?.totp);
  return { username: s(login?.username), password: s(login?.password), ...(secret ? { totp: s(parseJsonObj(core.totp(secret, Date.now())).code) } : {}) };
}

export function stashDraft(draft: string): void { store.stashedDraft = draft; }

export function takeDraft(): string | null {
  const draft = store.stashedDraft ?? null;
  store.stashedDraft = undefined;
  return draft;
}

const LINKED_OBJECT: Record<number, string> = { 1: "login", 3: "card", 4: "identity" };

export function customFieldValues(id: string): { name: string; value: string }[] {
  const c = getLiveCipher(id);
  const type = Number(c.type);
  const container = o(c[LINKED_OBJECT[type] ?? ""]);
  return jsonList(c.fields).map((f) => {
    const kind = Number(f.type);
    const value = kind === 3 ? linkedValue(type, f.linkedId, container) : s(f.value) || (kind === 2 ? "false" : "");
    return { name: s(f.name), value };
  });
}

function cardFormValues(card: Json): Record<string, string> {
  const month = s(card.expMonth);
  const mm = month.padStart(2, "0");
  const yyyy = s(card.expYear);
  return {
    "cc-name": s(card.cardholderName), "cc-number": s(card.number), "cc-csc": s(card.code), "cc-type": s(card.brand),
    "cc-exp-month": month ? mm : "", "cc-exp-year": yyyy, "cc-exp": month && yyyy ? `${mm}/${yyyy.slice(-2)}` : "",
  };
}

function identityFormValues(i: Json): Record<string, string> {
  const lines = [s(i.address1), s(i.address2), s(i.address3)].filter(Boolean);
  return {
    name: [s(i.firstName), s(i.middleName), s(i.lastName)].filter(Boolean).join(" "),
    "given-name": s(i.firstName), "additional-name": s(i.middleName), "family-name": s(i.lastName),
    email: s(i.email), tel: s(i.phone), organization: s(i.company), username: s(i.username),
    "street-address": lines.join("\n"), "address-line1": s(i.address1), "address-line2": s(i.address2),
    "address-line3": s(i.address3), "address-level2": s(i.city), "address-level1": s(i.state),
    "postal-code": s(i.postalCode), country: s(i.country), "country-name": s(i.country),
  };
}

export function formValues(id: string): Record<string, string> {
  const c = getLiveCipher(id);
  const type = Number(c.type);
  if (type === 3) return cardFormValues(o(c.card) ?? {});
  if (type === 4) return identityFormValues(o(c.identity) ?? {});
  const doc = documentFormValues(type, c);
  if (doc) return doc;
  throw new Error("not a card, identity or document");
}

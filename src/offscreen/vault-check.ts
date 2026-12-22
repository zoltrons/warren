// Read-only vault checks run in the offscreen worker: lookalike domain check and card/identity duplicate check.
import { parseUri, type Psl } from "../autofill/match.ts";
import { onDomain, type SiteBreach } from "../shared/breach-catalog.ts";
import { cardDedupKey, identityDedupKey } from "../shared/card.ts";
import type { BreachedSite } from "../shared/types.ts";
import { findLookalike, type LookalikeWarning } from "../shared/lookalike.ts";
import { commonWordsVersion, passwordLevel } from "../shared/strength.ts";
import { asObject as o, asString as s } from "../shared/validate.ts";
import { getPsl, type Json, jsonList, store } from "./store-state.ts";

/**
 * Weak on its own, or built on the item's own name or username. Remembered in this worker for its life (a lock ends it):
 * scoring a thousand passwords takes a few hundred ms, and the list is built again after every change to one item.
 */
export function isWeak(c: Json, pw: string): boolean {
  const version = commonWordsVersion();
  if (store.weak.version !== version) store.weak = { version, seen: new Map() };
  const own = [s(c.name), s(o(c.login)?.username)];
  const key = JSON.stringify([pw, ...own]);
  const known = store.weak.seen.get(key);
  if (known !== undefined) return known;
  const weak = passwordLevel(pw, own) === 0;
  store.weak.seen.set(key, weak);
  return weak;
}

const cipherFormKey = (kind: "card" | "identity", c: Json): string => {
  if (kind === "card") return cardDedupKey(s(o(c.card)?.number));
  const i = o(c.identity);
  return identityDedupKey({ firstName: s(i?.firstName), lastName: s(i?.lastName), address1: s(i?.address1), address2: s(i?.address2), postalCode: s(i?.postalCode) });
};

/** Checks whether a card (by digits) or identity (by normalized name + address1 + postalCode) already exists in one IPC. */
export function formExists(kind: "card" | "identity", key: string): boolean {
  if (!store.ciphers) return false;
  const wantType = kind === "card" ? 3 : 4;
  for (const c of store.ciphers.values()) {
    if (!c.failed && Number(c.type) === wantType && Number(c.reprompt) !== 1 && cipherFormKey(kind, c) === key) return true;
  }
  return false;
}

function collectSavedBases(p: Psl): Set<string> {
  const bases = new Set<string>();
  for (const c of store.ciphers?.values() ?? []) {
    if (Number(c.type) !== 1) continue;
    for (const u of jsonList(o(c.login)?.uris)) {
      const host = parseUri(s(u.uri))?.hostname;
      if (host) bases.add(p.baseDomain(host));
    }
  }
  return bases;
}

/** The site a login's websites are on, by registrable domain; empty when it has none. */
const loginBases = (c: Json, p: Psl): string[] => jsonList(o(c.login)?.uris).flatMap((u) => {
  const host = parseUri(s(u.uri))?.hostname;
  return host ? [p.baseDomain(host)] : [];
});

/**
 * Logins (not in the trash) holding exactly `password` whose websites are all on another site than `url`: a password
 * typed here that belongs elsewhere, the mark of a phishing page (or of reuse). At most 3, with the first such site.
 */
export async function passwordOwners(password: string, url: string): Promise<{ id: string; name: string; site: string }[]> {
  const page = URL.parse(url);
  if (!page || !password || !store.ciphers) return [];
  const p = await getPsl();
  const here = p.baseDomain(page.hostname);
  const out: { id: string; name: string; site: string }[] = [];
  for (const c of store.ciphers.values()) {
    if (Number(c.type) !== 1 || c.failed || s(o(c.login)?.password) !== password) continue;
    const bases = loginBases(c, p);
    const [site] = bases;
    if (site && !bases.includes(here)) out.push({ id: s(c.id), name: s(c.name), site });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * Checks if `url` is punycode or visually confusable with a saved login domain without disturbing `store.uriIndex`.
 * Deliberately ignores server-supplied plaintext equivalent domains (Invariant 10a) so a hostile server cannot mute warnings.
 */
export async function checkLookalike(url: string): Promise<LookalikeWarning | null> {
  const page = store.ciphers ? URL.parse(url) : null;
  if (!page) return null;
  const p = await getPsl();
  store.savedBases ??= collectSavedBases(p);
  return findLookalike(page.hostname, [...store.savedBases], p) ?? null;
}

/**
 * Logins on a breached site whose password was last changed in the vault (or the item created) before the breach.
 * The newest breach per login is reported.
 */
export function breachedSites(breaches: readonly SiteBreach[]): BreachedSite[] {
  const out: BreachedSite[] = [];
  for (const c of store.ciphers?.values() ?? []) {
    const login = o(c.login);
    if (c.failed || Number(c.type) !== 1 || !s(login?.password)) continue;
    const changed = (s(login?.passwordRevisionDate) || s(c.creationDate)).slice(0, 10);
    const hosts = jsonList(login?.uris).map((u) => parseUri(s(u.uri))?.hostname ?? "").filter(Boolean);
    const hit = breaches.filter((b) => changed && changed < b.date && hosts.some((h) => onDomain(h, b.domain))).toSorted((a, b) => b.date.localeCompare(a.date))[0];
    if (hit) out.push({ id: s(c.id), title: hit.title, date: hit.date });
  }
  return out;
}

const personKeys = (given: string, middle: string, family: string, dob: string): Record<string, string> => ({
  name: [given, middle, family].filter(Boolean).join(" "), "given-name": given, "additional-name": middle, "family-name": family,
  bday: dob, "doc-dob": dob,
});

const issued = (d: Json): Record<string, string> => ({
  "doc-issuing-country": s(d.issuingCountry), "doc-issuing-authority": s(d.issuingAuthority), "doc-issue-date": s(d.issueDate), "doc-expiry": s(d.expirationDate),
});

/** Form values of a bank account (6), driver's license (7), passport (8) or SSH key (5, the public key only). */
export function documentFormValues(type: number, c: Json): Record<string, string> | undefined {
  if (type === 5) return { "doc-ssh-public": s(o(c.sshKey)?.publicKey) };
  if (type === 6) {
    const b = o(c.bankAccount) ?? {};
    return {
      "doc-bank-name": s(b.bankName), "doc-account-holder": s(b.nameOnAccount), "doc-account-number": s(b.accountNumber),
      "doc-routing": s(b.routingNumber), "doc-branch": s(b.branchNumber), "doc-swift": s(b.swiftCode), "doc-iban": s(b.iban),
    };
  }
  if (type === 7) {
    const d = o(c.driversLicense) ?? {};
    return {
      ...personKeys(s(d.firstName), s(d.middleName), s(d.lastName), s(d.dateOfBirth)), ...issued(d),
      "doc-license-number": s(d.licenseNumber), "doc-issuing-state": s(d.issuingState), "doc-license-class": s(d.licenseClass),
    };
  }
  if (type !== 8) return undefined;
  const d = o(c.passport) ?? {};
  return {
    ...personKeys(s(d.givenName), "", s(d.surname), s(d.dateOfBirth)), ...issued(d),
    "doc-passport-number": s(d.passportNumber), "doc-national-id": s(d.nationalIdentificationNumber),
    "doc-nationality": s(d.nationality), "doc-birth-place": s(d.birthPlace),
  };
}

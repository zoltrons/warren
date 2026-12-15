// Have I Been Pwned's public breach catalogue (no API key, CC BY 4.0: shown with attribution). The whole list is
// downloaded and matched against the vault on this device, so no e-mail address, site or password leaves it.
import { asObject, asString } from "./validate.ts";

/** A breached site whose leak held passwords: the domain, the breach's title and the day it happened (YYYY-MM-DD). */
export interface SiteBreach { domain: string; title: string; date: string }

const API = "https://haveibeenpwned.com/api/v3/breaches";
export const MAX_BREACHES = 3000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DOMAIN = /^[a-z0-9.-]{3,253}$/;

/** Keeps verified, real breaches with a domain and leaked passwords; spam lists and fabricated ones are dropped. */
export function parseCatalog(data: unknown): SiteBreach[] {
  if (!Array.isArray(data)) throw new Error("breach catalogue: not a list");
  const out: SiteBreach[] = [];
  for (const raw of data.slice(0, MAX_BREACHES)) {
    const b = asObject(raw) ?? {};
    const domain = asString(b.Domain).trim().toLowerCase();
    const date = asString(b.BreachDate);
    if (counts(b) && DOMAIN.test(domain) && DATE.test(date)) out.push({ domain, date, title: asString(b.Title).slice(0, 200) });
  }
  return out;
}

/** A verified, real breach that leaked passwords. */
const counts = (b: Record<string, unknown>): boolean =>
  b.IsVerified === true && b.IsFabricated !== true && b.IsSpamList !== true && Array.isArray(b.DataClasses) && b.DataClasses.includes("Passwords");

export async function fetchCatalog(): Promise<SiteBreach[]> {
  const res = await fetch(API, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseCatalog(await res.json());
}

/** Whether `host` is the breached domain or one of its subdomains. */
export const onDomain = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

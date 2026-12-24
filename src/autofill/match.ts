// URI matching with Bitwarden's UriMatchType semantics (clients: libs/common/src/models/domain/login-uri).
// A null `match` means "Default": the account's default URI match strategy (Domain unless changed).
import { URI_MATCH as MATCH } from "../shared/constants.ts";
import { isLoopback } from "../shared/url.ts";
export { MATCH };

/** Public Suffix List lookup (rules as in public_suffix_list.dat, punycode; the private ones after "//private"). */
export class Psl {
  private readonly rules: Set<string>;
  private readonly hosted: Set<string>;
  constructor(rules: Iterable<string>) {
    const all = [...rules];
    const at = all.indexOf("//private");
    this.rules = new Set(all);
    this.hosted = new Set(at < 0 ? [] : all.slice(at + 1));
  }

  /** The registrable domain sits on a host where anyone can take a name (x.github.io), not under a country or a TLD. */
  isHosted(baseDomain: string): boolean {
    const suffix = baseDomain.split(".").slice(1).join(".");
    return this.hosted.has(suffix) || this.hosted.has(suffix.replace(/^[^.]+/, "*"));
  }

  /** True for "com", "co.uk", "github.io" (and "com.": read like baseDomain reads it): nobody owns them. */
  isPublicSuffix(domain: string): boolean {
    const d = domain.toLowerCase().replace(/\.$/, "");
    if (!d || !d.split(".").every(Boolean)) return false;
    return this.baseDomain(`x.${d}`) === `x.${d}`;
  }

  /** Registrable domain ("eTLD+1"); IPs, single labels and public suffixes themselves map to the host. */
  baseDomain(host: string): string {
    const h = host.toLowerCase().replace(/\.$/, "");
    if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return h;
    const labels = h.split(".");
    let suffixLen = 1; // implicit "*" rule
    for (let i = 0; i < labels.length; i++) {
      const cand = labels.slice(i).join(".");
      if (this.rules.has(`!${cand}`)) {
        suffixLen = labels.length - i - 1;
        break;
      }
      if (this.rules.has(cand) || (i + 1 < labels.length && this.rules.has(`*.${labels.slice(i + 1).join(".")}`))) {
        suffixLen = labels.length - i;
        break;
      }
    }
    return labels.length > suffixLen ? labels.slice(labels.length - suffixLen - 1).join(".") : h;
  }
}

const loaded = new Map<string, Promise<Psl>>();

/**
 * The suffix list shipped with the extension, read once per context (`url`: where this context finds psl.json); a
 * failed read is tried again next time. Anything but a non-empty list of strings throws: an empty list would make
 * every *.co.uk or *.github.io one site, and offer one's logins on all of them.
 */
export function loadPsl(url: string): Promise<Psl> {
  const list = loaded.get(url) ?? fetch(url).then(async (r) => {
    const raw: unknown = await r.json();
    if (!Array.isArray(raw) || !raw.length || !raw.every((x): x is string => typeof x === "string")) throw new Error("invalid public suffix list");
    return new Psl(raw);
  });
  loaded.set(url, list);
  return list.catch((e: unknown) => {
    loaded.delete(url);
    throw e;
  });
}

/**
 * Saved URIs may lack a scheme ("example.com"); Bitwarden treats those as http(s). Other schemes are not
 * websites: `androidapp://com.ebay.mobile` must not match the registrable domain ebay.mobile.
 */
export function parseUri(uri: string): URL | undefined {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(uri) ? uri : `http://${uri}`);
    return u.protocol === "http:" || u.protocol === "https:" ? u : undefined;
  } catch {
    return undefined;
  }
}

/** JavaScript's RegExp backtracks: the worker passes a linear-time matcher (core-wasm `regexTest`). */
type RegexTest = (pattern: string, text: string) => boolean;
const jsRegexTest: RegexTest = (pattern, text) => {
  try {
    return new RegExp(pattern, "i").test(text);
  } catch {
    return false;
  }
};

function linkEquivGroup(map: Map<string, Set<string>>, bases: readonly string[]): void {
  for (const b of bases) {
    let peers = map.get(b);
    if (!peers) map.set(b, (peers = new Set()));
    for (const other of bases) if (other !== b) peers.add(other);
  }
}

/** Builds a symmetric base-domain lookup for equivalent domain groups, skipping public suffixes and invalid entries. */
export function buildEquivMap(groups: readonly (readonly string[])[], psl: Psl): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const group of groups) {
    const bases = [...new Set(group.flatMap((raw) => {
      const host = parseUri(raw)?.hostname;
      // A public suffix (co.uk, github.io) maps to itself and would join every site under it.
      const base = host ? psl.baseDomain(host) : "";
      return base && !psl.isPublicSuffix(base) ? [base] : [];
    }))];
    if (bases.length >= 2) linkEquivGroup(map, bases);
  }
  return map;
}

function matchesDomain(saved: string, page: URL, psl: Psl, pageBase?: string, equiv?: ReadonlySet<string>): boolean {
  const s = parseUri(saved);
  if (!s?.hostname) return false;
  if (s.hostname === page.hostname) return true;
  const savedBase = psl.baseDomain(s.hostname);
  return savedBase === (pageBase ?? psl.baseDomain(page.hostname)) || Boolean(equiv?.has(savedBase));
}

function matchesStartsWith(saved: string, page: URL): boolean {
  // The prefix must include a host and end at a URL boundary: "https://example.com" is not "https://example.com.evil.net".
  if (/^https?:\/\/$/i.test(saved)) return false;
  return page.href.startsWith(saved) && (saved.endsWith("/") || "/?#".includes(page.href[saved.length] ?? "/"));
}

function matchByStrategy(
  strategy: number,
  saved: string,
  page: URL,
  psl: Psl,
  opts: { regexTest: RegexTest; pageBase?: string; equiv?: ReadonlySet<string> },
): boolean {
  switch (strategy) {
    case MATCH.Domain:
      return matchesDomain(saved, page, psl, opts.pageBase, opts.equiv);
    case MATCH.Host:
      return parseUri(saved)?.host === page.host;
    case MATCH.StartsWith:
      return matchesStartsWith(saved, page);
    case MATCH.Exact:
      return page.href === saved;
    case MATCH.RegularExpression:
      return opts.regexTest(saved, page.href);
    default: // Never, unknown
      return false;
  }
}

export function uriMatches(
  saved: string,
  match: number | null | undefined,
  page: URL,
  psl: Psl,
  ...rest: [defaultMatch?: number, regexTest?: RegexTest, pageBase?: string, equiv?: ReadonlySet<string>]
): boolean {
  if (page.protocol !== "https:" && page.protocol !== "http:") return false;
  const [defaultMatch = MATCH.Domain, regexTest = jsRegexTest, pageBase, equiv] = rest;
  const strategy = match ?? defaultMatch;
  // A login must not be offered on a cleartext page (downgrade / SSL stripping) unless it was saved for http. A bare
  // host means https here, as in website(); a regular expression has no scheme of its own to read.
  const savedForHttp = strategy === MATCH.RegularExpression ? !/^https:\/\//i.test(saved) : /^http:\/\//i.test(saved);
  if (page.protocol === "http:" && !savedForHttp && !isLoopback(page.hostname)) return false;
  return matchByStrategy(strategy, saved, page, psl, { regexTest, pageBase, equiv });
}

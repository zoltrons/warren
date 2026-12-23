// Phishing & lookalike domain helpers: cross-origin form actions, punycode (IDN), and visual confusables.
import type { Psl } from "../autofill/match.ts";
import { isLoopback } from "./url.ts";

export interface LookalikeWarning {
  kind: "punycode" | "lookalike";
  similarTo?: string;
  /** One letter off, or the same name on a free host, rather than drawn to look the same: real ones are too (paypay and
   * paypal, google.github.io), so it is only a hint. */
  near?: true;
}

const SKELETON_MAP: [RegExp, string][] = [
  [/rn/g, "m"],
  [/vv/g, "w"],
  [/cl/g, "d"],
  [/0/g, "o"],
  [/[1l]/g, "i"],
  [/5/g, "s"],
];

function skeleton(label: string): string {
  let out = label.toLowerCase();
  for (const [re, rep] of SKELETON_MAP) out = out.replace(re, rep);
  return out;
}

/** True when `a` and `b` are within Damerau-Levenshtein distance 1 (insert, delete, substitute, or adjacent swap). */
function editDistanceOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++diffs > 1) return false;
    if (a.length === b.length && a[i] === b[j + 1] && a[i + 1] === b[j]) { i += 2; j += 2; continue; }
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return diffs + (a.length - i) + (b.length - j) <= 1;
}

const mainLabel = (baseDomain: string): string => baseDomain.split(".")[0] ?? "";

const isNear = (pageMain: string, pageSkel: string, saved: string): boolean => {
  const savedMain = mainLabel(saved);
  return pageMain.length >= 6 && savedMain.length >= 6 && editDistanceOne(pageSkel, skeleton(savedMain));
};

/**
 * Checks whether `pageHost` is an IDN punycode host or visually confusable with any saved vault base domain.
 * Returns undefined when the page already is a saved base domain, or a saved name under another ending (google.com.tr
 * for google.com): brands own those, and nothing in the name tells a real one from a fake one. Not on a host where anyone
 * can take the name (paypal.pages.dev). Equivalent domains never mute it: the server sends them without a MAC
 * (SECURITY.md 10a).
 */
export function findLookalike(pageHost: string, savedBaseDomains: readonly string[], psl: Psl): LookalikeWarning | undefined {
  const host = pageHost.toLowerCase().replace(/\.$/, "");
  if (!host || isLoopback(host)) return undefined;
  const pageBase = psl.baseDomain(host);
  const savedSet = new Set(savedBaseDomains);
  if (savedSet.has(pageBase)) return undefined;
  if (host.split(".").some((label) => label.startsWith("xn--"))) return { kind: "punycode" };
  const pageMain = mainLabel(pageBase);
  const pageSkel = skeleton(pageMain);
  if (pageSkel.length < 5) return undefined;
  const all = [...savedSet];
  const named = all.find((saved) => mainLabel(saved) === pageMain);
  if (named) return psl.isHosted(pageBase) ? { kind: "lookalike", similarTo: named, near: true } : undefined;
  const same = all.find((saved) => skeleton(mainLabel(saved)) === pageSkel);
  if (same) return { kind: "lookalike", similarTo: same };
  const near = all.find((saved) => isNear(pageMain, pageSkel, saved));
  return near ? { kind: "lookalike", similarTo: near, near: true } : undefined;
}

/** Without the suffix list the whole host counts: guessing the last two labels makes bank.co.uk and evil.co.uk one site. */
const domainBase = (host: string, psl?: Psl): string => (psl ? psl.baseDomain(host) : host);
const isHttp = (u: URL): boolean => u.protocol === "http:" || u.protocol === "https:";
const isDowngrade = (page: URL, target: URL): boolean => page.protocol === "https:" && target.protocol === "http:" && !isLoopback(target.hostname);

/**
 * Returns the destination host when a form's `action` submits to a different registrable domain (or downgrades https to http).
 */
export function suspiciousFormAction(pageUrl: string, action: string | undefined, psl?: Psl): string | undefined {
  if (!action?.trim()) return undefined;
  const page = URL.parse(pageUrl);
  const target = page ? URL.parse(action, page) : null;
  if (!page || !target || !isHttp(target)) return undefined;
  if (isDowngrade(page, target)) return target.host;
  if (target.hostname === page.hostname) return undefined;
  return domainBase(page.hostname, psl) !== domainBase(target.hostname, psl) ? target.host : undefined;
}

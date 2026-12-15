// Known phishing hosts from the Phishing.Database project (MIT), matched on this device: the list is downloaded
// whole, so no site the user visits is ever sent anywhere. Kept as sorted 64-bit hashes (8 bytes a host, about
// 3 MiB for 400 000), looked up by binary search.

export const PHISH_LIST_URL = "https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/master/phishing-domains-ACTIVE.txt";
export const PHISH_LIST_SOURCE = "https://github.com/Phishing-Database/Phishing.Database";
const MAX_HOSTS = 2_000_000;
/** A download shorter than this is broken (or truncated): it must not replace a working list. */
export const MIN_HOSTS = 1_000;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;

const fmix = (h: number): number => {
  let x = h ^ (h >>> 16);
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
};

/** Two independently seeded 32-bit FNV-1a passes, each finalized: a false match among a million hosts is ~1e-13. */
export function hostHash(host: string): bigint {
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (let i = 0; i < host.length; i++) {
    const c = host.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return (BigInt(fmix(a)) << 32n) | BigInt(fmix(b ^ host.length));
}

/** The list's hosts (one per line, `#` comments), validated and hashed, sorted for `listed`. */
export function buildIndex(text: string): BigUint64Array {
  const hashes: bigint[] = [];
  for (const line of text.split("\n")) {
    const host = line.trim().toLowerCase();
    if (!HOST.test(host)) continue;
    hashes.push(hostHash(host));
    if (hashes.length >= MAX_HOSTS) break;
  }
  return BigUint64Array.from(hashes).toSorted();
}

function has(index: BigUint64Array, h: bigint): boolean {
  let lo = 0;
  let hi = index.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = index[mid] ?? 0n;
    if (v === h) return true;
    if (v < h) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/** The host itself is listed, with or without `www.`. Never a parent domain: a shared host would flag every site on it. */
export function listed(index: BigUint64Array, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  const twin = h.startsWith("www.") ? h.slice(4) : `www.${h}`;
  return has(index, hostHash(h)) || has(index, hostHash(twin));
}

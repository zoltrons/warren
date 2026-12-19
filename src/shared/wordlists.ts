// Suggested passphrase lists. They are not shipped (no license to redistribute them, docs/LICENSING.md): the popup
// downloads one when the user picks it, from a pinned commit, and keeps it only if its SHA-256 matches.

export type SuggestedList = { id: string; label: string; url: string; sha256: string };

export const SUGGESTED_LISTS: readonly SuggestedList[] = [
  {
    id: "tr-bip39",
    label: "wordlistTurkish",
    url: "https://raw.githubusercontent.com/paribu/bips/e84fd28cc0d0fed55d80f2863091a51702b0a2a9/bip-0039/turkish.txt",
    sha256: "6951651f05c4f62c036978f74f5482967acac02318480840eec847e225451e6b",
  },
];

const MAX_LIST_BYTES = 256 * 1024;

/** The list's text, or an error when it cannot be fetched or is not the file that was pinned. */
export async function downloadList(list: SuggestedList): Promise<string> {
  const res = await fetch(list.url, { credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get("content-length")) > MAX_LIST_BYTES) throw new Error("the word list is too large");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_LIST_BYTES) throw new Error("the word list is too large");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
  if (hash !== list.sha256) throw new Error("the downloaded word list is not the expected file");
  return new TextDecoder().decode(bytes);
}

/** The fewest words a custom passphrase list may have (background/private.ts). */
export const MIN_LIST_SIZE = 100;

/**
 * The custom list a passphrase is drawn from, after "Avoid letters outside a–z"; undefined means the built-in EFF list.
 * A list that option leaves too short is an error, not a silent switch to English words under the custom list's name.
 */
export function customList(o: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(o.wordlist)) return undefined;
  const words = o.wordlist.filter((w): w is string => typeof w === "string" && Boolean(w));
  if (o.plainLetters !== true) return words.length >= MIN_LIST_SIZE ? words : undefined;
  const plain = plainWords(words);
  if (plain.length < MIN_LIST_SIZE && words.length >= MIN_LIST_SIZE)
    throw new Error(`Only ${plain.length} words of this list are plain a–z: turn off "Avoid letters outside a–z" to use it`);
  return plain.length >= MIN_LIST_SIZE ? plain : undefined;
}

/**
 * "Only a–z letters": accents come off (ç ğ ö ş ü → c g o s u, ı → i) and a word still outside printable ASCII is
 * dropped, so a site or keyboard that takes only ASCII takes every passphrase. Words that fold into one count once.
 */
export function plainWords(words: readonly string[]): string[] {
  const out = new Map<string, string>();
  for (const w of words) {
    const p = w.normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ı", "i").replaceAll("İ", "I");
    if (/^[!-~]+$/.test(p)) out.set(p.toLowerCase(), p);
  }
  return [...out.values()];
}

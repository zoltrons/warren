import { dateMatches, dictionaryMatches, type Match, type Rank, repeatMatches, sequenceMatches, spatialMatches } from "./strength-match.ts";

// The words the most-breached passwords are built on: "Password123!" is one of them, whatever its length and classes say.
const COMMON = new Set(
  "password passwort parola sifre qwerty qwertz qwertyuiop azerty asdfgh asdfghjkl zxcvbn zxcvbnm qazwsx iloveyou admin administrator root welcome letmein login master monkey dragon sunshine princess football baseball superman batman shadow michael jordan trustno starwars hello freedom whatever secret summer winter abc abcd abcdef test guest changeme default pass passw".split(" "),
);

let full: Promise<void> | undefined;
let dictVersion = 0;

/** Incremented once `common-words.json` finishes loading, so cached weakness classifications invalidate. */
export const commonWordsVersion = (): number => dictVersion;

/**
 * Adds the base words of the 10 000 most common passwords (common-words.json, tools/common-words.mjs) to the check.
 * Until it has loaded, or if it cannot load, the built-in list above is used.
 */
export function loadCommonWords(): Promise<void> {
  return (full ??= (async () => {
    try {
      const data: unknown = await (await fetch(new URL("common-words.json", import.meta.url))).json();
      if (!Array.isArray(data)) return;
      for (const w of data) if (typeof w === "string") COMMON.add(w);
      dictVersion++;
    } catch {
      full = undefined;
    }
  })());
}

const CHAR_CLASSES: readonly [RegExp, number][] = [
  [/[a-z]/, 26],
  [/[A-Z]/, 26],
  [/\d/, 10],
  [/[^a-zA-Z\d]/, 33],
];

// The built-in words above are the very top of every cracking list; the loaded 10 000 rank below them.
const TOP = new Set(COMMON);
const TOP_RANK = 100;
const COMMON_RANK = 10_000;
const USER_RANK = 4;
/** Longer input is scored by its first part plus random-character bits for the rest, to keep the cost bounded. */
const MAX_MATCHED = 256;
/** Each extra pattern costs a little: the attacker also has to guess how the parts are put together. */
const PART_BITS = 1;

/**
 * log2 of the guesses an attacker needs: the cheapest split of the password into known words (also reversed, in
 * leet or with capitals), keyboard walks, sequences, repeats, dates and the user's own details (`userInputs`: name,
 * e-mail, site), with any rest as random characters.
 */
export function guessBits(pw: string, userInputs: readonly string[] = []): number {
  const head = pw.slice(0, MAX_MATCHED);
  const pool = Math.log2(Math.max(CHAR_CLASSES.reduce((n, [re, size]) => n + (re.test(pw) ? size : 0), 0), 2));
  const own = new Set(userInputs.flatMap((s) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length >= 3));
  const rank: Rank = (w) => {
    if (own.has(w)) return USER_RANK;
    if (TOP.has(w)) return TOP_RANK;
    return COMMON.has(w) ? COMMON_RANK : undefined;
  };
  return cheapestSplit(head, matchesOf(head, rank, pool), pool) + (pw.length - head.length) * pool;
}

function matchesOf(pw: string, rank: Rank, pool: number): Match[][] {
  const byEnd: Match[][] = Array.from({ length: pw.length }, () => []);
  const chunkBits = (s: string) => (s.length === 1 ? pool : guessBits(s));
  const all = [
    ...dictionaryMatches(pw, rank), ...sequenceMatches(pw), ...spatialMatches(pw),
    ...repeatMatches(pw, chunkBits), ...dateMatches(pw, new Date().getFullYear()),
  ];
  for (const m of all) byEnd[m.j]?.push(m);
  return byEnd;
}

/** Dynamic programming over end positions: a pattern ending here, or one more random character. */
function cheapestSplit(pw: string, byEnd: Match[][], pool: number): number {
  const patternEnd = [0];
  const randomEnd = [Infinity];
  for (let j = 0; j < pw.length; j++) {
    const before = (i: number) => Math.min(patternEnd[i] ?? Infinity, randomEnd[i] ?? Infinity);
    const viaPattern = Math.min(...(byEnd[j] ?? []).map((m) => before(m.i) + m.bits + PART_BITS));
    const viaRandom = Math.min(randomEnd[j] ?? Infinity, (patternEnd[j] ?? Infinity) + PART_BITS) + pool;
    patternEnd.push(viaPattern);
    randomEnd.push(viaRandom);
  }
  return Math.max(0, Math.min(patternEnd[pw.length] ?? Infinity, randomEnd[pw.length] ?? Infinity) - PART_BITS);
}

/** Strength 0..3 (weak, fair, strong, very strong) from `guessBits`: under 2^40, 2^60, 2^80 guesses. */
export const passwordLevel = (pw: string, userInputs: readonly string[] = []): 0 | 1 | 2 | 3 => levelForBits(guessBits(pw, userInputs));

/** Strength 0..3 from a guess count in bits, measured (`guessBits`) or known from the generator (`generatorBits`). */
export function levelForBits(bits: number): 0 | 1 | 2 | 3 {
  if (bits < 40) return 0;
  if (bits < 60) return 1;
  if (bits < 80) return 2;
  return 3;
}

// Pattern matchers for the password strength estimate (strength.ts): each finds the substrings an attacker would try
// as one guess list (a common word, a keyboard walk, a sequence, a repeat, a date) and how many guesses that list costs.
// The idea is zxcvbn's (Wheeler, USENIX Security 2016); this is our own small version, not its code or its data.

/** Which guess list a pattern comes from; `name` is the item's own name or username. */
export type Kind = "word" | "name" | "sequence" | "keyboard" | "repeat" | "date";

/** `pw[i..j]` (inclusive) costs `log2(guesses)` bits as one pattern. */
export interface Match { i: number; j: number; bits: number; kind: Kind }

const log2 = Math.log2;

/** How many lower/upper case spellings an attacker tries for a word: `pASSWORD` costs more than `Password`. */
function caseBits(word: string): number {
  const upper = word.match(/\p{Lu}/gu)?.length ?? 0;
  const lower = word.match(/\p{Ll}/gu)?.length ?? 0;
  if (upper === 0) return 0;
  if (lower === 0 || (upper === 1 && /^[^a-z]|[^a-z]$/.test(word))) return 1;
  let ways = 0;
  for (let k = 1; k <= Math.min(upper, lower); k++) ways += choose(upper + lower, k);
  return log2(Math.max(ways, 2));
}

function choose(n: number, k: number): number {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

// One spelling per symbol, the common one; "1" is tried as both i and l.
const LEET: Record<string, string> = { "4": "a", "@": "a", "8": "b", "(": "c", "3": "e", "6": "g", "9": "g", "1": "i", "!": "i", "|": "l", "0": "o", "$": "s", "5": "s", "7": "t", "+": "t", "2": "z" };

/** The plain spellings of `s` with leet symbols read back as letters, and how many symbols were read. */
function unleet(s: string): { word: string; subs: number }[] {
  const chars = s.split("");
  const subs = chars.filter((c) => LEET[c]).length;
  if (subs === 0) return [];
  const plain = chars.map((c) => LEET[c] ?? c).join("");
  return s.includes("1") ? [{ word: plain, subs }, { word: plain.replaceAll("i", "l"), subs }] : [{ word: plain, subs }];
}

export type Rank = (word: string) => number | undefined;

/** Longer than any word on the lists: no substring past this is looked up. */
const MAX_WORD = 24;

/** Substrings of 3+ characters that are a known word, also reversed or in leet. */
export function dictionaryMatches(pw: string, rank: Rank, kind: "word" | "name" = "word"): Match[] {
  const out: Match[] = [];
  const lower = pw.toLowerCase();
  for (let i = 0; i < pw.length; i++) {
    for (let j = i + 2; j < Math.min(pw.length, i + MAX_WORD); j++) {
      const sub = lower.slice(i, j + 1);
      const best = wordBits(sub, rank) + caseBits(pw.slice(i, j + 1));
      if (best < Infinity) out.push({ i, j, bits: best, kind });
    }
  }
  return out;
}

/** The cheapest reading of a lower-case substring as a ranked word: as is, reversed (+1 bit) or in leet. */
function wordBits(sub: string, rank: Rank): number {
  const tries = [{ word: sub, extra: 0 }, { word: sub.split("").toReversed().join(""), extra: 1 }, ...unleet(sub).map((u) => ({ word: u.word, extra: u.subs }))];
  return Math.min(...tries.map((t) => {
    const r = rank(t.word);
    return r === undefined ? Infinity : log2(r) + t.extra;
  }));
}

const CHAR_SETS = ["abcdefghijklmnopqrstuvwxyz", "0123456789"];

/** Runs of 3+ like `abcd`, `9876`, `xyz`: a start, a direction and a length. */
export function sequenceMatches(pw: string): Match[] {
  const out: Match[] = [];
  const lower = pw.toLowerCase();
  const at = (k: number) => lower[k] ?? "";
  let i = 0;
  while (i < lower.length - 2) {
    const step = stepOf(at(i), at(i + 1));
    let j = i + 1;
    if (step !== 0) while (stepOf(at(j), at(j + 1)) === step) j++;
    if (step !== 0 && j - i >= 2) out.push({ i, j, bits: sequenceBits(lower.slice(i, j + 1), step), kind: "sequence" });
    i = step !== 0 && j - i >= 2 ? j : i + 1;
  }
  return out;
}

function stepOf(a: string, b: string): number {
  for (const set of CHAR_SETS) {
    const ia = set.indexOf(a);
    const ib = set.indexOf(b);
    if (ia >= 0 && ib >= 0 && Math.abs(ib - ia) === 1) return ib - ia;
  }
  return 0;
}

function sequenceBits(seq: string, step: number): number {
  const first = seq[0] ?? "";
  let base = /\d/.test(first) ? 10 : 26;
  if ("az019".includes(first)) base = 4;
  return log2(base * seq.length * (step < 0 ? 2 : 1));
}

/** One character or one chunk said again: `aaaa`, `abcabcabc`. The chunk costs what it would alone. */
export function repeatMatches(pw: string, bitsOf: (s: string) => number): Match[] {
  const out: Match[] = [];
  for (const m of pw.matchAll(/(.+?)\1+/g)) {
    const chunk = m[1] ?? "";
    const times = m[0].length / chunk.length;
    if (m[0].length < 3) continue;
    out.push({ i: m.index, j: m.index + m[0].length - 1, bits: bitsOf(chunk) + log2(times), kind: "repeat" });
  }
  return out;
}

const ROWS = ["`1234567890-=", "qwertyuiop[]\\", "asdfghjkl;'", "zxcvbnm,./"];
const SHIFTED = ["~!@#$%^&*()_+", "QWERTYUIOP{}|", "ASDFGHJKL:\"", "ZXCVBNM<>?"];

function keyAt(c: string): [number, number, boolean] | undefined {
  for (const [rows, shifted] of [[ROWS, false], [SHIFTED, true]] as const) {
    for (let r = 0; r < rows.length; r++) {
      const col = (rows[r] ?? "").indexOf(c);
      if (col >= 0) return [r, col, shifted];
    }
  }
  return undefined;
}

/** The direction from key `a` to its neighbour `b` on a QWERTY board (rows slant right going down), or -1. */
function keyStep(a: string, b: string): number {
  const ka = keyAt(a);
  const kb = keyAt(b);
  if (!ka || !kb) return -1;
  const dr = kb[0] - ka[0];
  const dc = kb[1] - ka[1];
  const steps: [number, number][] = [[0, -1], [0, 1], [-1, 0], [-1, 1], [1, -1], [1, 0]];
  return steps.findIndex(([r, c]) => r === dr && c === dc);
}

const KEYS = 94;
const AVG_NEIGHBOURS = 4.6;

/** Walks of 3+ neighbouring keys (`qwerty`, `zaq1`, `asdfgh`): cheap while straight, dearer with every turn. */
export function spatialMatches(pw: string): Match[] {
  const out: Match[] = [];
  let i = 0;
  while (i < pw.length - 2) {
    let j = i;
    let turns = 0;
    let dir = -2;
    for (let d = keyStep(pw[j] ?? "", pw[j + 1] ?? ""); d >= 0; d = keyStep(pw[j] ?? "", pw[j + 1] ?? "")) {
      if (d !== dir) turns++;
      dir = d;
      j++;
    }
    if (j - i >= 2) out.push({ i, j, bits: walkBits(pw.slice(i, j + 1), turns), kind: "keyboard" });
    i = Math.max(j, i + 1);
  }
  return out;
}

function walkBits(walk: string, turns: number): number {
  let guesses = 0;
  for (let len = 2; len <= walk.length; len++) {
    for (let t = 1; t <= Math.min(turns, len - 1); t++) guesses += choose(len - 1, t - 1) * KEYS * AVG_NEIGHBOURS ** t;
  }
  const shifted = walk.split("").filter((c) => keyAt(c)?.[2]).length;
  return log2(guesses) + (shifted > 0 && shifted < walk.length ? 1 : 0);
}

const YEAR_SPAN = 20;

/** Years (1900-2099) and day-month-year dates in digits, with or without separators: `1987`, `24.05.91`, `05241991`. */
export function dateMatches(pw: string, thisYear: number): Match[] {
  const out: Match[] = [];
  for (const m of pw.matchAll(/(?=((?:19|20)\d\d))/g)) {
    out.push({ i: m.index, j: m.index + 3, bits: log2(Math.max(Math.abs(Number(m[1]) - thisYear), YEAR_SPAN)), kind: "date" });
  }
  for (const m of pw.matchAll(/(?=(\d{1,2}[-./_ ]?\d{1,2}[-./_ ]?(?:(?:19|20)\d\d|\d\d)))/g)) {
    const text = m[1] ?? "";
    const digits = text.replace(/\D/g, "");
    if (digits.length < 4 || !plausibleDate(text)) continue;
    const year = Number(digits.slice(-4).length === 4 && /^(19|20)/.test(digits.slice(-4)) ? digits.slice(-4) : `19${digits.slice(-2)}`);
    out.push({ i: m.index, j: m.index + text.length - 1, bits: log2(365 * Math.max(Math.abs(year - thisYear), YEAR_SPAN)), kind: "date" });
  }
  return out;
}

function plausibleDate(text: string): boolean {
  const parts = text.split(/[-./_ ]/);
  const [a, b] = parts.length === 3 ? parts.map(Number) : [Number(text.slice(0, 2)), Number(text.slice(2, 4))];
  return dayMonth(a ?? 0, b ?? 0) || dayMonth(b ?? 0, a ?? 0);
}

const dayMonth = (d: number, m: number) => d >= 1 && d <= 31 && m >= 1 && m <= 12;

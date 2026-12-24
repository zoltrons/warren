// Password rules a page states only in words (a checklist under the field, its aria-label or placeholder, a
// validation message), read from a closed set of Turkish and English phrasings seen on real sign-up forms. Page-
// controlled text: counts are bounded, anything not recognised is ignored, and the result only ever tightens the
// generator (password-rules.ts `ruleOptions`), never loosens it below the user's own settings.

export interface TextRules {
  minLength?: number;
  maxLength?: number;
  digit?: number;
  upper?: number;
  lower?: number;
  letter?: number;
  /** A special character is asked for, or the password may hold only letters and digits. */
  special?: "required" | "refused";
}

type CountKey = "digit" | "upper" | "lower" | "letter";
/** `m[0]` is the whole match, `m[1]`… its groups (undefined when a group took no part). */
type Handler = (m: readonly (string | undefined)[], out: TextRules) => void;

const WORDS: Record<string, number> = { bir: 1, iki: 2, "üç": 3, one: 1, two: 2, three: 3 };
const num = (s: string | undefined): number => (s === undefined ? NaN : (WORDS[s] ?? Number(s)));

const N = String.raw`(\d{1,3}|bir|iki|üç|one|two|three)`;
const CHARS = String.raw`(?:karakter|character|char)`;
// Longer names first: the alternation takes the first that fits at a position.
const CLASS = String.raw`(büyük harf|küçük harf|upper-?case|capital|lower-?case|harf|letter|rakam|sayi(?!li)|numara|digit|number|numeral|özel karakter|special|sembol|symbol)`;
const START = String.raw`(?:^|[^a-z0-9çğöşü])`;

function classKey(word: string): CountKey | "special" {
  if (/büyük|upper|capital/.test(word)) return "upper";
  if (/küçük|lower/.test(word)) return "lower";
  if (/harf|letter/.test(word)) return "letter";
  if (/özel|special|sembol|symbol/.test(word)) return "special";
  return "digit";
}

const inRange = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;

function setMin(out: TextRules, n: number): void {
  // Over 32 is a message's or a bio's length, not a password's.
  if (inRange(n, 4, 32)) out.minLength = Math.max(out.minLength ?? 0, n);
}

function setMax(out: TextRules, n: number): void {
  // Under 12 is a code's or a username's limit, not a password's (the lowest seen on a real sign-up form was 15).
  if (inRange(n, 12, 128)) out.maxLength = Math.min(out.maxLength ?? Infinity, n);
}

function setCount(out: TextRules, word: string | undefined, n: number): void {
  const key = classKey(word ?? "");
  if (key === "special") {
    if (out.special !== "refused") out.special = "required";
  } else if (inRange(n, 1, 8)) out[key] = Math.max(out[key] ?? 0, n);
}

const refuse: Handler = (_m, out) => {
  out.special = "refused";
};

// In order: each match is cut out of the text before the next pattern runs, so "8-15 karakter" is not read again
// as "15 karakter", nor "harf olmayan bir karakter" as letters.
const PATTERNS: readonly (readonly [RegExp, Handler])[] = [
  [/özel karakter\S*\s+(?:\S+\s+)?(?:içeremez|içermemeli|kullanilamaz|kullanmayin|olmamali|kabul edilmez)|no special char|special characters? (?:are |is )?not allowed/g, refuse],
  [/(?:sadece|yalnizca)\s+harf\s+ve\s+rakam|harf\s+ve\s+rakamlardan\s+olu[sş]|(?:only|just)\s+letters\s+and\s+(?:numbers|digits)|letters\s+and\s+(?:numbers|digits)\s+only|alphanumeric\s+(?:characters\s+)?only/g, refuse],
  [/harf (?:ve rakam )?olmayan (?:bir |1 )?karakter|non-alphanumeric|non-letter/g, (_m, out) => setCount(out, "special", 1)],
  [new RegExp(String.raw`(?:between\s+)?(\d{1,3})\s*(?:-|–|ile|to|and|,?\s*en fazla|,?\s*maksimum)\s*(\d{1,3})\s*${CHARS}`, "g"), (m, out) => (setMin(out, num(m[1])), setMax(out, num(m[2])))],
  [new RegExp(String.raw`(?:en az|minimum|min\.?|at least)\s*(\d{1,3})\s*${CHARS}`, "g"), (m, out) => setMin(out, num(m[1]))],
  [new RegExp(String.raw`(?:en fazla|en çok|maksimum|max\.?|at most|up to|no more than)\s*(\d{1,3})\s*${CHARS}`, "g"), (m, out) => setMax(out, num(m[1]))],
  // A checklist line: "6 Karakter".
  [new RegExp(String.raw`${START}(\d{1,2})\s*${CHARS}`, "g"), (m, out) => setMin(out, num(m[1]))],
  [new RegExp(String.raw`${START}${N}\s*(?:adet\s+|tane\s+)?${CLASS}`, "g"), (m, out) => setCount(out, m[2], num(m[1]))],
  [new RegExp(String.raw`(?:must (?:contain|include|have)|requires?)\s+(?:a|an|one|at least one)\s+${CLASS}`, "g"), (m, out) => setCount(out, m[1], 1)],
  [new RegExp(String.raw`${START}${CLASS}\S*\s+(?:içermeli|bulunmali|olmali|zorunlu|gerekli)`, "g"), (m, out) => setCount(out, m[1], 1)],
];

const MAX_TEXT = 8000;

/** Lower-cased, Turkish dotted/dotless i folded to "i", so one spelling covers "SAYI", "sayı" and "İçermeli". */
const fold = (s: string) => s.toLowerCase().replaceAll("\u0307", "").replaceAll("ı", "i");

/** What the page's own words ask of a password; empty when it says nothing recognisable. */
export function textRules(texts: readonly string[]): TextRules {
  const out: TextRules = {};
  // One space for any run of them, and a cap: some patterns take quadratic time over a long run of white space.
  let text = fold(texts.join(" ").replace(/\s+/g, " ").slice(0, MAX_TEXT));
  for (const [re, handle] of PATTERNS) {
    // The callback gets the match, its groups, then the offset and the whole string.
    text = text.replace(re, (...args: unknown[]) => {
      handle(args.slice(0, -2).map((g) => (typeof g === "string" ? g : undefined)), out);
      return " ";
    });
  }
  if (out.minLength !== undefined && out.maxLength !== undefined && out.minLength > out.maxLength) delete out.minLength;
  return out;
}

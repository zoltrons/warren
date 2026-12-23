// How strong a generated value is, counted from the generator's options (not from how the value looks): the Shannon
// entropy of what it returns: exact for passwords and PINs; for passphrases, words × log2(list) (see the shortcut
// there). Mirrors crates/core-wasm/src/generator.rs and offscreen/io.ts generate().
import { customList } from "./wordlists.ts";

/** bitwarden_crypto::EFF_LONG_WORD_LIST */
export const EFF_LIST_SIZE = 7776;

const int = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;


// [flag, minimum, size, size without the look-alikes], as generator.rs builds them.
const CLASSES = [["lowercase", "minLowercase", 26, 25], ["uppercase", "minUppercase", 26, 24], ["numbers", "minNumber", 10, 8], ["special", "minSpecial", 8, 8]] as const;

type Cls = { size: number; min: number };
/** generator.rs opt_u32 for a class minimum: a whole number up to 1024, else 1. */
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? Math.min(v, 1024) : 1);

const logFacts = [0];
function log2Fact(n: number): number {
  for (let i = logFacts.length; i <= n; i++) logFacts.push((logFacts[i - 1] ?? 0) + Math.log2(i));
  return logFacts[n] ?? 0;
}

/**
 * Required characters come from their class, the rest from all enabled classes, then the order is shuffled. The
 * classes are disjoint, so every value with the same count per class is equally likely: the entropy is the sum, over
 * those counts, of P(counts) · log2(values with them / P(counts)). At most ~320k count splits (128 free, 4 classes).
 */
function exactBits(cls: Cls[], length: number): number {
  const pool = cls.reduce((n, c) => n + c.size, 0);
  const free = length - cls.reduce((n, c) => n + c.min, 0);
  // logP: log2 P(these extra counts); logN: log2 of the values with these counts.
  const walk = (i: number, left: number, logP: number, logN: number): number => {
    const c = cls[i];
    if (!c) return left ? 0 : 2 ** logP * (logN - logP);
    let h = 0;
    for (let x = i === cls.length - 1 ? left : 0; x <= left; x++) {
      const n = c.min + x;
      h += walk(i + 1, left - x, logP - log2Fact(x) + x * Math.log2(c.size / pool), logN - log2Fact(n) + n * Math.log2(c.size));
    }
    return h;
  };
  return walk(0, free, log2Fact(free), log2Fact(length));
}

function passwordBits(o: Record<string, unknown>): number | undefined {
  // Site rules and a run limit (a retry loop) are not counted: no number rather than a wrong one.
  if (Array.isArray(o.sets) || (typeof o.maxConsecutive === "number" && o.maxConsecutive > 0)) return undefined;
  const avoid = o.avoidAmbiguous === true;
  const on = CLASSES.filter(([flag]) => (typeof o[flag] === "boolean" ? o[flag] : flag !== "special")).map(([, min, all, unambiguous]) => ({
    size: avoid ? unambiguous : all,
    min: count(o[min]),
  }));
  if (!on.length) return undefined;
  const required = on.reduce((n, c) => n + c.min, 0);
  return exactBits(on, Math.max(int(o.length, 5, 128, 14), required));
}

/** Bits for a password, passphrase or PIN; undefined for anything else (usernames are not secrets). */
export function generatorBits(o: Record<string, unknown>): number | undefined {
  switch (o.type ?? "password") {
    case "password": return passwordBits(o);
    case "pin": return int(o.length, 3, 12, 4) * Math.log2(10);
    case "passphrase": {
      const size = customList(o)?.length ?? EFF_LIST_SIZE;
      // The digit's place is not counted: a word that already ends in a digit could make two places look the same.
      // shortcut: two word sequences can join into one text (no separator, or a custom word holding it: "a-b"), which
      // this count misses; upgrade to a segmentation count if such lists or "None" become common.
      // Defaults as generator.rs (6) and offscreen/io.ts customPassphrase (5) have them.
      const words = int(o.numWords, 3, 20, size === EFF_LIST_SIZE ? 6 : 5);
      return words * Math.log2(size) + (o.includeNumber === true ? Math.log2(10) : 0);
    }
    default: return undefined;
  }
}

/** What the generator starts from until the user changes it. */
export const GEN_DEFAULTS: Record<string, string | number | boolean> = {
  type: "password", length: 20, lowercase: true, uppercase: true, numbers: true, special: true, avoidAmbiguous: false,
  minLowercase: 1, minUppercase: 1, minNumber: 2, minSpecial: 2,
  numWords: 5, wordSeparator: "-", capitalize: true, includeNumber: true, plainLetters: false, wordlistSource: "", pinLength: 4,
  usernameType: "word", email: "", domain: "", aliasVendor: "simplelogin", identityMinAge: 18, identityMaxAge: 65, identityCountry: "",
};

/** Digits and symbols scale with the length, about one in ten and never below one (20 → 2, 40 → 4). */
export const scaledMin = (length: number) => Math.max(1, Math.round(length / 10));

// A site's `passwordrules` attribute (WHATWG proposal, https://github.com/whatwg/html/issues/3518), plus the password
// fields' minlength/maxlength and the rules the page states in words (password-text.ts), turned into generator
// options (crates/core-wasm generator.rs: `sets`, `length`, `maxConsecutive`, the class flags and minimums).
// Page-controlled text: unknown properties and classes are ignored, numbers are bounded.
import type { TextRules } from "./password-text.ts";

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGIT = "0123456789";
// "special" allows all ASCII punctuation; the generator's own subset is valid for it and easier to type.
const SPECIAL = "!@#$%^&*";
const CLASSES: Record<string, string> = {
  upper: UPPER,
  lower: LOWER,
  digit: DIGIT,
  special: SPECIAL,
  "ascii-printable": UPPER + LOWER + DIGIT + SPECIAL,
  unicode: UPPER + LOWER + DIGIT + SPECIAL,
};

export interface PasswordConstraints {
  rules?: string;
  minLength?: number;
  maxLength?: number;
  /** What the page's own words ask for (password-text.ts). */
  text?: TextRules;
}

/** The generator's own classes, raised to what the page's words ask for (used when there are no `sets`). */
interface ClassOptions {
  numbers?: boolean;
  minNumber?: number;
  uppercase?: boolean;
  minUppercase?: number;
  lowercase?: boolean;
  minLowercase?: number;
  special?: boolean;
  minSpecial?: number;
}

export interface RuleOptions extends ClassOptions {
  length: number;
  sets?: { chars: string; min: number }[];
  maxConsecutive?: number;
}

/** The characters a `required:` / `allowed:` value names: class names and `[...]` custom classes. */
function classChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; ) {
    const c = value.charAt(i);
    if (c === "[") {
      // `]` right after `[` is a member, not the end (as in the proposal's grammar).
      const end = value.indexOf("]", i + 2);
      out += value.slice(i + 1, end < 0 ? value.length : end);
      i = end < 0 ? value.length : end + 1;
    } else if (c === "," || c === " " || c === "\t") {
      i++;
    } else {
      const m = /^[\w-]+/.exec(value.slice(i));
      if (!m) {
        i++;
        continue;
      }
      out += CLASSES[m[0].toLowerCase()] ?? "";
      i += m[0].length;
    }
  }
  return [...new Set(out)].filter((ch) => ch >= "!" && ch <= "~").join("");
}

const count = (v: string) => (/^\s*\d{1,4}\s*$/.test(v) ? Number(v) : undefined);

interface RuleState {
  required: string[];
  allowed: string;
  min: number;
  max: number;
  maxConsecutive: number | undefined;
}

function applyRule(st: RuleState, name: string, value: string): void {
  switch (name) {
    case "required": {
      const chars = classChars(value);
      if (chars) st.required.push(chars);
      break;
    }
    case "allowed":
      st.allowed += classChars(value);
      break;
    case "minlength":
      st.min = Math.max(st.min, count(value) ?? 0);
      break;
    case "maxlength":
      st.max = Math.min(st.max, count(value) ?? Infinity);
      break;
    case "max-consecutive":
      st.maxConsecutive = count(value) || undefined;
      break;
  }
}

const hasConstraints = (st: RuleState, hasSets: boolean): boolean =>
  hasSets || Boolean(st.maxConsecutive) || st.min > 0 || st.max < Infinity;

/** A class the page's words ask for is switched on with at least that many characters; "letters" count as lower case. */
function classOptions(t: TextRules): ClassOptions {
  const out: ClassOptions = {};
  const lower = Math.max(t.lower ?? 0, t.letter ?? 0);
  if (t.digit) Object.assign(out, { numbers: true, minNumber: t.digit });
  if (t.upper) Object.assign(out, { uppercase: true, minUppercase: t.upper });
  if (lower) Object.assign(out, { lowercase: true, minLowercase: lower });
  if (t.special === "required") Object.assign(out, { special: true, minSpecial: 1 });
  if (t.special === "refused") out.special = false;
  return out;
}

/** The field limits and the page's words, then each `passwordrules` line on top. */
function ruleState(c: PasswordConstraints, t: TextRules): RuleState {
  const min = Math.max(c.minLength ?? 0, t.minLength ?? 0);
  const st: RuleState = { required: [], allowed: "", min, max: Math.min(c.maxLength ?? Infinity, t.maxLength ?? Infinity), maxConsecutive: undefined };
  for (const part of (c.rules ?? "").split(";")) {
    const at = part.indexOf(":");
    if (at >= 0) applyRule(st, part.slice(0, at).trim().toLowerCase(), part.slice(at + 1));
  }
  return st;
}

/**
 * Options for a password of about `length` characters that the site accepts; undefined when the page sets no
 * constraint (the user's own settings apply unchanged).
 */
export function ruleOptions(c: PasswordConstraints, length: number): RuleOptions | undefined {
  const t = c.text ?? {};
  const st = ruleState(c, t);
  // A set per required line, then the allowed ones (shortcut: at most 16, the generator's cap; real rules have two to four).
  const sets = st.required.map((chars) => ({ chars, min: 1 }));
  if (st.allowed) sets.push({ chars: st.allowed, min: 0 });
  // A machine-readable `passwordrules` outranks the page's words: its classes are exact.
  const classes = sets.length ? {} : classOptions(t);
  if (!hasConstraints(st, sets.length > 0) && !Object.keys(classes).length) return undefined;
  const out: RuleOptions = { length: Math.max(1, Math.min(Math.max(length, st.min), st.max, 128)), ...classes };
  if (sets.length) out.sets = sets.slice(0, 16);
  if (st.maxConsecutive) out.maxConsecutive = st.maxConsecutive;
  return out;
}

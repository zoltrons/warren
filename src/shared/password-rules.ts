// A site's `passwordrules` attribute (WHATWG proposal, https://github.com/whatwg/html/issues/3518), plus the password
// fields' minlength/maxlength, turned into generator options (crates/core-wasm generator.rs: `sets`, `length`,
// `maxConsecutive`). Page-controlled text: unknown properties and classes are ignored, numbers are bounded.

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
}

export interface RuleOptions {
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

/**
 * Options for a password of about `length` characters that the site accepts; undefined when the page sets no
 * constraint (the user's own settings apply unchanged).
 */
export function ruleOptions(c: PasswordConstraints, length: number): RuleOptions | undefined {
  const st: RuleState = { required: [], allowed: "", min: c.minLength ?? 0, max: c.maxLength ?? Infinity, maxConsecutive: undefined };
  for (const part of (c.rules ?? "").split(";")) {
    const at = part.indexOf(":");
    if (at >= 0) applyRule(st, part.slice(0, at).trim().toLowerCase(), part.slice(at + 1));
  }
  // A set per required line, then the allowed ones (shortcut: at most 16, the generator's cap; real rules have two to four).
  const sets = st.required.map((chars) => ({ chars, min: 1 }));
  if (st.allowed) sets.push({ chars: st.allowed, min: 0 });
  if (!hasConstraints(st, sets.length > 0)) return undefined;
  const out: RuleOptions = { length: Math.max(1, Math.min(Math.max(length, st.min), st.max, 128)) };
  if (sets.length) out.sets = sets.slice(0, 16);
  if (st.maxConsecutive) out.maxConsecutive = st.maxConsecutive;
  return out;
}

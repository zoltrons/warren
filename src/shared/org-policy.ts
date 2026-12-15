// Organization policies parsed from /api/sync (Bitwarden PolicyType semantics).
// Owners (type 0) and Admins (type 1) are exempt from the vault timeout policy only; the generator policy binds every role
// (Bitwarden clients since PM-7345).
import { asString, ci } from "./validate.ts";

export interface GeneratorPolicy {
  minLength?: number;
  minNumbers?: number;
  minSpecial?: number;
  useUpper?: boolean;
  useLower?: boolean;
  useNumbers?: boolean;
  useSpecial?: boolean;
  minNumberWords?: number;
  capitalize?: boolean;
  includeNumber?: boolean;
  /** `overridePasswordType`: the organization fixes password or passphrase. */
  overrideType?: "password" | "passphrase";
}

export interface OrgPolicy {
  generator?: GeneratorPolicy;
  maxTimeoutMinutes?: number;
  timeoutAction?: "lock" | "logout";
}

const posInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const nonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

function maxOpt(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

const GEN_NUM_KEYS: ["minLength" | "minNumbers" | "minSpecial" | "minNumberWords", (v: unknown) => number | undefined][] = [
  ["minLength", posInt],
  ["minNumbers", nonNegInt],
  ["minSpecial", nonNegInt],
  ["minNumberWords", posInt],
];
const GEN_BOOL_KEYS = ["useUpper", "useLower", "useNumbers", "useSpecial", "capitalize", "includeNumber"] as const;

function mergeGeneratorPolicy(cur: GeneratorPolicy, data: unknown): GeneratorPolicy {
  const next: GeneratorPolicy = { ...cur };
  for (const [k, parse] of GEN_NUM_KEYS) {
    const merged = maxOpt(next[k], parse(ci(data, k)));
    if (merged !== undefined) next[k] = merged;
  }
  for (const k of GEN_BOOL_KEYS) if (ci(data, k) === true) next[k] = true;
  const override = ci(data, "overridePasswordType");
  // Two organizations disagreeing: a passphrase wins, as in Bitwarden's combined policy.
  if (override === "passphrase" || (override === "password" && next.overrideType !== "passphrase")) next.overrideType = override;
  return next;
}

function mergeTimeoutPolicy(out: OrgPolicy, data: unknown): void {
  const mins = nonNegInt(ci(data, "minutes"));
  if (mins !== undefined) out.maxTimeoutMinutes = out.maxTimeoutMinutes === undefined ? mins : Math.min(out.maxTimeoutMinutes, mins);
  const action = ci(data, "action");
  if (action === "logOut" || action === "logout") out.timeoutAction = "logout";
  else if (action === "lock" && !out.timeoutAction) out.timeoutAction = "lock";
}

/** Merges active non-exempt organization policies into the strictest combined client policy. */
export function extractOrgPolicy(policies: unknown[], orgs: { id: string; type?: unknown }[]): OrgPolicy | undefined {
  const exempt = new Set(orgs.filter((o) => o.type === 0 || o.type === 1).map((o) => o.id));
  const out: OrgPolicy = {};
  for (const p of policies) {
    if (ci(p, "enabled") !== true) continue;
    const type = ci(p, "type");
    const data = ci(p, "data");
    if (type === 2) out.generator = mergeGeneratorPolicy(out.generator ?? {}, data);
    else if (type === 9 && !exempt.has(asString(ci(p, "organizationId")))) mergeTimeoutPolicy(out, data);
  }
  return Object.keys(out).length ? out : undefined;
}

// Keys match crates/core-wasm/src/generator.rs (plural `numbers`, `uppercase`, `lowercase`, `special`) and their minimums.
const PASSWORD_FLAGS: [keyof GeneratorPolicy, string, string][] = [
  ["useUpper", "uppercase", "minUppercase"],
  ["useLower", "lowercase", "minLowercase"],
  ["useNumbers", "numbers", "minNumber"],
  ["useSpecial", "special", "minSpecial"],
];

function enforcePassphrase(out: Record<string, unknown>, policy: GeneratorPolicy): Record<string, unknown> {
  if (policy.minNumberWords) out.numWords = Math.max(Number(out.numWords) || 6, policy.minNumberWords);
  if (policy.capitalize) out.capitalize = true;
  if (policy.includeNumber) out.includeNumber = true;
  return out;
}

const SKIP_POLICY_TYPES = new Set(["username", "pin"]);

function applyMinCount(out: Record<string, unknown>, flag: string, minKey: string, min: number | undefined): void {
  if (!min) return;
  out[flag] = true;
  out[minKey] = Math.max(Number(out[minKey]) || 0, min);
}

/**
 * The options with the policy's fixed type. A site's own classes (`sets`) win over the flags in the core, so a policy
 * that requires classes drops them.
 */
function policyBase(options: Record<string, unknown>, policy: GeneratorPolicy): Record<string, unknown> {
  const classes = PASSWORD_FLAGS.some(([pk]) => policy[pk] === true) || Boolean(policy.minNumbers || policy.minSpecial);
  const base = classes ? Object.fromEntries(Object.entries(options).filter(([k]) => k !== "sets")) : options;
  return { ...base, ...(policy.overrideType ? { type: policy.overrideType } : {}) };
}

/** Tightens generator options so generated passwords/passphrases always satisfy the active organization policy. */
export function enforceGeneratorPolicy(
  options: Record<string, unknown>,
  policy: GeneratorPolicy | undefined,
): Record<string, unknown> {
  if (!policy || (typeof options.type === "string" && SKIP_POLICY_TYPES.has(options.type))) return options;
  const out = policyBase(options, policy);
  if (out.type === "passphrase") return enforcePassphrase(out, policy);
  if (policy.minLength) out.length = Math.max(Number(out.length) || 14, policy.minLength);
  // A required class also needs one character at least: a flag alone lets other minimums fill every position.
  for (const [pk, flag, min] of PASSWORD_FLAGS) if (policy[pk] === true) applyMinCount(out, flag, min, 1);
  applyMinCount(out, "numbers", "minNumber", policy.minNumbers);
  applyMinCount(out, "special", "minSpecial", policy.minSpecial);
  return out;
}

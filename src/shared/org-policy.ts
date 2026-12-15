// Organization policies parsed from /api/sync (Bitwarden PolicyType semantics).
// Owners (type 0) and Admins (type 1) of an organization are exempt from its policies, matching Vaultwarden/Bitwarden.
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
    if (ci(p, "enabled") !== true || exempt.has(asString(ci(p, "organizationId")))) continue;
    const type = ci(p, "type");
    const data = ci(p, "data");
    if (type === 2) out.generator = mergeGeneratorPolicy(out.generator ?? {}, data);
    else if (type === 9) mergeTimeoutPolicy(out, data);
  }
  return Object.keys(out).length ? out : undefined;
}

// Keys match crates/core-wasm/src/generator.rs (plural `numbers`, `uppercase`, `lowercase`, `special`).
const PASSWORD_FLAGS: [keyof GeneratorPolicy, string][] = [
  ["useUpper", "uppercase"],
  ["useLower", "lowercase"],
  ["useNumbers", "numbers"],
  ["useSpecial", "special"],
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

/** Tightens generator options so generated passwords/passphrases always satisfy the active organization policy. */
export function enforceGeneratorPolicy(
  options: Record<string, unknown>,
  policy: GeneratorPolicy | undefined,
): Record<string, unknown> {
  if (!policy || (typeof options.type === "string" && SKIP_POLICY_TYPES.has(options.type))) return options;
  const out: Record<string, unknown> = { ...options };
  if (out.type === "passphrase") return enforcePassphrase(out, policy);
  if (policy.minLength) out.length = Math.max(Number(out.length) || 14, policy.minLength);
  for (const [pk, ok] of PASSWORD_FLAGS) if (policy[pk] === true) out[ok] = true;
  applyMinCount(out, "numbers", "minNumber", policy.minNumbers);
  applyMinCount(out, "special", "minSpecial", policy.minSpecial);
  return out;
}

// One number for the security report: 100 when no login has an open finding, lower by how bad each finding is.

/** The ids each report finding lists. */
export interface Findings { exposed: string[]; sites: string[]; reused: string[]; weak: string[]; insecure: string[]; noTotp: string[] }

// What a finding costs one login, out of 1: a known leaked password is the whole login lost, a missing second step
// only makes a leak worse.
const COST: Record<keyof Findings, number> = { exposed: 1, sites: 0.7, reused: 0.6, weak: 0.6, insecure: 0.3, noTotp: 0.15 };

const KEYS = ["exposed", "sites", "reused", "weak", "insecure", "noTotp"] as const;

/** 0..100 over `logins` logins; a login's findings add up to at most 1. Null when there is nothing to score. */
export function securityScore(logins: number, f: Findings): number | null {
  if (logins <= 0) return null;
  const cost = new Map<string, number>();
  for (const key of KEYS) {
    for (const id of new Set(f[key])) cost.set(id, Math.min(1, (cost.get(id) ?? 0) + COST[key]));
  }
  const lost = [...cost.values()].reduce((a, b) => a + b, 0);
  return Math.max(0, Math.round(100 * (1 - lost / logins)));
}

/** 0 poor, 1 fair, 2 good, 3 excellent. */
export const scoreLevel = (score: number): 0 | 1 | 2 | 3 => {
  if (score >= 90) return 3;
  if (score >= 75) return 2;
  return score >= 50 ? 1 : 0;
};

// Background checks that end in an in-app notice (notices.ts), run from the push alarm while the vault is unlocked:
//   - an emergency access request against this account (a trusted contact started recovery): every 6 hours, own server;
//   - passwords that turned up in a data breach: weekly, only with Settings → "Watch for leaked passwords" on. Same
//     k-anonymity check as the security report: only 5-hex SHA-1 prefixes leave the device, matched in the crypto worker.
// A notice names only what is new since the last check, so a known leak is not announced every week.
import type { Grant } from "../transport/emergency.ts";
import { fetchRange } from "../shared/pwned-range.ts";
import type { BreachResults, SecurityReport } from "../shared/types.ts";
import { emailBreaches } from "../transport/vault.ts";
import { auth } from "./account.ts";
import { coreCall } from "./core.ts";
import { emergencyList } from "./emergency.ts";
import { msg } from "./errors.ts";
import { lockEpoch } from "./lock.ts";
import { addNotice } from "./notices.ts";
import { readPrivate, updatePrivate, type WatchState } from "./private.ts";
import { getSettings } from "./store.ts";
import { ensureLoaded, isUnlocked } from "./vault.ts";

const HOUR = 3_600_000;
export const EMERGENCY_EVERY = 6 * HOUR;
export const LEAK_EVERY = 7 * 24 * HOUR;
/** A failed check (offline, HIBP down) tries again in an hour, not at every one-minute alarm. */
const RETRY = HOUR;
const PARALLEL = 4;

/** Requests waiting on this account (status 3, recovery initiated), keyed so a new request after a rejected one counts again. */
const grantKey = (g: Grant) => `${g.id}:${g.recoveryInitiatedDate ?? ""}`;

export function emergencyNews(trusted: readonly Grant[], seen: readonly string[]): { keys: string[]; fresh: Grant[] } {
  const asking = trusted.filter((g) => g.status === 3);
  return { keys: asking.map(grantKey), fresh: asking.filter((g) => !seen.includes(grantKey(g))) };
}

/** Exposed item ids that were not exposed at the last check. */
export function leakNews(before: readonly string[], now: readonly string[]): string[] {
  const seen = new Set(before); // up to MAX_EXPOSED ids each: includes() per id would be quadratic
  return now.filter((id) => !seen.has(id));
}

async function checkEmergency(epoch: number): Promise<void> {
  const { trusted } = await emergencyList().catch(async (e: unknown) => {
    if (epoch === lockEpoch()) await updatePrivate((d) => (d.watch.emergencyAt = Date.now() - EMERGENCY_EVERY + RETRY)).catch(() => undefined);
    throw e;
  });
  if (epoch !== lockEpoch()) return;
  const { keys, fresh } = emergencyNews(trusted, (await readPrivate()).watch.seen);
  await updatePrivate((d) => ((d.watch.emergencyAt = Date.now()), (d.watch.seen = keys)));
  for (const g of fresh) {
    const who = g.email || g.name || "?";
    await addNotice({ kind: "emergency", who, waitDays: g.waitTimeDays }, { title: msg("noticeEmergencyTitle"), message: msg("noticeEmergencyBody", who, String(g.waitTimeDays)) });
  }
}

async function exposedIds(prefixes: string[]): Promise<string[]> {
  const queue = [...prefixes];
  const found: string[] = [];
  const worker = async () => {
    for (let p = queue.pop(); p !== undefined; p = queue.pop()) {
      const hits = await coreCall<{ id: string }[]>({ op: "exposedRange", prefix: p, body: await fetchRange(p) });
      found.push(...hits.map((x) => x.id));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return found;
}

async function checkLeaks(epoch: number): Promise<void> {
  try {
    await ensureLoaded();
    const { prefixes } = await coreCall<SecurityReport>({ op: "securityReport" });
    const exposed = await exposedIds(prefixes);
    if (epoch !== lockEpoch()) return;
    const fresh = leakNews((await readPrivate()).watch.exposed, exposed);
    await updatePrivate((d) => ((d.watch.leakAt = Date.now()), (d.watch.exposed = exposed)));
    if (fresh.length) await addNotice({ kind: "exposed", itemIds: fresh }, { title: msg("noticeExposedTitle"), message: msg("noticeExposedBody", String(fresh.length)) });
  } catch {
    if (epoch === lockEpoch()) await updatePrivate((d) => (d.watch.leakAt = Date.now() - LEAK_EVERY + RETRY)).catch(() => undefined);
  }
}

/** Which checks are due. The breach check never runs with the setting off: only then do prefixes leave the device. */
export const dueChecks = (watch: WatchState, now: number, leakWatch: boolean): { emergency: boolean; leaks: boolean } => ({
  emergency: now - watch.emergencyAt > EMERGENCY_EVERY,
  leaks: leakWatch && now - watch.leakAt > LEAK_EVERY,
});

let running = false;

/** Runs whichever check is due. Cheap when none is: the private record is cached for the unlock. */
export async function runWatch(): Promise<void> {
  if (running || !(await isUnlocked())) return;
  running = true;
  try {
    const epoch = lockEpoch();
    const { watch } = await readPrivate();
    const due = dueChecks(watch, Date.now(), (await getSettings()).leakWatch);
    if (due.emergency) await checkEmergency(epoch).catch(() => undefined);
    if (due.leaks) await checkLeaks(epoch);
  } finally {
    running = false;
  }
}

const MAX_BREACH_EMAILS = 40;

/**
 * Asks the user's own server (which asks HIBP) about each address, one at a time; stops when the server has no key or
 * throttles. Past MAX_BREACH_EMAILS the answer is `stopped`, so the report never calls unchecked addresses clean.
 */
export async function breachEmails(emails: string[]): Promise<BreachResults> {
  const { base, token } = await auth();
  const results: BreachResults["results"] = [];
  const unique = [...new Set(emails)];
  for (const email of unique.slice(0, MAX_BREACH_EMAILS)) {
    try {
      const r = await emailBreaches(base, token, email);
      if (r.status === "unconfigured") return { unconfigured: true, results: [] };
      if (r.status === "found") results.push({ email, names: r.names });
    } catch {
      return { results, stopped: true };
    }
  }
  return unique.length > MAX_BREACH_EMAILS ? { results, stopped: true } : { results };
}

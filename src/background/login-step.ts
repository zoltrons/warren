// Tracks which login account was chosen or entered on an earlier step of a multi-step sign-in
// (e.g. email -> password -> OTP) so follow-up steps narrow to that account instead of listing every match.
import type { VaultItem } from "../shared/messages.ts";
import { lockEpoch } from "./lock.ts";
import { publicSuffixes } from "./passkey-rp.ts";
import { getTabState, setTabState } from "./store.ts";

export interface LoginStep {
  url: string;
  itemId?: string;
  username?: string;
  at: number;
}

const STEP_TTL_MS = 5 * 60_000;

/** Same origin, or same registrable domain (eTLD+1) on the same scheme and port. */
export async function sameSite(a: URL, b: URL): Promise<boolean> {
  if (a.origin === b.origin) return true;
  if (a.protocol !== b.protocol || a.port !== b.port) return false;
  const psl = await Promise.resolve().then(publicSuffixes).catch(() => undefined);
  if (!psl) return false;
  const base = psl.baseDomain(a.hostname);
  return base === psl.baseDomain(b.hostname) && !psl.isPublicSuffix(base);
}

async function sameStepSite(a: string, b: string): Promise<boolean> {
  const ua = URL.parse(a);
  const ub = URL.parse(b);
  return Boolean(ua && ub && (await sameSite(ua, ub)));
}

const isFresh = (step: LoginStep | undefined): step is LoginStep =>
  step !== undefined && Date.now() - step.at < STEP_TTL_MS;

/** Remembers the vault login just filled in this tab for follow-up password / OTP steps. */
export async function rememberLoginStep(tabId: number, url: string, itemId: string, username: string | undefined, epoch: number): Promise<void> {
  const clean = username?.trim() ?? "";
  const prev = !clean ? await getTabState("step", tabId) : undefined;
  if (epoch !== lockEpoch()) return;
  const kept = !clean && prev?.itemId === itemId ? prev.username : undefined;
  const user = clean || kept;
  await setTabState("step", tabId, { url, itemId, ...(user ? { username: user } : {}), at: Date.now() });
}

/** Remembers the account name submitted on an earlier step, keeping an exact itemId when the username still matches. */
export async function rememberTypedIdentifier(tabId: number, url: string, username: string): Promise<void> {
  const clean = username.trim();
  if (!clean) return;
  const prev = await getTabState("step", tabId);
  const keepId = isFresh(prev) && prev.itemId && prev.username?.toLowerCase() === clean.toLowerCase() && (await sameStepSite(prev.url, url));
  await setTabState("step", tabId, { url, username: clean, ...(keepId ? { itemId: prev.itemId } : {}), at: Date.now() });
}

/** Narrows `matched` to the login selected in an earlier step on this tab/site; falls back to all matches if none fit. */
export async function narrowForStep(tabId: number, url: string, matched: VaultItem[]): Promise<VaultItem[]> {
  if (matched.length <= 1) return matched;
  const step = await getTabState("step", tabId);
  if (!isFresh(step) || !(await sameStepSite(step.url, url))) return matched;
  if (step.itemId) {
    const byId = matched.filter((m) => m.id === step.itemId);
    if (byId.length) return byId;
  }
  if (step.username) {
    const want = step.username.toLowerCase();
    const byUser = matched.filter((m) => m.sub.toLowerCase() === want);
    if (byUser.length) return byUser;
  }
  return matched;
}

// Lock state and auto-lock (alarms + idle), and the two counters that let a lock or an account change win over
// work already in flight.
import { httpUrl } from "../shared/url.ts";
import { coreShutdown } from "./core.ts";
import { UserError, msg } from "./errors.ts";
import { revokeReprompts } from "./reprompt.ts";
import { clearPendingSaves, getLocal, getSession, getSettings, updateSession } from "./store.ts";

export const AUTOLOCK_ALARM = "autolock";

/**
 * The inline menu and the save bar are extension frames inside web pages, showing decrypted item names
 * and usernames. Locking must tear them down, or a page could keep them on screen after the lock.
 * Sent, not awaited: a page that never yields never answers, and a logout still has the account to wipe.
 */
async function closeInPageUi(): Promise<void> {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  for (const t of tabs) {
    if (t.id === undefined || !httpUrl(t)) continue;
    void chrome.tabs.sendMessage(t.id, { type: "inlineClose" }).catch(() => undefined);
    void chrome.tabs.sendMessage(t.id, { type: "barHide" }).catch(() => undefined);
  }
}

/**
 * Bumped by every lock (a login and a logout lock too). Work that holds or uses vault secrets (an unlock, a fill, a
 * save bar, a re-prompt grant, the worker's copy of the vault) takes it before its first await and calls
 * assertEpoch right before each write or send, with no await in between: one a lock overtook never completes.
 */
let epoch = 0;
/**
 * Bumped when the account or the server changes (a login stores its account, a logout). Server credentials and
 * caches outlive a lock but not their account: a refresh, the push hub and an SSO callback check this one.
 */
let owner = 0;

export const lockEpoch = (): number => epoch;
export const ownerEpoch = (): number => owner;
/** Another account (or none) from here on: whatever began for the one before is stale. */
export const newOwner = (): number => ++owner;

export function assertEpoch(e: number): void {
  if (e !== epoch) throw new UserError("sessionExpired", msg("errTheVaultWasLockedMeanwhile"));
}

/** Every owner in `taken` must still be the current one. */
export function assertOwner(...taken: number[]): void {
  if (taken.some((o) => o !== owner)) throw new UserError("sessionExpired", msg("errTheAccountChangedMeanwhilePlease"));
}

const lockHooks: (() => void)[] = [];
/** Registers a synchronous cache-clearing hook invoked immediately on every `lockNow()`. */
export function onLock(fn: () => void): void {
  lockHooks.push(fn);
}

/** Resolves to the epoch this lock started: a login that begins with a lock owns that one, not a later lock's. */
export async function lockNow(): Promise<number> {
  // First and synchronous: a re-prompt grant must survive no lock, even one that fails halfway.
  const mine = ++epoch;
  revokeReprompts();
  for (const fn of lockHooks) fn();
  // Every step runs even when one before it fails: the keys must die whatever happens to the bookkeeping.
  const steps = await Promise.allSettled([
    updateSession({ unlocked: false, unlockedUntil: undefined, pending: undefined, picker: undefined }),
    clearPendingSaves(),
    chrome.alarms.clear(AUTOLOCK_ALARM),
    coreShutdown(),
  ]);
  await closeInPageUi();
  const failed = steps.find((s) => s.status === "rejected");
  if (failed) throw failed.reason;
  return mine;
}

/** Called on unlock and on every popup interaction while unlocked. `e`: the epoch the unlock or request began in. */
export async function touchAutoLock(e = epoch): Promise<void> {
  const [{ autoLockMinutes }, policy] = await Promise.all([getSettings(), getLocal("orgPolicy")]);
  // A lock that came meanwhile cleared the timer: a vault that is not open gets none back.
  if (e !== epoch) return;
  const cap = policy?.maxTimeoutMinutes;
  let effective = autoLockMinutes;
  if (cap !== undefined) effective = effective < 0 ? cap : Math.min(effective, cap);
  if (effective < 0) {
    // "On browser restart": storage.session and the offscreen document die with the browser.
    await Promise.all([chrome.alarms.clear(AUTOLOCK_ALARM), updateSession({ unlockedUntil: undefined })]);
    return;
  }
  await lockIn(effective);
}

/** Both sent in the caller's tick, so a lock after its epoch check clears them again. */
function lockIn(effective: number): Promise<unknown> {
  const minutes = Math.max(effective, 0.5);
  return Promise.all([updateSession({ unlockedUntil: Date.now() + minutes * 60_000 }), chrome.alarms.create(AUTOLOCK_ALARM, { delayInMinutes: minutes })]);
}

/** After a sync: a policy it made stricter brings the lock closer. Never further: someone else's edit is no activity here. */
export async function tightenAutoLock(e: number): Promise<void> {
  const [policy, { unlockedUntil }] = await Promise.all([getLocal("orgPolicy"), getSession()]);
  const cap = policy?.maxTimeoutMinutes;
  if (cap === undefined || e !== epoch) return;
  if (unlockedUntil === undefined || unlockedUntil > Date.now() + Math.max(cap, 0.5) * 60_000) await lockIn(cap);
}

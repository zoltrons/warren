// Copies from the offscreen document and the timed clear of what Warren copied.
import { CLEAR_CLIPBOARD_MS } from "../shared/constants.ts";
import { clipboardDigest } from "../shared/digest.ts";
import { coreAlive, coreCall, coreCalls, coreInflight } from "./core.ts";
import { getSession, getSettings, updateSession } from "./store.ts";

export const CLIPBOARD_ALARM = "clipboard";

/** Arms the clipboard clear according to the user's "Clear clipboard" setting (never = cancel). */
export async function scheduleClipboardClear(hash: string): Promise<void> {
  const { clearClipboardDelay } = await getSettings();
  const ms = CLEAR_CLIPBOARD_MS[clearClipboardDelay];
  if (!ms) {
    await chrome.alarms.clear(CLIPBOARD_ALARM);
    return;
  }
  await updateSession({ clipboardHash: hash });
  await chrome.alarms.create(CLIPBOARD_ALARM, { delayInMinutes: ms / 60_000 });
}

/** Puts `text` on the clipboard from the offscreen document and arms the clear only if that worked. */
export async function copyToClipboard(text: string): Promise<boolean> {
  const ok = await coreCall<boolean>({ op: "writeClipboard", text });
  // A failed write must not arm the clear: it would wipe whatever the user has on the clipboard.
  if (ok) await scheduleClipboardClear(await clipboardDigest(text));
  return ok;
}

export async function clearClipboard(): Promise<void> {
  // Close the document only if this call opened it: an open one may hold a pending 2FA key or an unlock in progress.
  const wasAlive = await coreAlive();
  // Only what we copied: something the user copied since stays. Without a hash (session gone) it clears as before.
  const { clipboardHash } = await getSession();
  const clearing = coreCall({ op: "clearClipboard", ...(clipboardHash ? { hash: clipboardHash } : {}) });
  const mine = coreCalls; // taken as the request starts: any call after it is someone else's
  await clearing;
  const s = await updateSession({ clipboardHash: undefined });
  // An unlock or login uses the document too, whether it began before this call (while the document was still being
  // created), during it, or already finished (keys held, a pending login): then it stays.
  const shared = coreInflight > 0 || coreCalls !== mine || s.unlocked || !!s.pending || !!s.deviceLogin;
  if (!wasAlive && !shared) await chrome.offscreen.closeDocument().catch(() => undefined);
}

// Service-worker side of the offscreen crypto host.
import { type CoreRequest, OFFSCREEN_TARGET } from "../shared/messages.ts";

type WireResult<T> = { ok: true; value: T } | { ok: false; error: string };

const OFFSCREEN_URL = "offscreen.html";
let creating: Promise<void> | undefined;
/** Incremented whenever the offscreen document is found missing or recreated, so caches never survive doc replacement. */
let offscreenGen = 0;

async function ensureOffscreen(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= (async () => {
    offscreenGen++;
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.CLIPBOARD],
      justification:
        "Runs the vault crypto (WebAssembly) in a dedicated worker holding the unlocked keys, and clears copied passwords from the clipboard.",
    });
  })()
    // A caller that checked before another's creation finished tries again; the document being there is success.
    .catch(async (e: unknown) => {
      if (!(await chrome.offscreen.hasDocument())) throw e;
    })
    .finally(() => (creating = undefined));
  await creating;
}

/**
 * Requests started so far, and those still running: a caller that opened the document for itself (clearClipboard)
 * closes it only if no one else used it meanwhile.
 */
export let coreCalls = 0;
export let coreInflight = 0;

/**
 * `guard` runs once the document is up, right before the request goes out, and throws to call it off: a lock
 * that closed the document meanwhile would otherwise get the request (a draft, a vault) into a new, empty worker.
 */
export async function coreCall<T>(req: CoreRequest, guard?: () => void): Promise<T> {
  coreCalls++;
  coreInflight++;
  try {
    await ensureOffscreen();
    guard?.();
    const r = await chrome.runtime.sendMessage<unknown, WireResult<T> | undefined>({ target: OFFSCREEN_TARGET, req });
    if (!r) throw new Error("offscreen document did not answer");
    if (!r.ok) throw new CoreError(r.error);
    return r.value;
  } finally {
    coreInflight--;
  }
}

export class CoreError extends Error {
  override name = "CoreError";
}

/** Drops all key material immediately: terminates the crypto worker (even mid-Argon2id) and closes the offscreen document. */
export async function coreShutdown(): Promise<void> {
  if (!(await chrome.offscreen.hasDocument())) return;
  try {
    await chrome.runtime.sendMessage({ target: OFFSCREEN_TARGET, req: { op: "lock" } });
  } finally {
    await chrome.offscreen.closeDocument().catch(() => undefined);
  }
}

export const coreGeneration = (): number => offscreenGen;

export const coreAlive = async (): Promise<boolean> => {
  const alive = await chrome.offscreen.hasDocument();
  if (!alive) offscreenGen++;
  return alive;
};

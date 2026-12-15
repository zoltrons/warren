// A key bound to this device by the operating system. Chromium encrypts cookies at rest with an OS-held key (macOS
// Keychain, Windows DPAPI with app-bound encryption, a Linux keyring when there is one), which extension storage does
// not get. So the key lives in a cookie on a reserved name that never resolves (`.invalid`, RFC 6761; httpOnly and
// secure, so no page could read it even then), and seals what must sit on disk before any vault key exists: the
// PIN-only key and 2FA remember tokens. A copied profile opens neither without the OS key. Cleared browser data takes
// the key with it: those values then read as absent (master password, a new 2FA prompt), never as an error.
import { b64u } from "../shared/url.ts";

const fromB64u = (v: string) => Uint8Array.fromBase64(v, { alphabet: "base64url" });

const COOKIE = { url: "https://warren.invalid/", name: "device-key" };
const PREFIX = "d1.";
/** Chromium caps a cookie's life at 400 days: each use pushes it out again once less than this is left. */
const RENEW_BELOW_S = 300 * 86_400;
const LIFE_S = 400 * 86_400;

/** What a value is sealed for, bound into the ciphertext so one cannot stand in for another. */
export type DevicePurpose = "pin" | "remember";

const nowS = () => Date.now() / 1000;

const setCookie = (value: string) =>
  chrome.cookies.set({ ...COOKIE, value, secure: true, httpOnly: true, sameSite: "strict", expirationDate: nowS() + LIFE_S });

function decodeKey(value: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const bytes = fromB64u(value);
    return bytes.length === 32 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** The key, or undefined when the browser has none. A failed read throws: it must never pass for "none" and be replaced. */
async function storedKey(): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const c = await chrome.cookies.get(COOKIE);
  if (!c?.value) return undefined;
  if ((c.expirationDate ?? 0) - nowS() < RENEW_BELOW_S) await setCookie(c.value).catch(() => undefined);
  return decodeKey(c.value);
}

/** One creation at a time: two first uses at once must not each make a key, the second orphaning the first's value. */
let creating: Promise<Uint8Array<ArrayBuffer>> | undefined;

function createKey(): Promise<Uint8Array<ArrayBuffer>> {
  return (creating ??= (async () => {
    const existing = await storedKey();
    if (existing) return existing;
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    // The browser may refuse (cookies blocked for every site): then nothing gets sealed with a key it would not keep.
    if (!(await setCookie(b64u(fresh)))) throw new Error("the browser did not keep the device key");
    return fresh;
  })().finally(() => (creating = undefined)));
}

const aesKey = (raw: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
const aad = (purpose: DevicePurpose) => new TextEncoder().encode(`warren device ${purpose}`);

export const isDeviceSealed = (value: string): boolean => value.startsWith(PREFIX);

/** `text` sealed with this device's key, which is made on first use. Throws when the browser will not keep one. */
export async function sealForDevice(text: string, purpose: DevicePurpose): Promise<string> {
  const raw = await createKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(purpose) }, await aesKey(raw), new TextEncoder().encode(text)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return PREFIX + b64u(out);
}

/**
 * The text `value` holds: as is for one stored before device sealing, undefined when the device key is gone or cannot
 * be read. Callers treat undefined as "not now" and never delete the value over it.
 */
export async function openForDevice(value: string, purpose: DevicePurpose): Promise<string | undefined> {
  if (!isDeviceSealed(value)) return value;
  try {
    const raw = await storedKey();
    if (!raw) return undefined;
    const bytes = fromB64u(value.slice(PREFIX.length));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: aad(purpose) }, await aesKey(raw), bytes.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    return undefined; // sealed under a device key since replaced, or the browser could not read it now
  }
}

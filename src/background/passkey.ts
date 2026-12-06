// Passkeys for websites, always on (like the official clients). The MAIN-world shim
// (passkey-page.js) + isolated relay (passkey-relay.js) are registered on every secure origin, so
// WebAuthn calls are served by Warren's window (a plain get with no matching passkey says so there and
// offers the browser, like the official clients); security-key-only requests and passkey autofill with
// nothing to offer go straight to the browser. Conditional mediation (passkey autofill) additionally shows
// "Sign in with a passkey" in the inline menu while the website is waiting for an assertion; picking it
// signs in directly when one passkey matches (see openConditional).
// Crypto runs in the worker (offscreen/fido2.ts); credentials are stored as Bitwarden's
// `login.fido2Credentials[]`, so they round-trip through the SDK model and sync with the official apps.
import { ci } from "../shared/validate.ts";
import {
  type PasskeyCall,
  type PasskeyCandidate,
  type PasskeyPrompt,
  type PasskeyResult,
  parsePasskeyCall,
  type VaultItem,
} from "../shared/messages.ts";
import { UserError } from "./account.ts";
import { msg } from "./errors.ts";
import { ApiError, readBytes } from "../transport/http.ts";
import { coreCall } from "./core.ts";
import { assertEpoch, lockEpoch, onLock } from "./lock.ts";
import { REPROMPT_MESSAGE, repromptPending } from "./reprompt.ts";
import { getLocal, getSettings, getTabState, setTabState } from "./store.ts";
import { isBlocked } from "./private.ts";
import { ensureLoaded, isUnlocked, putCipher, requireUnlocked, sync } from "./vault.ts";
import { Psl } from "../autofill/match.ts";
import { checkRpId, checkRorRpId } from "../offscreen/fido2.ts";

/** WebAuthn's own wording for a refusal, the same for every reason. */
const NOT_ALLOWED = "The operation either timed out or was not allowed.";

/** Legacy dynamic script ids: now registered statically in manifest.json (unregistered on upgrade to avoid duplicates). */
const SCRIPT_IDS = ["warren-passkey-page", "warren-passkey-relay"];
/**
 * A conditional (passkey-autofill) request waits while the user is on the login page. Bound how long one can live;
 * background tabs stop pinging and reconnect on return (passkey-relay.ts).
 */
const CONDITIONAL_TTL_MS = 30 * 60_000;
/** WebAuthn L3 Related Origin Requests (.well-known/webauthn): bounded body, short cache, 5-label spec limit. */
const ROR_MAX_BYTES = 64 * 1024;
const ROR_TIMEOUT_MS = 3000;
const ROR_TTL_MS = 10 * 60_000;
const ROR_FAIL_TTL_MS = 60_000;
const ROR_MAX_LABELS = 5;
const ROR_MAX_CACHE = 64;

interface Pending {
  id: string;
  /** A signal ("details") never waits: it is done before a request is registered. */
  call: Exclude<PasskeyCall, { kind: "details" }>;
  origin: string;
  rpId: string;
  /** True only when `origin` was verified via `https://<rpId>/.well-known/webauthn` (Related Origin Request). */
  relatedOrigin?: boolean;
  /** The top-level origin, for a call from a frame not same-origin with its ancestors (clientDataJSON). */
  topOrigin?: string;
  tabId: number;
  frameId: number;
  /** Conditional mediation: no approval window until the user picks the inline-menu entry. */
  conditional: boolean;
  /** The vault was locked when the call came: the blocked-site list could not be read yet. */
  startedLocked: boolean;
  /** Snapshot key of matching passkeys last shown/announced to the page's inline menu (avoids redundant teardown). */
  notifiedKey: string;
  windowId?: number;
  done(r: PasskeyResult): void;
}

const candidateKey = (list: PasskeyCandidate[]) => list.map((c) => `${c.itemId}\0${c.credentialId}\0${c.userName}\0${c.name}`).join("\n");

// In memory on purpose: if the service worker dies, the relay reconnects conditional gets and falls back modal calls.
const pending = new Map<string, Pending>();
onLock(() => {
  for (const p of pending.values()) p.notifiedKey = "";
});
/** Rebuildable cache of parsed `.well-known/webauthn` allowed origins per RP ID (includes negative entries). */
const rorCache = new Map<string, { at: number; ttl: number; origins: Set<string> }>();
/** Deduplicates concurrent `.well-known/webauthn` fetches for the same RP ID. */
const rorInflight = new Map<string, Promise<Set<string>>>();
/** Monotonic sequence counter + per-frame map so an older async ROR validation can never abort a newer call. */
let nextCondSeq = 0;
const conditionalSeq = new Map<string, number>();

/** Passkey scripts are now declared statically in manifest.json; remove any legacy dynamic registrations on upgrade. */
export async function ensurePasskeyScripts(): Promise<void> {
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS }).catch(() => []);
  if (scripts.length) await chrome.scripting.unregisterContentScripts({ ids: SCRIPT_IDS }).catch(() => undefined);
}

const error = (name: string, message: string): PasskeyResult => ({ error: { name, message } });

/** Rebuildable cache: the service worker reads the suffix list again after it restarts. */
let psl: Promise<Psl> | undefined;

/** The suffix list shipped with the extension; a failed read is retried next time. */
export async function publicSuffixes(): Promise<Psl> {
  psl ??= fetch(chrome.runtime.getURL("psl.json")).then(async (r) => new Psl((await r.json()) as string[]));
  return psl.catch((e: unknown) => {
    psl = undefined;
    throw e;
  });
}

/**
 * Parses a `.well-known/webauthn` JSON body per WebAuthn L3 §12.4.1 (Related Origin Requests):
 * only `https:` origins count, and at most 5 distinct eTLD+1 labels (the label before the public suffix) are kept.
 */
export function parseRelatedOrigins(body: string, list: Psl): Set<string> {
  const allowed = new Set<string>();
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return allowed;
  }
  const origins = (raw as { origins?: unknown } | null)?.origins;
  // WebAuthn L3 §12.4.1: `origins` must be a sequence of strings; reject the whole document if any entry is not a string.
  if (!Array.isArray(origins) || !origins.every((x): x is string => typeof x === "string")) return allowed;
  const labels = new Set<string>();
  for (const item of origins) {
    const u = URL.parse(item);
    if (!u || u.protocol !== "https:") continue;
    const host = u.hostname.toLowerCase();
    if (!host || /^[\d.]+$/.test(host) || host.startsWith("[") || list.isPublicSuffix(host)) continue;
    const base = list.baseDomain(host);
    const label = base.split(".")[0];
    if (!label) continue;
    if (!labels.has(label)) {
      if (labels.size >= ROR_MAX_LABELS) continue;
      labels.add(label);
    }
    allowed.add(u.origin);
  }
  return allowed;
}

async function fetchRelatedOrigins(rpId: string, list: Psl): Promise<Set<string>> {
  const now = Date.now();
  const hit = rorCache.get(rpId);
  if (hit && now - hit.at < hit.ttl) return hit.origins;
  const active = rorInflight.get(rpId);
  if (active) return active;
  const run = (async (): Promise<Set<string>> => {
    const empty = new Set<string>();
    const remember = (origins: Set<string>, ttl: number) => {
      if (rorCache.size >= ROR_MAX_CACHE) rorCache.clear();
      rorCache.set(rpId, { at: Date.now(), ttl, origins });
      return origins;
    };
    try {
      // WebAuthn L3: no cookies, no redirects, no referrer, bounded body.
      const res = await fetch(`https://${rpId}/.well-known/webauthn`, {
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(ROR_TIMEOUT_MS),
      });
      // WebAuthn L3 §12.4.1: status must be 200 and MIME essence must be application/json.
      const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (res.status !== 200 || mime !== "application/json") return remember(empty, ROR_FAIL_TTL_MS);
      const bytes = await readBytes(res, ROR_MAX_BYTES);
      return remember(parseRelatedOrigins(new TextDecoder().decode(bytes), list), ROR_TTL_MS);
    } catch {
      return remember(empty, ROR_FAIL_TTL_MS);
    }
  })().finally(() => {
    if (rorInflight.get(rpId) === run) rorInflight.delete(rpId);
  });
  rorInflight.set(rpId, run);
  return run;
}

/**
 * Checked before any window opens. Accepts either a same-domain RP ID (`checkRpId`) or a WebAuthn L3
 * Related Origin Request verified via `https://<rpId>/.well-known/webauthn`. Anything else goes to the browser.
 */
async function resolveRpId(rpId: string, origin: string): Promise<{ ok: true; relatedOrigin: boolean } | { ok: false }> {
  let list: Psl;
  try {
    list = await publicSuffixes();
  } catch {
    return { ok: false };
  }
  try {
    checkRpId(rpId, origin, (d) => list.isPublicSuffix(d));
    return { ok: true, relatedOrigin: false };
  } catch {
    // Not a registrable parent: try Related Origin Requests (https only, non-public-suffix domain).
  }
  try {
    checkRorRpId(rpId, origin, (d) => list.isPublicSuffix(d));
  } catch {
    return { ok: false };
  }
  const allowed = await fetchRelatedOrigins(rpId, list);
  return allowed.has(new URL(origin).origin) ? { ok: true, relatedOrigin: true } : { ok: false };
}

/** Lets the content script refresh its inline menu (in both the request frame and any same-origin menu frame in the tab). */
const refreshMenu = (tabId: number, frameId: number, origin?: string) => {
  void chrome.tabs.sendMessage(tabId, { type: "passkeyAvailable" }, { frameId }).catch(() => undefined);
  if (!origin) return;
  void getTabState("inline", tabId)
    .then((ctx) => {
      if (ctx && ctx.frameId !== frameId && URL.parse(ctx.url)?.origin === origin)
        return chrome.tabs.sendMessage(tabId, { type: "passkeyAvailable" }, { frameId: ctx.frameId });
    })
    .catch(() => undefined);
};

/** Finds a waiting conditional passkey request for `(tabId, frameId)`, or same-origin frame in `tabId`. */
const conditionalFor = (tabId: number, frameId?: number, origin?: string) => {
  const exact = [...pending.values()].find((p) => p.conditional && p.tabId === tabId && (frameId === undefined || p.frameId === frameId));
  if (exact || !origin) return exact;
  return [...pending.values()].find((p) => p.conditional && p.tabId === tabId && p.origin === origin);
};

/** Rename signals saved per tab and RP ID in one window: a site renames an account now and then, never in a loop. */
const RENAMES_PER_WINDOW = 3;
const RENAME_WINDOW_MS = 60_000;
/** Rebuildable cache: "tabId rpId" -> the window's start and the renames taken in it. */
const renames = new Map<string, { at: number; n: number }>();

function renamedTooOften(tabId: number, rpId: string): boolean {
  const now = Date.now();
  for (const [k, w] of renames) if (now - w.at >= RENAME_WINDOW_MS) renames.delete(k);
  const key = `${tabId} ${rpId}`;
  const w = renames.get(key) ?? { at: now, n: 0 };
  renames.set(key, w);
  return ++w.n > RENAMES_PER_WINDOW;
}

/** How long after the user had Warren fill a login a site may upgrade it to a passkey without asking (conditional create). */
const UPGRADE_WINDOW_MS = 5 * 60_000;

/** A login fill the user asked for (popup, shortcut, context menu, inline menu); a page-load fill is not one. */
export const rememberFill = (tabId: number, origin: string, itemId: string) => setTabState("filled", tabId, { origin, itemId, at: Date.now() });

/**
 * Conditional create, the automatic passkey upgrade a site starts after a password sign-in: no window, no gesture. As
 * WebAuthn requires, only right after Warren mediated that sign-in: the user had it fill a login of this origin in this
 * tab, its username is the account's, and it holds no passkey yet. The passkey joins that login, once per fill, with
 * neither UP nor UV, and a notification says so. Anything else is NotAllowedError, which tells the site nothing.
 */
/** Tabs with a conditional create in flight: a second one at the same moment must not pass the `filled` check too. */
const upgrading = new Set<number>();

async function conditionalCreate(call: Extract<PasskeyCall, { kind: "create" }>, origin: string, rpId: string, tabId: number): Promise<PasskeyResult> {
  if (upgrading.has(tabId)) return error("NotAllowedError", NOT_ALLOWED);
  upgrading.add(tabId);
  try {
    return await upgrade(call, origin, rpId, tabId);
  } finally {
    upgrading.delete(tabId);
  }
}

async function upgrade(call: Extract<PasskeyCall, { kind: "create" }>, origin: string, rpId: string, tabId: number): Promise<PasskeyResult> {
  const epoch = lockEpoch();
  const refuse = error("NotAllowedError", NOT_ALLOWED);
  const o = call.options;
  if (o.userVerification === "required" || !(await isUnlocked()) || (await isBlocked(origin, true))) return refuse;
  const filled = await getTabState("filled", tabId);
  if (!filled || filled.origin !== origin || Date.now() - filled.at > UPGRADE_WINDOW_MS) return refuse;
  await setTabState("filled", tabId, undefined); // one passkey per sign-in
  await ensureLoaded();
  const item = await coreCall<VaultItem>({ op: "cipherSummary", id: filled.itemId }).catch(() => undefined);
  if (!item || item.readOnly || item.failed || item.hasPasskey || repromptPending(item)) return refuse;
  if (item.sub && item.sub.toLowerCase() !== o.user.name.toLowerCase()) return refuse;
  const p = { rpId, origin } as Pending;
  if (o.exclude.length && (await candidates(p, o.exclude)).length) return refuse;
  try {
    const r = await coreCall<{ cipher: Record<string, unknown>; response: Record<string, unknown> }>({
      op: "passkeyCreate",
      input: { origin, rpId, rpName: o.rpName, challenge: o.challenge, user: o.user, discoverable: o.discoverable, uv: false, up: false },
      itemId: filled.itemId,
    });
    await putCipher(r.cipher, () => assertEpoch(epoch));
    chrome.notifications.create({ type: "basic", iconUrl: "icons/warren-128.png", title: chrome.i18n.getMessage("passkeyUpgradedTitle"), message: chrome.i18n.getMessage("passkeyUpgradedNote", [item.name || rpId, o.user.name]) });
    return { credential: r.response };
  } catch {
    return refuse;
  }
}

export function onPasskeyPort(port: chrome.runtime.Port): void {
  const sender = port.sender;
  const origin = sender?.origin;
  // Web pages only; the origin comes from the browser, never from the page (a sandboxed frame's is "null").
  const topUrl = sender?.tab?.url && URL.parse(sender.tab.url);
  if (sender?.id !== chrome.runtime.id || !sender.tab?.id || sender.frameId === undefined || !origin?.startsWith("http") || !topUrl) {
    port.disconnect();
    return;
  }
  const tabId = sender.tab.id;
  const frameId = sender.frameId;
  let called = false;
  let mine: Pending | undefined;
  let closed = false;
  let aborted = false; // may arrive before handle() has registered `mine`
  // By identity, not by id: a newer conditional call may have taken over this request's id (and window).
  const drop = () => {
    if (mine && pending.get(mine.id) === mine) mine.done({ fallback: true });
  };

  port.onDisconnect.addListener(() => {
    closed = true;
    drop();
  });

  port.onMessage.addListener((msg: unknown) => {
    const m = msg as { ping?: unknown; abort?: unknown } | null;
    if (m?.ping) return; // keep-alive while the user decides
    // The page aborted the call (AbortSignal) or the browser answered it first.
    if (m?.abort) return (aborted = true), drop();
    if (called) return; // one call per port
    called = true;
    let call: PasskeyCall;
    try {
      call = parsePasskeyCall(m);
    } catch {
      port.disconnect();
      return;
    }
    // A frame's ancestors end at the tab's own origin (the browser's word for it); the top frame has none.
    const ancestors = call.kind === "details" ? [] : (call.ancestors ?? []);
    if (frameId === 0 ? ancestors.length : ancestors.at(-1) !== topUrl.origin) return port.disconnect();
    // WebAuthn's crossOrigin: not same-origin with every ancestor. Then clientDataJSON names the top origin.
    const topOrigin = ancestors.some((a) => a !== origin) ? topUrl.origin : undefined;
    void handle(call, origin, topOrigin);
  });

  async function handle(call: PasskeyCall, origin: string, topOrigin: string | undefined): Promise<void> {
    const conditional = call.kind === "get" && call.conditional;
    const condKey = conditional ? `${tabId}:${frameId}` : undefined;
    const seq = condKey ? ++nextCondSeq : 0;
    if (condKey) conditionalSeq.set(condKey, seq);
    const clearSeq = () => {
      if (condKey && conditionalSeq.get(condKey) === seq) conditionalSeq.delete(condKey);
    };
    const bail = (r: PasskeyResult) => {
      clearSeq();
      if (!closed) {
        try {
          port.postMessage(r);
        } catch {
          // page went away
        }
      }
    };
    if (!(await getLocal("account"))) return bail({ fallback: true });
    const rpId = (call.options.rpId || new URL(origin).hostname).toLowerCase();
    const rp = await resolveRpId(rpId, origin);
    if (!rp.ok) return bail({ fallback: true });
    if (condKey && conditionalSeq.get(condKey) !== seq)
      return bail(error("AbortError", "This passkey request was replaced by a newer one"));
    const relatedOrigin = rp.relatedOrigin || undefined;
    if (call.kind === "details") {
      // Signal API, no window and no answer the page reads: only an unlocked vault learns the new name. A page calling
      // it in a loop must not turn every call into a server save (and a sync on every device).
      if (renamedTooOften(tabId, rpId)) return void (closed || port.postMessage({ fallback: true }));
      if (await isUnlocked()) {
        const epoch = lockEpoch();
        await ensureLoaded();
        const items = await coreCall<Record<string, unknown>[]>({
          op: "passkeyDetails",
          rpId,
          origin,
          userHandle: call.options.user.id,
          name: call.options.user.name,
          displayName: call.options.user.displayName,
          ...(relatedOrigin ? { relatedOrigin } : {}),
        }).catch(() => []);
        for (const item of items) await putCipher(item, () => assertEpoch(epoch)).catch(() => undefined);
      }
      if (!closed) port.postMessage({ fallback: true });
      return;
    }
    if (call.kind === "create" && call.conditional) {
      // WebAuthn: a conditional create from a cross-origin frame is NotAllowedError.
      const r = topOrigin || relatedOrigin ? error("NotAllowedError", NOT_ALLOWED) : await conditionalCreate(call, origin, rpId, tabId);
      if (!closed) port.postMessage(r);
      return;
    }
    // Only modal calls open a window on their own, so only they are limited: one per tab, like the
    // browser, so a page cannot pile up windows by calling in a loop. Checked on the pending entry, not
    // its window (whose id only exists once windows.create resolves). A conditional call opens nothing
    // until the user picks it in the inline menu, and replaces its frame's previous one (below).
    if (!conditional && [...pending.values()].some((p) => p.tabId === tabId && !p.conditional))
      return port.postMessage(error("NotAllowedError", "Another passkey request is pending"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const p: Pending = {
      id: crypto.randomUUID(),
      call,
      origin,
      rpId,
      ...(relatedOrigin ? { relatedOrigin } : {}),
      ...(topOrigin ? { topOrigin } : {}),
      tabId,
      frameId,
      conditional,
      startedLocked: false, // set right after pending.set: no await may come between the one-per-tab check and it
      notifiedKey: "",
      done: (r) => {
        clearTimeout(timer);
        clearSeq();
        if (pending.get(p.id) === p) pending.delete(p.id);
        // A finished request never leaves its approval window behind.
        if (p.windowId !== undefined) void chrome.windows.remove(p.windowId).catch(() => undefined);
        if (conditional) void refreshMenu(tabId, frameId, origin);
        if (closed) return;
        try {
          port.postMessage(r);
        } catch {
          // The page went away between the decision and the reply.
        }
      },
    };
    if (conditional) {
      // A newer conditional call replaces the one still waiting (the page re-requested).
      const previous = conditionalFor(tabId, frameId);
      // The user may be choosing in the previous call's window right now: the new call takes it over
      // (same id, so the window's answer reaches it), but only if the window shows what it asks for.
      // Otherwise previous.done() closes the window.
      if (previous?.windowId !== undefined && previous.origin === p.origin && previous.rpId === p.rpId) {
        [p.id, p.windowId, previous.windowId] = [previous.id, previous.windowId, undefined];
      }
      previous?.done(error("AbortError", "This passkey request was replaced by a newer one"));
    }
    pending.set(p.id, p);
    mine = p;
    // Cancelled while account was read: the page has settled the call, so no window may open for it.
    if (closed || aborted) return p.done({ fallback: true });
    p.startedLocked = !(await isUnlocked());
    // A blocked site gets the browser's own passkey handling (a locked vault cannot read the list).
    if (await isBlocked(origin, !p.startedLocked)) return p.done({ fallback: true });
    if (conditional) timer = setTimeout(() => void p.done({ fallback: true }), CONDITIONAL_TTL_MS);
    if (call.kind === "get") {
      if (!p.startedLocked) {
        const epoch = lockEpoch();
        const found = await candidates(p, call.options.allow).catch(() => []);
        if (!found.length) {
          // Passkey autofill with no matches yet: keep waiting silently (browser's own UI still races in parallel),
          // so a passkey synced in the background becomes available without reloading the page.
          if (conditional) return;
          // WebAuthn L3 immediate mediation: if Warren has no matching passkey right now, open nothing and hand off
          // immediately so the browser/site can silently fall back to its password form.
          if (call.immediate) return p.done({ fallback: true });
          // Like the official clients: the passkey may have been saved on another device since the last sync.
          // If it is still not there, the window says so and offers "Use another device or browser" rather
          // than handing the call to the system dialog unasked.
          await sync(false).catch(() => false);
        } else if (conditional && epoch === lockEpoch() && pending.get(p.id) === p) {
          p.notifiedKey = candidateKey(found);
        }
      } else if (conditional) {
        // Vault locked at page load: never nag for the master password, and do NOT kill the request — keep it
        // waiting passively while the browser's own conditional UI works, so unlocking reveals the inline entry
        // immediately via resumePasskeys() without a page reload.
        return;
      } else if (call.immediate) {
        // Locked vault on immediate mediation: must never open a prompt window.
        return p.done({ fallback: true });
      }
    }
    if (pending.get(p.id) !== p) return; // the page aborted (or replaced it) while we were deciding
    if (conditional) {
      void refreshMenu(tabId, frameId, origin); // the inline menu offers the passkey from now on
      return;
    }
    try {
      await openWindow(p);
    } catch {
      p.done({ fallback: true });
    }
  }
}

async function openWindow(p: Pending): Promise<void> {
  if (p.windowId !== undefined) {
    await chrome.windows.update(p.windowId, { focused: true }).catch(() => undefined);
    return;
  }
  const size = { url: `popup.html?passkey=${p.id}`, type: "popup", width: PASSKEY_WIDTH, height: 640, focused: true } as const;
  // A placement the screen refuses must not cost the user the approval: the browser then picks the spot.
  const w = await chrome.windows.create({ ...size, ...(await underToolbar(p.tabId)) }).catch(() => chrome.windows.create(size));
  // Finished while the window was opening: done() had no window to close yet.
  if (pending.get(p.id) !== p) return void (w?.id !== undefined && chrome.windows.remove(w.id).catch(() => undefined));
  p.windowId = w?.id;
}

const PASSKEY_WIDTH = 400;

/** Where the extension's own popup opens: the top right of the window asking, below its toolbar. */
async function underToolbar(tabId: number): Promise<{ left?: number; top?: number }> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const win = tab && (await chrome.windows.get(tab.windowId).catch(() => undefined));
  if (win?.left === undefined || win.top === undefined || win.width === undefined || win.state === "minimized") return {};
  return { left: Math.max(win.left, win.left + win.width - PASSKEY_WIDTH - 16), top: win.top + 88 };
}

/** The approval window was closed without a decision: let the browser handle the call. */
export function onWindowRemoved(windowId: number): void {
  for (const p of pending.values()) if (p.windowId === windowId) p.done({ fallback: true });
}

function get(id: string): Pending {
  const p = pending.get(id);
  if (!p) throw new UserError("sessionExpired", msg("errThisPasskeyRequestIsNo"));
  return p;
}

async function candidates(p: Pending, ids: string[]): Promise<PasskeyCandidate[]> {
  await ensureLoaded();
  return coreCall<PasskeyCandidate[]>({ op: "passkeyCandidates", rpId: p.rpId, origin: p.origin, ids, ...(p.relatedOrigin ? { relatedOrigin: true } : {}) });
}

/**
 * After an unlock: check any conditional passkey requests that started while locked (or synced new passkeys).
 * Blocked sites fall back cleanly; matching pages immediately refresh their inline menu without reloading.
 */
export async function resumePasskeys(): Promise<void> {
  if (!(await isUnlocked())) return;
  for (const p of [...pending.values()]) {
    if (!p.conditional || p.call.kind !== "get") continue;
    const epoch = lockEpoch();
    if (await isBlocked(p.origin, true)) {
      p.done({ fallback: true });
      continue;
    }
    p.startedLocked = false;
    const found = await candidates(p, p.call.options.allow).catch(() => []);
    const key = candidateKey(found);
    if (epoch !== lockEpoch() || pending.get(p.id) !== p || key === p.notifiedKey) continue;
    p.notifiedKey = key;
    void refreshMenu(p.tabId, p.frameId, p.origin);
  }
}

/**
 * A new passkey can join one of the site's own editable logins (by item id, empty credentialId). The
 * official apps keep one passkey per login: one that holds a passkey already is offered as `replaces`, and
 * passkeyDecision overwrites it only with the user's confirmation.
 */
async function joinable(p: Pending): Promise<PasskeyCandidate[]> {
  await ensureLoaded();
  const { defaultUriMatch } = await getSettings();
  const items = await coreCall<VaultItem[]>({ op: "matchUri", url: p.origin, defaultMatch: defaultUriMatch });
  return items
    .filter((i) => !i.readOnly && !i.failed)
    .map((i) => ({ itemId: i.id, name: i.name, userName: i.sub, credentialId: "", ...(i.hasPasskey ? { replaces: true } : {}) }));
}

/** Inline menu: stored passkeys matching the conditional request waiting in this frame (or same-origin frame in tab). */
export async function conditionalCandidates(tabId: number, frameId: number, origin?: string): Promise<PasskeyCandidate[]> {
  const p = conditionalFor(tabId, frameId, origin);
  if (!p || p.call.kind !== "get") return [];
  const epoch = lockEpoch();
  try {
    const found = await candidates(p, p.call.options.allow);
    if (epoch === lockEpoch() && pending.get(p.id) === p) p.notifiedKey = candidateKey(found);
    return found;
  } catch {
    return [];
  }
}

/**
 * Inline menu passkey pick. Clicking a specific passkey row (itemId + credentialId) — or the generic entry when
 * exactly one passkey matches — signs in directly with no approval window. The window opens only when there is
 * a choice left to make or the item requires a master-password reprompt.
 */
export async function openConditional(tabId: number, frameId: number, origin?: string, itemId?: string, credentialId?: string): Promise<void> {
  const p = conditionalFor(tabId, frameId, origin);
  if (!p) throw new UserError("sessionExpired", msg("errThisPasskeyRequestIsNo"));
  if (p.call.kind === "get") {
    await requireUnlocked();
    const found = await candidates(p, p.call.options.allow);
    const chosen =
      itemId && credentialId ? found.find((c) => c.itemId === itemId && c.credentialId === credentialId) : found.length === 1 ? found[0] : undefined;
    if (chosen && !repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: chosen.itemId }))) {
      await passkeyDecision(p.id, "use", chosen.itemId, chosen.credentialId);
      return;
    }
  }
  await openWindow(p);
}

export async function passkeyPrompt(id: string): Promise<PasskeyPrompt> {
  await requireUnlocked();
  const p = get(id);
  const base = { origin: p.origin, rpId: p.rpId };
  if (p.call.kind === "get") {
    const found = await candidates(p, p.call.options.allow);
    // Nothing matches: say whether the vault has passkeys for this site at all (the site may know another one).
    const others = !found.length && p.call.options.allow.length ? (await candidates(p, [])).length : 0;
    return { kind: "get", ...base, candidates: found, ...(others ? { others } : {}) };
  }
  return { kind: "create", ...base, rpName: p.call.options.rpName, userName: p.call.options.user.name, candidates: await joinable(p) };
}

/**
 * After a replacing save that got no answer: once synced, an item that holds the new passkey gets the one it replaced.
 * shortcut: an undo that fails as well (still offline) is lost; keep it sealed on disk if that is ever seen.
 */
async function undoIfTaken(p: Pending, itemId: string, credentialId: string, undo: Record<string, unknown>): Promise<void> {
  await sync(true);
  if (!(await candidates(p, [credentialId])).some((c) => c.itemId === itemId)) return;
  const now = (await getLocal("vault"))?.ciphers.find((c) => ci(c, "id") === itemId);
  await putCipher({ ...undo, lastKnownRevisionDate: ci(now, "revisionDate") ?? null });
}

export async function passkeyDecision(id: string, action: "use" | "fallback", itemId?: string, credentialId?: string, replace = false): Promise<null> {
  const epoch = lockEpoch();
  const p = get(id);
  if (action === "fallback") return (p.done({ fallback: true }), null);
  await requireUnlocked();
  // uv: the unlocked vault is the user verification, as in Bitwarden's own clients: no second prompt per request.
  try {
    if (p.call.kind === "get") {
      const c = (await candidates(p, p.call.options.allow)).find((x) => x.itemId === itemId && x.credentialId === credentialId);
      if (!c) throw new UserError("invalid", msg("errChooseOneOfThePasskeys"));
      // The window has no password prompt: a flagged item must be confirmed in the popup first (the grant is per item).
      if (repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: c.itemId }))) throw new UserError("reprompt", REPROMPT_MESSAGE);
      const { cipher, ...credential } = await coreCall<Record<string, unknown>>({
        op: "passkeyAssert",
        itemId: c.itemId,
        credentialId: c.credentialId,
        rpId: p.rpId,
        origin: p.origin,
        challenge: p.call.options.challenge,
        uv: true,
        ...(p.topOrigin ? { topOrigin: p.topOrigin } : {}),
        ...(p.relatedOrigin ? { relatedOrigin: true } : {}),
      });
      // An imported passkey's raised sign counter (offscreen/vault.ts passkeyAssert) is saved before the site gets it.
      if (cipher)
        await putCipher(cipher as Record<string, unknown>, () => {
          if (pending.get(id) !== p) throw new UserError("sessionExpired", msg("errTheSiteCancelledThePasskey"));
          assertEpoch(epoch);
        });
      p.done({ credential });
    } else {
      const o = p.call.options;
      if (o.exclude.length && (await candidates(p, o.exclude)).length)
        return (p.done(error("InvalidStateError", "A passkey for this account already exists in Warren")), null);
      // Joining an existing login: only one offered for this site, and a flagged one is confirmed in the popup first.
      if (itemId) {
        const target = (await joinable(p)).find((c) => c.itemId === itemId);
        if (!target) throw new UserError("invalid", msg("errChooseOneOfTheLogins"));
        // Never overwrite a passkey the window did not ask the user about.
        if (target.replaces && !replace) throw new UserError("invalid", msg("errThisLoginAlreadyHasA"));
        if (repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: itemId }))) throw new UserError("reprompt", REPROMPT_MESSAGE);
      }
      // The worker returns the item already encrypted: the new private key never passes through here.
      const r = await coreCall<{ cipher: Record<string, unknown>; response: Record<string, unknown>; undo?: Record<string, unknown> }>({
        op: "passkeyCreate",
        input: {
          origin: p.origin,
          rpId: p.rpId,
          rpName: o.rpName,
          challenge: o.challenge,
          user: o.user,
          discoverable: o.discoverable,
          uv: true,
          ...(p.topOrigin ? { topOrigin: p.topOrigin } : {}),
          ...(p.relatedOrigin ? { relatedOrigin: true } : {}),
        },
        ...(itemId ? { itemId } : {}),
      });
      // The page aborted (or the vault locked) before the save went out: the site never gets this credential, so it
      // must not replace one. Checked right before the request, after every await on the way.
      const saved = await putCipher(r.cipher, () => {
        if (pending.get(id) !== p) throw new UserError("sessionExpired", msg("errTheSiteCancelledThePasskey"));
        assertEpoch(epoch);
      }).catch(async (e: unknown) => {
        // No answer (or a gateway's): the server may have taken the replacement all the same, and the site gets none.
        if (r.undo && itemId && !(e instanceof UserError) && !(e instanceof ApiError && e.status < 500))
          await undoIfTaken(p, itemId, String(r.response.id), r.undo).catch((u: unknown) => console.warn("passkey undo", u));
        throw e;
      });
      if (pending.get(id) === p) return (p.done({ credential: r.response }), null);
      // Cancelled while the save was out: the site will never use the new passkey, so the one it replaced comes
      // back, saved over the server's copy just made (its revision).
      if (r.undo) await putCipher({ ...r.undo, lastKnownRevisionDate: ci(saved, "revisionDate") ?? null });
    }
  } catch (e) {
    if (e instanceof UserError && (e.code === "invalid" || e.code === "reprompt")) throw e;
    // The site learns nothing of why (locked, offline, the server's text): the reason stays in the console.
    console.warn("passkey request failed", e);
    p.done(error("NotAllowedError", NOT_ALLOWED));
  }
  return null;
}

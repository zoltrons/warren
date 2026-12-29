// Passkeys for websites, always on (like the official clients). The MAIN-world shim
// (passkey-page.js) + isolated relay (passkey-relay.js) are registered on every secure origin, so
// WebAuthn calls are served by Warren's window; security-key-only requests and passkey autofill with
// nothing to offer go straight to the browser. Conditional mediation additionally shows
// "Sign in with a passkey" in the inline menu while the website is waiting for an assertion.
// Crypto runs in the worker (offscreen/fido2.ts); credentials are stored as Bitwarden's `login.fido2Credentials[]`.
import { asObject, ci } from "../shared/validate.ts";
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
import { ApiError } from "../transport/http.ts";
import { coreCall } from "./core.ts";
import { assertEpoch, lockEpoch, onLock } from "./lock.ts";
import { REPROMPT_MESSAGE, repromptPending } from "./reprompt.ts";
import { getLocal, getTabState, setTabState } from "./store.ts";
import { isBlocked } from "./private.ts";
import { isUnlocked, markUsed, putCipher, requireUnlocked, sync } from "./vault.ts";
import { clearStaleNotices } from "./notices.ts";
import {
  candidates, conditionalCreate, curveInput, handleDetailsSignal, handleStaleSignal, joinableLogins, markStaleCandidates, NOT_ALLOWED, passkeyError, passwordCandidates, resolveRpId, type RpScope, withChosenAlg,
} from "./passkey-rp.ts";

export { parseRelatedOrigins, publicSuffixes } from "./passkey-rp.ts";

/** Legacy dynamic script ids: now registered statically in manifest.json (unregistered on upgrade to avoid duplicates). */
const SCRIPT_IDS = ["warren-passkey-page", "warren-passkey-relay"];
/** A conditional (passkey-autofill) request waits while the user is on the login page. */
const CONDITIONAL_TTL_MS = 30 * 60_000;
const PASSKEY_WIDTH = 400;

interface Pending {
  id: string;
  /** A signal ("details") never waits: it is done before a request is registered. */
  call: Exclude<PasskeyCall, { kind: "details" | "signal" }>;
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

/** Sorted: a sync can list the same passkeys in another order, which is no reason to redraw a menu the user is clicking in. */
const candidateKey = (list: PasskeyCandidate[]) => list.map((c) => `${c.itemId}\0${c.credentialId}\0${c.userName}\0${c.name}`).toSorted().join("\n");

// In memory on purpose: if the service worker dies, the relay reconnects conditional gets and falls back modal calls.
const pending = new Map<string, Pending>();
onLock(() => {
  for (const p of pending.values()) p.notifiedKey = "";
});
/** Monotonic sequence counter + per-frame map so an older async ROR validation can never abort a newer call. */
let nextCondSeq = 0;
const conditionalSeq = new Map<string, number>();

/** Passkey scripts are now declared statically in manifest.json; remove any legacy dynamic registrations on upgrade. */
export async function ensurePasskeyScripts(): Promise<void> {
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS }).catch(() => []);
  if (scripts.length) await chrome.scripting.unregisterContentScripts({ ids: SCRIPT_IDS }).catch(() => undefined);
}

/** Lets the content script refresh its inline menu (in both the request frame and any same-origin menu frame in the tab). */
const refreshMenu = (tabId: number, frameId: number, origin?: string): void => {
  void chrome.tabs.sendMessage(tabId, { type: "passkeyAvailable" }, { frameId }).catch(() => undefined);
  if (!origin) return;
  void getTabState("inline", tabId)
    .then((ctx) => {
      if (ctx && ctx.frameId !== frameId && URL.parse(ctx.url)?.origin === origin)
        return chrome.tabs.sendMessage(tabId, { type: "passkeyAvailable" }, { frameId: ctx.frameId });
      return undefined;
    })
    .catch(() => undefined);
};

/** Finds a waiting conditional passkey request for `(tabId, frameId)`, or same-origin frame in `tabId`. */
const conditionalFor = (tabId: number, frameId?: number, origin?: string) => {
  const exact = [...pending.values()].find((p) => p.conditional && p.tabId === tabId && (frameId === undefined || p.frameId === frameId));
  if (exact || !origin) return exact;
  return [...pending.values()].find((p) => p.conditional && p.tabId === tabId && p.origin === origin);
};

/** A login fill the user asked for (popup, shortcut, context menu, inline menu); a page-load fill is not one. */
export const rememberFill = (tabId: number, origin: string, itemId: string) => setTabState("filled", tabId, { origin, itemId, at: Date.now() });

interface PortContext {
  tabId: number;
  frameId: number;
  origin: string;
  topOrigin?: string;
  reply: (r: PasskeyResult) => void;
  isAborted: () => boolean;
  setMine: (p: Pending) => void;
}

function registerPending(ctx: PortContext, call: Exclude<PasskeyCall, { kind: "details" | "signal" }>, rp: RpScope, clearSeq: () => void): Pending {
  const conditional = call.kind === "get" && call.conditional;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const p: Pending = {
    id: crypto.randomUUID(), call, origin: rp.origin, rpId: rp.rpId,
    ...(rp.relatedOrigin ? { relatedOrigin: true } : {}), ...(ctx.topOrigin ? { topOrigin: ctx.topOrigin } : {}),
    tabId: ctx.tabId, frameId: ctx.frameId, conditional, startedLocked: false, notifiedKey: "",
    done: (r) => {
      clearTimeout(timer);
      clearSeq();
      if (pending.get(p.id) === p) pending.delete(p.id);
      // A finished request never leaves its approval window behind.
      if (p.windowId !== undefined) void chrome.windows.remove(p.windowId).catch(() => undefined);
      if (conditional) refreshMenu(ctx.tabId, ctx.frameId, rp.origin);
      ctx.reply(r);
    },
  };
  if (conditional) {
    // A newer conditional call replaces the one still waiting (the page re-requested), inheriting its window if same RP.
    const previous = conditionalFor(ctx.tabId, ctx.frameId);
    if (previous?.windowId !== undefined && previous.origin === p.origin && previous.rpId === p.rpId) {
      [p.id, p.windowId, previous.windowId] = [previous.id, previous.windowId, undefined];
    }
    previous?.done(passkeyError("AbortError", "This passkey request was replaced by a newer one"));
    timer = setTimeout(() => p.done({ fallback: true }), CONDITIONAL_TTL_MS);
  }
  pending.set(p.id, p);
  ctx.setMine(p);
  return p;
}

const wantsImmediatePasswords = (p: Pending, call: Extract<PasskeyCall, { kind: "get" }>): boolean =>
  Boolean(call.immediate && call.password && !p.topOrigin);

async function settleMissingImmediate(p: Pending, call: Extract<PasskeyCall, { kind: "get" }>): Promise<boolean> {
  if (wantsImmediatePasswords(p, call) && (await passwordCandidates(p.origin).catch(() => [])).length) return false;
  p.done({ fallback: true });
  return true;
}

/** Pre-flight for a `get` request: returns true when the request is already settled or waiting passively. */
async function preflightGet(p: Pending, call: Extract<PasskeyCall, { kind: "get" }>): Promise<boolean> {
  // An immediate call opens no window when nothing matches: with ids of its choice, a page would learn which of them the
  // vault holds. The browser answers those, before anything is looked up.
  if (call.immediate && call.options.allow.length) return (p.done({ fallback: true }), true);
  if (p.startedLocked) {
    if (p.conditional) return true;
    return call.immediate ? (p.done({ fallback: true }), true) : false;
  }
  const epoch = lockEpoch();
  const found = await candidates(p, call.options.allow).catch(() => []);
  if (found.length) {
    if (p.conditional && epoch === lockEpoch() && pending.get(p.id) === p) p.notifiedKey = candidateKey(found);
    return false;
  }
  if (p.conditional) return true;
  if (call.immediate) return settleMissingImmediate(p, call);
  // Like the official clients: sync once in case the passkey was created on another device.
  await sync(false).catch(() => false);
  return false;
}

function startCondSeq(ctx: PortContext, conditional: boolean): { stale: () => boolean; clear: () => void } {
  if (!conditional) return { stale: () => false, clear: () => undefined };
  const key = `${ctx.tabId}:${ctx.frameId}`;
  const seq = ++nextCondSeq;
  conditionalSeq.set(key, seq);
  return {
    stale: () => conditionalSeq.get(key) !== seq,
    clear: () => {
      if (conditionalSeq.get(key) === seq) conditionalSeq.delete(key);
    },
  };
}

async function activatePending(ctx: PortContext, call: Exclude<PasskeyCall, { kind: "details" | "signal" }>, rp: RpScope, clearSeq: () => void): Promise<void> {
  const conditional = call.kind === "get" && call.conditional;
  // Only modal calls open a window on their own: one per tab, checked before any await.
  if (!conditional && [...pending.values()].some((p) => p.tabId === ctx.tabId && !p.conditional))
    return ctx.reply(passkeyError("NotAllowedError", "Another passkey request is pending"));
  const p = registerPending(ctx, call, rp, clearSeq);
  if (ctx.isAborted()) return p.done({ fallback: true });
  p.startedLocked = !(await isUnlocked());
  if (await isBlocked(ctx.origin, !p.startedLocked)) return p.done({ fallback: true });
  if (call.kind === "get" && (await preflightGet(p, call))) return;
  if (pending.get(p.id) !== p) return; // aborted or replaced while deciding
  if (conditional) return refreshMenu(ctx.tabId, ctx.frameId, ctx.origin);
  await openWindow(p).catch(() => p.done({ fallback: true }));
}

async function handlePasskeyCall(ctx: PortContext, call: PasskeyCall): Promise<void> {
  const seq = startCondSeq(ctx, call.kind === "get" && call.conditional);
  const bail = (r: PasskeyResult) => {
    seq.clear();
    ctx.reply(r);
  };
  if (!(await getLocal("account"))) return bail({ fallback: true });
  const rpId = (call.options.rpId || new URL(ctx.origin).hostname).toLowerCase();
  const rpRes = await resolveRpId(rpId, ctx.origin);
  if (!rpRes.ok) return bail({ fallback: true });
  if (seq.stale()) return bail(passkeyError("AbortError", "This passkey request was replaced by a newer one"));
  const rp: RpScope = { rpId, origin: ctx.origin, ...(rpRes.relatedOrigin ? { relatedOrigin: true } : {}) };
  if (call.kind === "details") return ctx.reply(await handleDetailsSignal(call, ctx.tabId, rp));
  if (call.kind === "signal") return ctx.reply(await handleStaleSignal(call, ctx.tabId, rp));
  if (call.kind === "get") return activatePending(ctx, call, rp, seq.clear);
  if (call.conditional) return ctx.reply(await upgrade(ctx, call, rp));
  // A modal create came with a user gesture (passkey-relay.ts), so a page cannot repeat the server request at will.
  const chosen = await withChosenAlg(call);
  if (!chosen) return bail({ fallback: true });
  await activatePending(ctx, chosen, rp, seq.clear);
}

/** WebAuthn: a conditional create from a cross-origin frame is NotAllowedError. */
const upgrade = async (ctx: PortContext, call: Extract<PasskeyCall, { kind: "create" }>, rp: RpScope): Promise<PasskeyResult> =>
  ctx.topOrigin || rp.relatedOrigin ? passkeyError("NotAllowedError", NOT_ALLOWED) : conditionalCreate(call, ctx.origin, rp.rpId, ctx.tabId);

function validPortSender(sender: chrome.runtime.MessageSender | undefined): { tabId: number; frameId: number; origin: string; topOrigin: string } | undefined {
  if (!sender || sender.id !== chrome.runtime.id || sender.frameId === undefined) return undefined;
  const { tab, origin } = sender;
  const topUrl = tab?.url ? URL.parse(tab.url) : null;
  if (!tab?.id || !origin?.startsWith("http") || !topUrl) return undefined;
  return { tabId: tab.id, frameId: sender.frameId, origin, topOrigin: topUrl.origin };
}

export function onPasskeyPort(port: chrome.runtime.Port): void {
  // Web pages only; the origin comes from the browser, never from the page (a sandboxed frame's is "null").
  const info = validPortSender(port.sender);
  if (!info) return port.disconnect();
  let called = false;
  let mine: Pending | undefined;
  let closed = false;
  let aborted = false;
  const drop = () => {
    if (mine && pending.get(mine.id) === mine) mine.done({ fallback: true });
  };
  const reply = (r: PasskeyResult) => {
    if (closed) return;
    try {
      port.postMessage(r);
    } catch {
      // page went away
    }
  };
  port.onDisconnect.addListener(() => {
    closed = true;
    drop();
  });
  port.onMessage.addListener((raw: unknown) => {
    const m = asObject(raw);
    if (m?.ping) return; // keep-alive while the user decides
    if (m?.abort) return ((aborted = true), drop());
    if (called) return; // one call per port
    called = true;
    let call: PasskeyCall;
    try {
      call = parsePasskeyCall(raw);
    } catch {
      return port.disconnect();
    }
    // A frame's ancestors end at the tab's own origin (the browser's word for it); the top frame has none.
    const ancestors = ancestorsOf(call);
    if (info.frameId === 0 ? ancestors.length : ancestors.at(-1) !== info.topOrigin) return port.disconnect();
    // WebAuthn's crossOrigin: not same-origin with every ancestor. Then clientDataJSON names the top origin.
    const topOrigin = ancestors.some((a) => a !== info.origin) ? info.topOrigin : undefined;
    const ctx: PortContext = { tabId: info.tabId, frameId: info.frameId, origin: info.origin, topOrigin, reply, isAborted: () => closed || aborted, setMine: (p) => (mine = p) };
    void handlePasskeyCall(ctx, call);
  });
}

/** A signal carries no ancestors: it changes nothing the frame's origin chain would have to vouch for. */
const ancestorsOf = (call: PasskeyCall): readonly string[] => ("ancestors" in call ? (call.ancestors ?? []) : []);

async function openWindow(p: Pending): Promise<void> {
  if (p.windowId !== undefined) {
    await chrome.windows.update(p.windowId, { focused: true }).catch(() => undefined);
    return;
  }
  const size = { url: `popup.html?passkey=${p.id}`, type: "popup", width: PASSKEY_WIDTH, height: 640, focused: true } as const;
  // A placement the screen refuses must not cost the user the approval: the browser then picks the spot.
  const w = await chrome.windows.create({ ...size, ...(await underToolbar(p.tabId)) }).catch(() => chrome.windows.create(size));
  // Finished while the window was opening: done() had no window to close yet.
  if (pending.get(p.id) !== p) {
    if (w?.id !== undefined) void chrome.windows.remove(w.id).catch(() => undefined);
    return;
  }
  p.windowId = w?.id;
}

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

function getPending(id: string): Pending {
  const p = pending.get(id);
  if (!p) throw new UserError("sessionExpired", msg("errThisPasskeyRequestIsNo"));
  return p;
}

/**
 * After an unlock: check any conditional passkey requests that started while locked (or synced new passkeys).
 * Blocked sites fall back cleanly; matching pages immediately refresh their inline menu without reloading.
 */
export async function resumePasskeys(): Promise<void> {
  if (!(await isUnlocked())) return;
  for (const p of Array.from(pending.values())) {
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
    refreshMenu(p.tabId, p.frameId, p.origin);
  }
}

const joinable = (p: Pending) => joinableLogins(p.origin);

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
 * Inline menu passkey pick. Clicking a specific passkey row — or the generic entry when exactly one passkey
 * matches — signs in directly with no approval window, unless the item requires a master-password reprompt.
 */
export async function openConditional(tabId: number, frameId: number, origin?: string, itemId?: string, credentialId?: string): Promise<void> {
  const p = conditionalFor(tabId, frameId, origin);
  if (!p) throw new UserError("sessionExpired", msg("errThisPasskeyRequestIsNo"));
  if (p.call.kind === "get") {
    await requireUnlocked();
    const found = await candidates(p, p.call.options.allow);
    let chosen: PasskeyCandidate | undefined;
    if (itemId && credentialId) chosen = found.find((c) => c.itemId === itemId && c.credentialId === credentialId);
    else if (found.length === 1) chosen = found[0];
    if (chosen && !repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: chosen.itemId }))) {
      await passkeyDecision(p.id, "use", chosen.itemId, chosen.credentialId);
      return;
    }
  }
  await openWindow(p);
}

export async function passkeyPrompt(id: string): Promise<PasskeyPrompt> {
  await requireUnlocked();
  const p = getPending(id);
  const base = { origin: p.origin, rpId: p.rpId };
  if (p.call.kind === "get") {
    const found = await markStaleCandidates(await candidates(p, p.call.options.allow), p.rpId);
    const passwords = wantsImmediatePasswords(p, p.call) ? await passwordCandidates(p.origin) : [];
    // Nothing matches: say whether the vault has passkeys for this site at all (the site may know another one).
    const others = !found.length && p.call.options.allow.length ? (await candidates(p, [])).length : 0;
    return { kind: "get", ...base, candidates: found, ...(passwords.length ? { passwords } : {}), ...(others ? { others } : {}) };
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

const guardPendingSave = (p: Pending, epoch: number) => () => {
  if (pending.get(p.id) !== p) throw new UserError("sessionExpired", msg("errTheSiteCancelledThePasskey"));
  assertEpoch(epoch);
};

/** WebAuthn PRF: the inputs the page gave for this credential, else its general ones. */
const prfFor = (call: Extract<PasskeyCall, { kind: "get" }>, credentialId: string) => {
  const prf = call.options.prf;
  const ev = prf?.byCredential?.find((x) => x.id === credentialId)?.eval ?? prf?.eval;
  return ev ? { prf: ev } : {};
};

async function decidePasskeyGet(p: Pending, call: Extract<PasskeyCall, { kind: "get" }>, itemId: string | undefined, credentialId: string | undefined, epoch: number): Promise<void> {
  const c = (await candidates(p, call.options.allow)).find((x) => x.itemId === itemId && x.credentialId === credentialId);
  if (!c) throw new UserError("invalid", msg("errChooseOneOfThePasskeys"));
  // The window has no password prompt: a flagged item must be confirmed in the popup first (the grant is per item).
  if (repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: c.itemId }))) throw new UserError("reprompt", REPROMPT_MESSAGE);
  const { cipher, ...credential } = await coreCall<{ cipher?: Record<string, unknown>; [key: string]: unknown }>({
    op: "passkeyAssert", itemId: c.itemId, credentialId: c.credentialId,
    rpId: p.rpId, origin: p.origin, challenge: call.options.challenge, uv: true,
    ...(p.topOrigin ? { topOrigin: p.topOrigin } : {}), ...(p.relatedOrigin ? { relatedOrigin: true } : {}), ...prfFor(call, c.credentialId),
  });
  // An imported passkey's raised sign counter (offscreen/vault.ts passkeyAssert) is saved before the site gets it.
  if (cipher) await putCipher(cipher, guardPendingSave(p, epoch));
  void clearStaleNotices([c.itemId], p.rpId);
  p.done({ credential });
}

async function decidePasswordGet(p: Pending, itemId: string | undefined, epoch: number): Promise<void> {
  if (p.call.kind !== "get" || !wantsImmediatePasswords(p, p.call))
    throw new UserError("invalid", msg("errChooseOneOfTheLogins"));
  const target = (await passwordCandidates(p.origin)).find((x) => x.itemId === itemId);
  if (!target) throw new UserError("invalid", msg("errChooseOneOfTheLogins"));
  if (repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: target.itemId }))) throw new UserError("reprompt", REPROMPT_MESSAGE);
  const data = await coreCall<{ username: string; password: string }>({ op: "fillData", id: target.itemId }, () => assertEpoch(epoch));
  assertEpoch(epoch);
  if (!data.username || !data.password) throw new UserError("invalid", msg("errChooseOneOfTheLogins"));
  if (pending.get(p.id) !== p) return;
  void markUsed(target.itemId);
  p.done({ password: { id: data.username, password: data.password, name: target.name } });
}

async function validateJoinTarget(p: Pending, itemId: string, replace: boolean): Promise<void> {
  const target = (await joinable(p)).find((c) => c.itemId === itemId);
  if (!target) throw new UserError("invalid", msg("errChooseOneOfTheLogins"));
  // Never overwrite a passkey the window did not ask the user about.
  if (target.replaces && !replace) throw new UserError("invalid", msg("errThisLoginAlreadyHasA"));
  if (repromptPending(await coreCall<VaultItem>({ op: "cipherSummary", id: itemId }))) throw new UserError("reprompt", REPROMPT_MESSAGE);
}

async function decidePasskeyCreate(p: Pending, call: Extract<PasskeyCall, { kind: "create" }>, itemId: string | undefined, replace: boolean, epoch: number): Promise<void> {
  const o = call.options;
  if (o.exclude.length && (await candidates(p, o.exclude)).length) {
    p.done(passkeyError("InvalidStateError", "A passkey for this account already exists in Warren"));
    return;
  }
  if (itemId) await validateJoinTarget(p, itemId, replace);
  // The worker returns the item already encrypted: the new private key never passes through here.
  const r = await coreCall<{ cipher: Record<string, unknown>; response: Record<string, unknown>; undo?: Record<string, unknown> }>({
    op: "passkeyCreate",
    input: {
      origin: p.origin, rpId: p.rpId, rpName: o.rpName, challenge: o.challenge, user: o.user, discoverable: o.discoverable, uv: true, ...curveInput(call),
      ...(o.prf ? { prf: o.prf } : {}),
      ...(p.topOrigin ? { topOrigin: p.topOrigin } : {}), ...(p.relatedOrigin ? { relatedOrigin: true } : {}),
    },
    ...(itemId ? { itemId } : {}),
  });
  // The page aborted (or the vault locked) before the save went out: checked right before the request.
  const saved = await putCipher(r.cipher, guardPendingSave(p, epoch)).catch(async (e: unknown) => {
    // No answer (or a gateway's): the server may have taken the replacement all the same, and the site gets none.
    if (r.undo && itemId && !(e instanceof UserError) && !(e instanceof ApiError && e.status < 500))
      await undoIfTaken(p, itemId, String(r.response.id), r.undo).catch((u: unknown) => console.warn("passkey undo", u));
    throw e;
  });
  if (pending.get(p.id) === p) {
    if (itemId) void clearStaleNotices([itemId], p.rpId);
    return p.done({ credential: r.response });
  }
  // Cancelled while the save was out: the site will never use the new passkey, so the one it replaced comes back.
  if (r.undo) await putCipher({ ...r.undo, lastKnownRevisionDate: ci(saved, "revisionDate") ?? null });
}

export async function passkeyDecision(id: string, action: "use" | "password" | "fallback", itemId?: string, credentialId?: string, replace = false): Promise<null> {
  const epoch = lockEpoch();
  const p = getPending(id);
  if (action === "fallback") return (p.done({ fallback: true }), null);
  await requireUnlocked();
  try {
    if (action === "password") await decidePasswordGet(p, itemId, epoch);
    else if (p.call.kind === "get") await decidePasskeyGet(p, p.call, itemId, credentialId, epoch);
    else await decidePasskeyCreate(p, p.call, itemId, replace, epoch);
  } catch (e) {
    if (e instanceof UserError && (e.code === "invalid" || e.code === "reprompt")) throw e;
    // The site learns nothing of why (locked, offline, the server's text): the reason stays in the console.
    console.warn("passkey request failed", e);
    p.done(passkeyError("NotAllowedError", NOT_ALLOWED));
  }
  return null;
}

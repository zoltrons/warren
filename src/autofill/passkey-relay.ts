// Isolated-world relay between the page shim (passkey-page.ts) and the service worker. Registered on
// every secure origin. Each call gets its own port; pings keep the service worker alive while visible
// and waiting on a decision. For conditional get requests, an unexpected port drop (service worker sleep
// or restart) transparently reconnects when the page is active instead of permanently dropping passkeys.
const PORT = "warren-passkey"; // PASSKEY_PORT in shared/messages.ts (kept import-free: content script)
const RELAY_GUARD = Symbol.for("warren.passkeyRelay");

export type FeaturePolicy = { allowsFeature(f: string): boolean };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isFeaturePolicy = (v: unknown): v is FeaturePolicy => isRecord(v) && typeof v.allowsFeature === "function";

/** Live calls by page call id, so an AbortSignal can cancel the matching pending request. */
const calls = new Map<string, () => void>();

function allowsInFrame(kind: unknown): boolean {
  const feature = kind === "create" ? "publickey-credentials-create" : "publickey-credentials-get";
  const policy: unknown = Reflect.get(document, "featurePolicy");
  return isFeaturePolicy(policy) && policy.allowsFeature(feature);
}

function sendFallback(id: unknown): void {
  postMessage({ warren: "res", id, result: { fallback: true } }, "*");
}

function attachPort(
  port: chrome.runtime.Port,
  payload: Record<string, unknown>,
  conditionalGet: boolean,
  cb: { onHealthy: () => void; onMessage: (r: unknown) => void; onDrop: () => void },
): () => void {
  // A connection that stays alive for 5 s is healthy (not a crash loop): reset backoff counter.
  const healthyTimer = setTimeout(() => cb.onHealthy(), 5000);
  const ping = setInterval(() => {
    // Background tabs do not need to keep the service worker awake; reconnect restores conditional get on return.
    if (conditionalGet && document.hidden) return;
    try {
      port.postMessage({ ping: true });
    } catch {
      clearInterval(ping);
    }
  }, 20_000);
  const clearTimers = () => {
    clearInterval(ping);
    clearTimeout(healthyTimer);
  };
  port.onMessage.addListener((result: unknown) => {
    clearTimers();
    cb.onMessage(result);
    port.disconnect();
  });
  port.onDisconnect.addListener(() => {
    clearTimers();
    cb.onDrop();
  });
  try {
    port.postMessage(payload);
  } catch {
    clearTimers();
    cb.onMessage({ fallback: true });
  }
  return clearTimers;
}

function abortPort(port: chrome.runtime.Port | undefined): void {
  try {
    port?.postMessage({ abort: true });
    port?.disconnect();
  } catch {
    // already disconnected
  }
}

function startRelayCall(id: string, rawId: unknown, payload: Record<string, unknown>, conditionalGet: boolean): void {
  let done = false;
  let port: chrome.runtime.Port | undefined;
  let stopTimers: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  const cleanup = () => {
    stopTimers?.();
    clearTimeout(retryTimer);
    document.removeEventListener("visibilitychange", onVisible);
    calls.delete(id);
  };
  const reply = (result: unknown) => {
    if (done) return;
    done = true;
    cleanup();
    postMessage({ warren: "res", id: rawId, result }, "*");
  };
  const onVisible = () => {
    if (!done && !document.hidden && !port) {
      retries = 0; // tab returned from background: fresh reconnect budget
      connect();
    }
  };
  const connect = () => {
    if (done) return;
    let next: chrome.runtime.Port;
    try {
      next = chrome.runtime.connect({ name: PORT });
    } catch {
      return reply({ fallback: true });
    }
    port = next;
    stopTimers = attachPort(next, payload, conditionalGet, {
      onHealthy: () => {
        if (port === next) retries = 0;
      },
      onMessage: reply,
      onDrop: () => {
        if (port === next) port = undefined;
        if (done) return;
        // Service worker slept or restarted while a conditional passkey request was waiting: reconnect instead of dying.
        if (conditionalGet && retries < 4) {
          retries++;
          if (document.hidden) document.addEventListener("visibilitychange", onVisible, { once: true });
          else retryTimer = setTimeout(connect, 300 * retries);
          return;
        }
        reply({ fallback: true });
      },
    });
  };

  calls.set(id, () => {
    if (done) return;
    done = true;
    cleanup();
    abortPort(port);
  });
  connect();
}

function handleRequest(d: Record<string, unknown>): void {
  const id = typeof d.id === "string" ? d.id : "";
  // Any page script can forge this message: a create without a real click or key press (and any call
  // with a flood of open ports) is handled by the browser itself. A get needs no gesture, like the
  // browser's own: sign-in pages (Google's "Verify it's you") ask on load, and the service worker allows
  // one window per tab.
  // A conditional create and a signal (only "details": a new account name for the page's own RP ID) need no gesture
  // either (WebAuthn); the worker saves a conditional create only right after it filled that sign-in.
  if (!id || (d.kind === "create" && d.conditional !== true && !navigator.userActivation.isActive) || calls.size >= 8) {
    return sendFallback(d.id);
  }
  // In a frame, only what the page lets it do (allow="publickey-credentials-get …"): the browser refuses the rest, so
  // it gets the call. The ancestors decide crossOrigin / topOrigin in clientDataJSON (the worker checks the top one).
  const inFrame = window !== top;
  if (inFrame && !allowsInFrame(d.kind)) return sendFallback(d.id);
  const payload: Record<string, unknown> = {
    kind: d.kind,
    conditional: d.conditional === true,
    ...(d.immediate === true ? { immediate: true } : {}),
    options: d.options,
    ...(inFrame ? { ancestors: [...location.ancestorOrigins] } : {}),
  };
  startRelayCall(id, d.id, payload, d.kind === "get" && d.conditional === true);
}

function init(): void {
  if (Reflect.get(globalThis, RELAY_GUARD)) return;
  Reflect.set(globalThis, RELAY_GUARD, true);
  addEventListener("message", (ev: MessageEvent) => {
    const d: unknown = ev.data;
    if (ev.source !== window || !isRecord(d)) return;
    if (d.warren === "abort" && typeof d.id === "string") {
      const cancel = calls.get(d.id);
      if (!cancel) return;
      calls.delete(d.id);
      cancel();
      return;
    }
    if (d.warren === "req") handleRequest(d);
  });
}

init();

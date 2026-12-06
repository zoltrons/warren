// Isolated-world relay between the page shim (passkey-page.ts) and the service worker. Registered on
// every secure origin. Each call gets its own port; pings keep the service worker alive while visible
// and waiting on a decision. For conditional get requests, an unexpected port drop (service worker sleep
// or restart) transparently reconnects when the page is active instead of permanently dropping passkeys.
(() => {
  const g = globalThis as { __warrenPasskeyRelay?: boolean };
  if (g.__warrenPasskeyRelay) return;
  g.__warrenPasskeyRelay = true;

  const PORT = "warren-passkey"; // PASSKEY_PORT in shared/messages.ts (kept import-free: content script)

/** Live calls by page call id, so an AbortSignal can cancel the matching pending request. */
const calls = new Map<string, () => void>();

addEventListener("message", (ev: MessageEvent) => {
  const d = ev.data as { warren?: unknown; id?: unknown; kind?: unknown; conditional?: unknown; immediate?: unknown; options?: unknown } | null;
  if (ev.source !== window) return;
  if (d?.warren === "abort") {
    const id = String(d.id);
    const cancel = calls.get(id);
    if (!cancel) return;
    calls.delete(id);
    cancel();
    return;
  }
  if (d?.warren !== "req") return;
  const id = String(d.id);
  // Any page script can forge this message: a create without a real click or key press (and any call
  // with a flood of open ports) is handled by the browser itself. A get needs no gesture, like the
  // browser's own: sign-in pages (Google's "Verify it's you") ask on load, and the service worker allows
  // one window per tab.
  // A conditional create and a signal (only "details": a new account name for the page's own RP ID) need no gesture
  // either (WebAuthn); the worker saves a conditional create only right after it filled that sign-in.
  if ((d.kind === "create" && d.conditional !== true && !navigator.userActivation.isActive) || calls.size >= 8) {
    postMessage({ warren: "res", id: d.id, result: { fallback: true } }, "*");
    return;
  }
  // In a frame, only what the page lets it do (allow="publickey-credentials-get …"): the browser refuses the rest, so
  // it gets the call. The ancestors decide crossOrigin / topOrigin in clientDataJSON (the worker checks the top one).
  const inFrame = window !== top;
  const feature = d.kind === "create" ? "publickey-credentials-create" : "publickey-credentials-get";
  const policy = (document as { featurePolicy?: { allowsFeature(f: string): boolean } }).featurePolicy;
  if (inFrame && !policy?.allowsFeature(feature)) {
    postMessage({ warren: "res", id: d.id, result: { fallback: true } }, "*");
    return;
  }
  const conditionalGet = d.kind === "get" && d.conditional === true;
  const payload = {
    kind: d.kind,
    conditional: d.conditional === true,
    ...(d.immediate === true ? { immediate: true } : {}),
    options: d.options,
    ...(inFrame ? { ancestors: [...location.ancestorOrigins] } : {}),
  };
  let done = false;
  let port: chrome.runtime.Port | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let healthyTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  const cleanup = () => {
    clearInterval(ping);
    clearTimeout(retryTimer);
    clearTimeout(healthyTimer);
    document.removeEventListener("visibilitychange", onVisible);
    calls.delete(id);
  };

  const reply = (result: unknown) => {
    if (done) return;
    done = true;
    cleanup();
    postMessage({ warren: "res", id: d.id, result }, "*");
  };

  const onVisible = () => {
    if (!done && !document.hidden && !port) {
      retries = 0; // tab returned from background: fresh reconnect budget
      connect();
    }
  };

  const connect = () => {
    if (done) return;
    try {
      port = chrome.runtime.connect({ name: PORT });
    } catch {
      reply({ fallback: true });
      return;
    }
    const current = port;
    // A connection that stays alive for 5 s is healthy (not a crash loop): reset backoff counter.
    clearTimeout(healthyTimer);
    healthyTimer = setTimeout(() => {
      if (port === current) retries = 0;
    }, 5000);
    clearInterval(ping);
    ping = setInterval(() => {
      // Background tabs do not need to keep the service worker awake; reconnect restores conditional get on return.
      if (conditionalGet && document.hidden) return;
      try {
        current.postMessage({ ping: true });
      } catch {
        clearInterval(ping);
      }
    }, 20_000);
    current.onMessage.addListener((result: unknown) => {
      reply(result);
      current.disconnect();
    });
    current.onDisconnect.addListener(() => {
      if (port === current) port = undefined;
      clearInterval(ping);
      clearTimeout(healthyTimer);
      if (done) return;
      // Service worker slept or restarted while a conditional passkey request was waiting: reconnect instead of dying.
      if (conditionalGet && retries < 4) {
        retries++;
        if (document.hidden) document.addEventListener("visibilitychange", onVisible, { once: true });
        else retryTimer = setTimeout(connect, 300 * retries);
        return;
      }
      reply({ fallback: true });
    });
    try {
      current.postMessage(payload);
    } catch {
      reply({ fallback: true });
    }
  };

  calls.set(id, () => {
    if (done) return;
    done = true;
    cleanup();
    try {
      port?.postMessage({ abort: true });
      port?.disconnect();
    } catch {
      // already disconnected
    }
  });
  connect();
});
})();

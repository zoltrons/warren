// Page (MAIN world) shim, registered on every secure origin (https, localhost). Routes ES256/ES384
// public-key navigator.credentials.create/get calls to Warren through the isolated relay
// (passkey-relay.ts) and falls back to the browser's own handling whenever Warren declines.
// Conditional mediation (passkey autofill) is raced against the browser's native conditional UI:
// whichever answers first wins, and Warren's side also drives the inline menu entry.
// Not handled (browser handles them): a create that accepts neither ES256 nor ES384.

type PasswordResult = { id: string; password: string; name?: string };
type Result =
  | { credential: Record<string, unknown> }
  | { password: PasswordResult }
  | { fallback: true }
  | { error: { name: string; message: string } };
export type Answer = { id: string; result: Result };
type AskOpts = { conditional?: boolean; signal?: AbortSignal | null; immediate?: boolean; password?: boolean };
type CapabilitiesFn = () => Promise<Record<string, boolean> | undefined>;
type PasswordCredCtor = new (data: PasswordResult) => Credential;
type SignalDetailsOpts = { rpId: string; userId: string; name: string; displayName: string };
type SignalDetailsFn = (o: SignalDetailsOpts) => Promise<undefined>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isCapabilitiesFn = (v: unknown): v is CapabilitiesFn => typeof v === "function";
const isPasswordCredCtor = (v: unknown): v is PasswordCredCtor => typeof v === "function";
const isSignalDetailsFn = (v: unknown): v is SignalDetailsFn => typeof v === "function";
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const b64u = (b: BufferSource) =>
  (ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b)).toBase64({ alphabet: "base64url", omitPadding: true });
const buf = (s: string) => Uint8Array.fromBase64(s, { alphabet: "base64url" }).buffer;

const abortReason = (signal?: AbortSignal | null): unknown => signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");

let nextId = 0;

function parseResult(v: unknown): Result {
  if (!isRecord(v)) return { fallback: true };
  if (isRecord(v.credential)) return { credential: v.credential };
  if (isRecord(v.password) && typeof v.password.id === "string" && typeof v.password.password === "string") {
    return { password: { id: v.password.id, password: v.password.password, ...(typeof v.password.name === "string" ? { name: v.password.name } : {}) } };
  }
  if (isRecord(v.error)) return { error: { name: str(v.error.name), message: str(v.error.message) } };
  return { fallback: true };
}

/**
 * One call over the relay. `signal` mirrors the page's AbortSignal: aborting drops the pending
 * request in the service worker (and closes its approval window).
 */
function ask(kind: "create" | "get" | "details" | "signal", options: unknown, { conditional = false, signal, immediate = false, password = false }: AskOpts = {}): Promise<Answer> {
  return new Promise<Answer>((resolve, reject) => {
    const id = `${Date.now()}-${++nextId}`;
    const finish = (fn: () => void) => {
      removeEventListener("message", on);
      signal?.removeEventListener("abort", abort);
      fn();
    };
    const on = (ev: MessageEvent) => {
      const d: unknown = ev.data;
      if (ev.source !== window || !isRecord(d) || d.warren !== "res" || d.id !== id) return;
      finish(() => resolve({ id, result: parseResult(d.result) }));
    };
    const abort = () => {
      postMessage({ warren: "abort", id }, "*");
      finish(() => reject(abortReason(signal)));
    };
    if (signal?.aborted) return abort();
    addEventListener("message", on);
    signal?.addEventListener("abort", abort, { once: true });
    const send = () => {
      if (!signal?.aborted)
        postMessage({ warren: "req", id, kind, conditional, ...(immediate ? { immediate: true } : {}), ...(password ? { password: true } : {}), options }, "*");
    };
    // A prerendered page (speculation rules) is not shown yet: Warren hears of the call once the user sees the page.
    if (Reflect.get(document, "prerendering") === true) document.addEventListener("prerenderingchange", send, { once: true });
    else send();
  });
}

function createResponse(r: Record<string, unknown>) {
  const transports = Array.isArray(r.transports) ? r.transports.filter((t): t is string => typeof t === "string") : [];
  const alg = typeof r.publicKeyAlgorithm === "number" ? r.publicKeyAlgorithm : -7;
  const response = {
    clientDataJSON: buf(str(r.clientDataJSON)),
    attestationObject: buf(str(r.attestationObject)),
    getAuthenticatorData: () => buf(str(r.authenticatorData)),
    getPublicKey: () => buf(str(r.publicKey)),
    getPublicKeyAlgorithm: () => alg,
    getTransports: () => transports,
  };
  Object.setPrototypeOf(response, AuthenticatorAttestationResponse.prototype);
  return response;
}

function getResponse(r: Record<string, unknown>) {
  const response = {
    clientDataJSON: buf(str(r.clientDataJSON)),
    authenticatorData: buf(str(r.authenticatorData)),
    signature: buf(str(r.signature)),
    userHandle: typeof r.userHandle === "string" && r.userHandle ? buf(r.userHandle) : null,
  };
  Object.setPrototypeOf(response, AuthenticatorAssertionResponse.prototype);
  return response;
}

const isBuffer = (v: unknown): v is BufferSource => v instanceof ArrayBuffer || ArrayBuffer.isView(v);
type PrfIn = { first: string; second?: string };
const prfIn = (v: unknown): PrfIn | undefined =>
  isRecord(v) && isBuffer(v.first) ? { first: b64u(v.first), ...(isBuffer(v.second) ? { second: b64u(v.second) } : {}) } : undefined;

/** The PRF extension's inputs, base64url: `eval`, and per credential id for a sign-in (`evalByCredential`). */
function prfOf(ext: unknown, get: boolean) {
  const prf: unknown = isRecord(ext) ? ext.prf : undefined;
  if (!isRecord(prf)) return undefined;
  const ev = prfIn(prf.eval);
  const byCred = get && isRecord(prf.evalByCredential) ? Object.entries(prf.evalByCredential).flatMap(([id, v]) => {
    const e = prfIn(v);
    return e ? [{ id, eval: e }] : [];
  }).slice(0, 64) : [];
  return { ...(ev ? { eval: ev } : {}), ...(byCred.length ? { byCredential: byCred } : {}) };
}

/** PRF outputs as the page reads them: ArrayBuffers from getClientExtensionResults(), base64url in toJSON(). */
function prfOut(prf: unknown, asJson: boolean) {
  if (!isRecord(prf)) return undefined;
  const r = isRecord(prf.results) ? prf.results : undefined;
  const conv = (v: unknown) => (asJson ? str(v) : buf(str(v)));
  const results = r ? { first: conv(r.first), ...(typeof r.second === "string" ? { second: conv(r.second) } : {}) } : undefined;
  return { ...(prf.enabled === true ? { enabled: true } : {}), ...(results ? { results } : {}) };
}

function extensionResults(kind: "create" | "get", credProps: unknown, prf: unknown, asJson: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = kind === "create" && credProps ? { credProps } : {};
  const p = prfOut(prf, asJson);
  if (p) out.prf = p;
  return out;
}

// Plain objects with the right prototypes: own data properties shadow the native getters.
function credential(r: Record<string, unknown>, kind: "create" | "get"): PublicKeyCredential {
  const { id: rawId, credProps, prf, ...json } = r;
  const id = str(rawId);
  const response = kind === "create" ? createResponse(r) : getResponse(r);
  const extensions = extensionResults(kind, credProps, prf, false);
  const cred: unknown = Object.setPrototypeOf(
    {
      id,
      rawId: buf(id),
      type: "public-key",
      authenticatorAttachment: "platform",
      response,
      getClientExtensionResults: () => extensions,
      toJSON: () => ({ id, rawId: id, type: "public-key", authenticatorAttachment: "platform", clientExtensionResults: extensionResults(kind, credProps, prf, true), response: json }),
    },
    PublicKeyCredential.prototype,
  );
  if (cred instanceof PublicKeyCredential) return cred;
  throw new DOMException("The operation failed.", "OperationError");
}

const requestOptions = (pk: PublicKeyCredentialRequestOptions) => ({
  rpId: pk.rpId,
  challenge: b64u(pk.challenge),
  allow: (pk.allowCredentials ?? []).map((x) => b64u(x.id)),
  userVerification: pk.userVerification ?? "preferred",
  prf: prfOf(pk.extensions, true),
});

/**
 * The browser refuses WebAuthn from an unfocused document. After Warren's window closes ("use another device"),
 * focus comes back a moment later: wait for it, bounded, before handing the call over.
 */
const refocused = () =>
  document.hasFocus()
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          removeEventListener("focus", done);
          resolve();
        };
        const timer = setTimeout(done, 120_000);
        addEventListener("focus", done);
      });

function passwordCredential(p: PasswordResult): Credential {
  const Ctor: unknown = Reflect.get(globalThis, "PasswordCredential");
  if (!isPasswordCredCtor(Ctor)) throw new DOMException("The operation failed.", "OperationError");
  return new Ctor(p);
}

async function settle(kind: "create" | "get", opts: unknown, fallback: () => Promise<Credential | null>, cfg: AskOpts): Promise<Credential | null> {
  const { result } = await ask(kind, opts, cfg);
  if ("credential" in result) return credential(result.credential, kind);
  if ("password" in result) return passwordCredential(result.password);
  if ("error" in result) throw new DOMException(result.error.message, result.error.name);
  await refocused();
  return fallback();
}

/** WebAuthn L3 hints: if the site explicitly asks only for a hardware security key, leave it to the browser. */
function hintsSecurityKeyOnly(pk: object): boolean {
  const hints: unknown = Reflect.get(pk, "hints");
  return Array.isArray(hints) && hints.length > 0 && hints.every((h) => h === "security-key");
}

function stringProp(opts: object | undefined, key: string): string | undefined {
  const m: unknown = opts ? Reflect.get(opts, key) : undefined;
  return typeof m === "string" ? m : undefined;
}

function validCreatePk(pk: unknown): pk is PublicKeyCredentialCreationOptions {
  return isRecord(pk) && Boolean(pk.challenge) && isRecord(pk.user) && Boolean(pk.user.id);
}

function validGetPk(pk: unknown): pk is PublicKeyCredentialRequestOptions {
  return isRecord(pk) && Boolean(pk.challenge);
}

/**
 * The algorithms Warren can make that the site accepts, in the site's order: ES256 (-7), ES384 (-35; the service
 * worker uses it only when the server turned on `p384-passkeys`). WebAuthn L3 §5.4: an empty pubKeyCredParams list
 * defaults to ES256 and RS256.
 */
function warrenAlgs(pk: PublicKeyCredentialCreationOptions): (-7 | -35)[] {
  const params: unknown = Reflect.get(pk, "pubKeyCredParams");
  if (!Array.isArray(params) || params.length === 0) return [-7];
  const algs = pk.pubKeyCredParams.map((p) => p.alg).filter((a): a is -7 | -35 => a === -7 || a === -35);
  return [...new Set(algs)];
}

/** Every allowed credential lives on a hardware security key (USB, NFC, BLE): Warren holds none of them. */
function securityKeysOnly(pk: PublicKeyCredentialRequestOptions): boolean {
  if (hintsSecurityKeyOnly(pk)) return true;
  return (
    Boolean(pk.allowCredentials?.length) &&
    (pk.allowCredentials ?? []).every((x) => x.transports?.length && !x.transports.includes("internal") && !x.transports.includes("hybrid"))
  );
}

function createOptions(pk: PublicKeyCredentialCreationOptions, algs: (-7 | -35)[]) {
  return {
    rpId: pk.rp.id,
    rpName: pk.rp.name,
    user: { id: b64u(pk.user.id), name: pk.user.name, displayName: pk.user.displayName },
    challenge: b64u(pk.challenge),
    exclude: (pk.excludeCredentials ?? []).map((x) => b64u(x.id)),
    discoverable: pk.authenticatorSelection?.residentKey !== "discouraged",
    userVerification: pk.authenticatorSelection?.userVerification ?? "preferred",
    algs,
    prf: prfOf(pk.extensions, false),
  };
}

function patchCapabilityGetters(): void {
  // Like the official clients: patch synchronously at document_start so early page scripts never race against an
  // async capability check and skip passkey creation or conditional UI.
  for (const name of ["isUserVerifyingPlatformAuthenticatorAvailable", "isConditionalMediationAvailable"]) {
    if (typeof Reflect.get(PublicKeyCredential, name) !== "function") continue;
    try {
      Reflect.set(PublicKeyCredential, name, () => Promise.resolve(true));
    } catch {
      // Read-only in this browser: leave its answer alone.
    }
  }
  // Sites newer than those two functions ask getClientCapabilities() (WebAuthn L3) before offering passkeys: report what
  // Warren adds on top of the browser's answer, nothing it does not do.
  const capabilities: unknown = Reflect.get(PublicKeyCredential, "getClientCapabilities");
  if (!isCapabilitiesFn(capabilities)) return;
  try {
    Reflect.set(PublicKeyCredential, "getClientCapabilities", async () => {
      const native = (await Promise.resolve(capabilities.call(PublicKeyCredential)).catch(() => undefined)) ?? {};
      const all: Record<string, boolean> = {
        ...native,
        conditionalCreate: true,
        conditionalGet: true,
        "extension:credProps": true,
        "extension:prf": true,
        immediateGet: true,
        passkeyPlatformAuthenticator: true,
        relatedOrigins: true,
        userVerifyingPlatformAuthenticator: true,
      };
      // Keys sorted, as WebAuthn has them.
      return Object.fromEntries(Object.entries(all).toSorted(([a], [b]) => (a < b ? -1 : Number(a > b))));
    });
  } catch {
    // Read-only in this browser: leave its answer alone.
  }
}

type SignalFn = (o: Record<string, unknown>) => Promise<undefined>;
const isSignalFn = (v: unknown): v is SignalFn => typeof v === "function";

/** What Warren hears of a signal: the credential the site no longer knows, or every one it accepts for an account. */
function staleOptions(name: string, o: unknown): Record<string, unknown> | undefined {
  if (!isRecord(o)) return undefined;
  if (name === "signalUnknownCredential") return { rpId: o.rpId, unknown: str(o.credentialId) };
  const ids = Array.isArray(o.allAcceptedCredentialIds) ? o.allAcceptedCredentialIds.filter((x) => typeof x === "string").slice(0, 256) : undefined;
  return ids ? { rpId: o.rpId, user: str(o.userId), accepted: ids } : undefined;
}

function patchStaleSignals(): void {
  // The browser handles the call first (it checks the options and tells its other providers). Warren only notes which
  // of its passkeys the site disowns; the user removes them (a page script could send these to hide passkeys).
  for (const name of ["signalUnknownCredential", "signalAllAcceptedCredentials"]) {
    const native: unknown = Reflect.get(PublicKeyCredential, name);
    if (!isSignalFn(native)) continue;
    try {
      Reflect.set(PublicKeyCredential, name, async (o: Record<string, unknown>) => {
        const r = await native.call(PublicKeyCredential, o);
        const options = staleOptions(name, o);
        if (options) void ask("signal", options).catch(() => undefined);
        return r;
      });
    } catch {
      // Read-only in this browser.
    }
  }
}

function patchSignalDetails(): void {
  // Signal API: the site renamed an account. The browser's own handling runs first (it validates the options and
  // tells its other providers); Warren's passkeys for that account then take the new name.
  const details: unknown = Reflect.get(PublicKeyCredential, "signalCurrentUserDetails");
  if (!isSignalDetailsFn(details)) return;
  try {
    Reflect.set(PublicKeyCredential, "signalCurrentUserDetails", async (o: SignalDetailsOpts) => {
      const r = await details.call(PublicKeyCredential, o);
      void ask("details", { rpId: o.rpId, user: { id: o.userId, name: o.name, displayName: o.displayName } }).catch(() => undefined);
      return r;
    });
  } catch {
    // Read-only in this browser.
  }
}

/** Conditional mediation: the browser's own passkey UI and Warren's inline menu compete. */
function conditionalGet(
  nativeGet: (o?: CredentialRequestOptions) => Promise<Credential | null>,
  opts: CredentialRequestOptions,
  pk: PublicKeyCredentialRequestOptions,
): Promise<Credential | null> {
  if (opts.signal?.aborted) return Promise.reject(abortReason(opts.signal));
  const mine = new AbortController();
  const native = new AbortController();
  const stop = () => {
    native.abort();
    mine.abort(); // drops Warren's pending request (and its inline-menu entry)
  };
  const nativeCall = nativeGet({ ...opts, signal: native.signal });
  const answer = ask("get", requestOptions(pk), { conditional: true, signal: mine.signal });
  return new Promise<Credential | null>((resolve, reject) => {
    let settled = false;
    let nativeFailed = false;
    let nativeErr: unknown;
    let warrenFallback = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const win = (fn: () => void) => {
      stop();
      finish(fn);
    };
    const onNativeFail = (err?: unknown) => {
      nativeFailed = true;
      nativeErr = err;
      if (warrenFallback) finish(() => (err !== undefined ? reject(err) : resolve(null)));
    };
    const onAbort = () => win(() => reject(abortReason(opts.signal)));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    nativeCall.then(
      (cred) => (cred ? win(() => resolve(cred)) : onNativeFail()),
      (e: unknown) => onNativeFail(e),
    );
    answer.then(
      ({ result }) => {
        if ("credential" in result) return win(() => resolve(credential(result.credential, "get")));
        if ("error" in result) return win(() => reject(new DOMException(result.error.message, result.error.name)));
        warrenFallback = true;
        if (nativeFailed) finish(() => (nativeErr !== undefined ? reject(nativeErr) : resolve(null)));
      },
      (e: unknown) => win(() => reject(e)),
    );
  });
}

function claimGuard(target: object): boolean {
  // Once-only guard: during extension upgrades, both static manifest and legacy dynamic scripts may run on early tabs.
  const guard = Symbol.for("warren.passkey");
  if (Reflect.get(target, guard)) return false;
  try {
    Object.defineProperty(target, guard, { value: true });
  } catch {
    Reflect.set(target, guard, true);
  }
  return true;
}

function installHook(proto: object | null, c: CredentialsContainer, name: "create" | "get", fn: unknown): void {
  // Patch CredentialsContainer.prototype when configurable (catches prototype.call wrappers too), else the instance.
  if (proto) {
    try {
      Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true });
      return;
    } catch {
      // Non-configurable prototype property: fall back to instance.
    }
  }
  Reflect.set(c, name, fn);
}

const isImmediate = (opts: CredentialRequestOptions | undefined): boolean =>
  stringProp(opts, "uiMode") === "immediate" || stringProp(opts, "mediation") === "immediate";

function canServeGet(opts: CredentialRequestOptions | undefined, immediate: boolean): boolean {
  if (!document.hasFocus()) return false;
  return !immediate || (!opts?.signal && navigator.userActivation.isActive);
}

function init(): void {
  if (typeof navigator.credentials !== "object" || typeof PublicKeyCredential !== "function") return;
  const c = navigator.credentials;
  const rawProto: unknown = Object.getPrototypeOf(c);
  const proto = rawProto !== null && typeof rawProto === "object" ? rawProto : null;
  if (!claimGuard(proto ?? c)) return;
  const create = c.create.bind(c);
  const get = c.get.bind(c);
  patchCapabilityGetters();
  patchSignalDetails();
  patchStaleSignals();

  const createHook = (opts?: CredentialCreationOptions) => {
    const pk = opts?.publicKey;
    // Conditional create (an automatic passkey upgrade after a password sign-in) opens nothing: Warren saves it only
    // right after it filled that sign-in, and otherwise refuses, as WebAuthn has it.
    const conditional = stringProp(opts, "mediation") === "conditional";
    // An unfocused document is the browser's to refuse: it must not open (and focus) our window.
    const algs = validCreatePk(pk) && !hintsSecurityKeyOnly(pk) ? warrenAlgs(pk) : [];
    if (!validCreatePk(pk) || !algs.length || (!conditional && !document.hasFocus())) return create(opts);
    return settle("create", createOptions(pk, algs), () => create(opts), { signal: opts?.signal, conditional });
  };

  const getHook = (opts?: CredentialRequestOptions) => {
    const pk = opts?.publicKey;
    if (!validGetPk(pk) || securityKeysOnly(pk)) return get(opts);
    const immediate = isImmediate(opts);
    if (opts?.mediation === "conditional") return immediate ? get(opts) : conditionalGet(get, opts, pk);
    if (!canServeGet(opts, immediate)) return get(opts);
    const password = immediate && Reflect.get(opts ?? {}, "password") === true;
    return settle("get", requestOptions(pk), () => get(opts), { signal: opts?.signal, immediate, password });
  };

  installHook(proto, c, "create", createHook);
  installHook(proto, c, "get", getHook);
}

init();

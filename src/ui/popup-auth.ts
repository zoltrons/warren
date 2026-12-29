// Auth & lock screens of the popup: server setup, login, device login, login request approval, 2FA/WebAuthn, locked.
import { TWO_FACTOR } from "../shared/constants.ts";
import type { LoginRequest, State } from "../shared/messages.ts";
import { normalizeServerUrl } from "../shared/url.ts";
import { checkedOf, type Child, errMsg, h, inPanel, isRecord, send, switchOf, t, when } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import {
  act,
  armedLogout,
  bound,
  brand,
  busyBar,
  draft,
  errorBox,
  field,
  getState,
  host,
  inTab,
  loginWithPasskey,
  logoutLabel,
  passwordField,
  render,
  stateRequest,
  submitButton,
  ui,
  unlockBiometric,
} from "./popup-state.ts";
import { peeking } from "./rabbit.ts";
import { row } from "./settings-data.ts";

function submitSetup(e: Event) {
  e.preventDefault();
  let url: string;
  try {
    url = normalizeServerUrl(draft.server);
  } catch (err) {
    ui.error = errMsg(err);
    return render();
  }
  void act({ type: "setServer", url }, t("busyCheckingServer")).then((ok) => {
    if (ok) ui.editServer = false;
  });
}

export function setupView(): HTMLElement {
  const managed = getState()?.managedServerUrl;
  if (managed && !draft.server) draft.server = managed;
  return h(
    "form",
    { class: "page center", onsubmit: submitSetup, novalidate: true },
    brand(t("appName"), t("setupSubtitle")),
    peeking(field({ label: t("serverUrl"), input: bound("server", { type: "url", placeholder: "https://vault.example.com", autocomplete: "url", required: true, spellcheck: false, "data-autofocus": "1" }) })),
    errorBox(),
    busyBar(),
    h(
      "div",
      { class: "actions" },
      submitButton(t("continue")),
      getState()?.serverUrl ? h("button", { type: "button", class: "btn text", onclick: () => ((ui.editServer = false), (ui.error = undefined), render()) }, t("cancel")) : null,
    ),
    h("p", { class: "note" }, t("setupHint")),
    h("p", { class: "note" }, t("testingNote")),
  );
}

function serverChip() {
  const h0 = host(getState()?.serverUrl);
  return h(
    "button",
    {
      type: "button",
      class: "btn text small server-link",
      disabled: ui.busy,
      "aria-label": h0 ? `${h0}, ${t("changeServer")}` : t("changeServer"),
      onclick: () => {
        draft.server = getState()?.serverUrl ?? "";
        ui.editServer = true;
        ui.error = undefined;
        render();
      },
    },
    icon("globe"),
    h0,
    icon("chevronDown"),
  );
}

function submitLogin(e: Event) {
  e.preventDefault();
  const password = draft.password;
  draft.password = "";
  void act({ type: "login", email: draft.email, password }, t("busyLoggingIn"));
}

export function loginView(): HTMLElement {
  return h(
    "form",
    { class: "page center", onsubmit: submitLogin },
    brand(t("loginTitle")),
    serverChip(),
    peeking(field({ label: t("email"), input: bound("email", { type: "email", autocomplete: "username", required: true, spellcheck: false, "data-autofocus": draft.email ? undefined : "1" }) })),
    passwordField("current-password"),
    errorBox(),
    busyBar(),
    h(
      "div",
      { class: "actions" },
      submitButton(t("logIn")),
      h(
        "div",
        { class: "login-links" },
        h("button", { type: "button", class: "btn text", disabled: ui.busy, onclick: () => void act({ type: "deviceLogin", email: draft.email }, t("busyRequesting")) }, icon("phone"), t("logInWithDevice")),
        h("button", { type: "button", class: "btn text", disabled: ui.busy, onclick: () => void loginWithPasskey() }, icon("fingerprint"), t("logInWithPasskey")),
        h("button", { type: "button", class: "btn text", disabled: ui.busy, onclick: () => void act({ type: "ssoStart" }, t("busyOpeningSso")) }, icon("globe"), t("logInSso")),
      ),
    ),
    h("p", { class: "note" }, t("ssoHint")),
    // A phone or security-key dialog takes focus, which closes the action popup; a tab survives it (as for biometrics).
    !inPanel && !inTab ? h("button", { type: "button", class: "btn text small quiet server-link", disabled: ui.busy, onclick: () => void chrome.tabs.create({ url: location.href }) }, icon("external"), t("openInTab")) : null,
  );
}

// ---------- log in with device ----------

/** While the request waits, ask every few seconds whether another device approved it. */
let devicePoll: ReturnType<typeof setTimeout> | undefined;

function pollDeviceLogin(): void {
  if (devicePoll !== undefined) return;
  devicePoll = setTimeout(() => {
    void (async () => {
      // Cancelled (Back) while this waited: nothing to ask.
      if (getState()?.phase !== "deviceLogin") {
        devicePoll = undefined;
        return;
      }
      const r = await stateRequest({ type: "deviceLoginCheck" });
      devicePoll = undefined;
      if (!r.ok) {
        ui.error = r.error;
        await stateRequest({ type: "getState" });
      }
      render();
    })();
  }, 3000);
}

export function deviceLoginView(s: Extract<State, { phase: "deviceLogin" }>): HTMLElement {
  pollDeviceLogin();
  return h(
    "div",
    { class: "page" },
    h("div", { class: "top" }, h("button", { type: "button", class: "icon-btn", "aria-label": t("back"), onclick: () => void act({ type: "twoFactorCancel" }) }, icon("back")), h("h1", {}, t("logInWithDevice"))),
    h("p", { class: "caption" }, t("deviceLoginHint", s.email)),
    h("div", { class: "field" }, h("label", {}, h("span", {}, t("fingerprintPhrase")), h("output", { class: "phrase" }, s.fingerprint))),
    errorBox(),
    h("div", {}, h("div", { class: "progress" }), h("p", { class: "note" }, t("deviceLoginWaiting"))),
  );
}

async function refreshState(): Promise<void> {
  await stateRequest({ type: "getState" });
  render();
}

async function loadRequests(): Promise<void> {
  ui.busy = true;
  const res = await send<LoginRequest[]>({ type: "loginRequests" });
  ui.busy = false;
  if (res.ok) ui.requests = res.data;
  else {
    ui.error = res.error;
    ui.requests = [];
  }
  await refreshState();
}

const answerLoginRequest = (req: LoginRequest, approve: boolean) => () => {
  void (async () => {
    Object.assign(ui, { busy: true, error: undefined });
    render();
    const res = await send<LoginRequest[]>({ type: "answerLoginRequest", id: req.id, approve, fingerprint: req.fingerprint });
    ui.busy = false;
    if (res.ok) ui.requests = res.data;
    else ui.error = res.error;
    await refreshState();
  })();
};

/** Approval of another device's login: the phrase must match what that device shows. */
export function loginRequestView(s: Extract<State, { phase: "unlocked" }>): HTMLElement {
  const r = ui.requests?.find((x) => x.id === ui.reviewing) ?? ui.requests?.[0];
  if (!ui.requests && !ui.busy) void loadRequests();
  return h(
    "div",
    { class: "page" },
    h("div", { class: "top" }, h("button", { type: "button", class: "icon-btn", "aria-label": t("back"), onclick: () => ((ui.requestsOpen = false), render()) }, icon("back")), h("h1", {}, t("loginRequestTitle"))),
    ...(r
      ? [
          h("p", { class: "caption" }, t("loginRequestQuestion", s.email)),
          h("div", { class: "field" }, h("label", {}, h("span", {}, t("fingerprintPhrase")), h("output", { class: "phrase" }, r.fingerprint))),
          h("div", { class: "group" }, row(r.device, t("loginRequestDevice")), row(r.ip, t("loginRequestIp")), row(when(r.createdAt), t("loginRequestTime"))),
        ]
      : []),
    errorBox(),
    busyBar(),
    r
      ? h("div", { class: "actions" }, h("button", { type: "button", class: "btn filled wide", disabled: ui.busy, onclick: answerLoginRequest(r, true) }, t("confirmLogin")), h("button", { type: "button", class: "btn text", disabled: ui.busy, onclick: answerLoginRequest(r, false) }, t("denyLogin")))
      : null,
  );
}

// ---------- two-factor & WebAuthn ----------

// WebAuthn runs in the server's webauthn-connector.html (the credential is bound to the server's
// origin, which an extension page cannot claim). It reports back with postMessage "success|<json>".
let webauthnFrame: HTMLIFrameElement | undefined;
const b64 = (s: string) => new TextEncoder().encode(s).toBase64();

function webauthnBox(s: Extract<State, { phase: "twoFactor" }>): Child {
  if (ui.busy) return null;
  if (ui.webauthnPaused || !s.twoFactor.webauthn || !s.serverUrl) {
    webauthnFrame = undefined;
    return h("button", { type: "button", class: "btn tonal wide", onclick: () => ((ui.webauthnPaused = false), (ui.error = undefined), render()) }, icon("key"), t("useSecurityKey"));
  }
  const parsed: unknown = JSON.parse(s.twoFactor.webauthn);
  // The legacy U2F appid must be https; browsers reject the whole request otherwise (plain-http servers).
  if (!s.serverUrl.startsWith("https:") && isRecord(parsed) && isRecord(parsed.extensions)) delete parsed.extensions.appid;
  const data = JSON.stringify({ data: JSON.stringify(parsed), headerText: "", btnText: t("useSecurityKey"), btnReturnText: "" });
  const params = new URLSearchParams({ data: b64(data), parent: location.href, v: "2" });
  webauthnFrame = h("iframe", {
    class: "webauthn",
    title: t("providerWebAuthn"),
    // The server's page gets no top navigation: one click in it must not swap this window for a page of the
    // server's that asks for the master password (the official clients sandbox the connector the same way).
    sandbox: "allow-scripts allow-same-origin",
    allow: "publickey-credentials-get *",
    src: `${s.serverUrl}/webauthn-connector.html?${params}`,
  });
  return h(
    "div",
    { class: "actions" },
    webauthnFrame,
    // The OS security-key dialog takes focus, which closes the action popup; a tab survives it.
    !inPanel && !inTab ? h("button", { type: "button", class: "btn text", onclick: () => void chrome.tabs.create({ url: location.href }) }, t("openInTab")) : null,
  );
}

window.addEventListener("message", (ev: MessageEvent) => {
  const s = getState();
  if (!webauthnFrame || ev.source !== webauthnFrame.contentWindow || typeof ev.data !== "string") return;
  if (!s?.serverUrl || ev.origin !== new URL(s.serverUrl).origin) return;
  const [kind, ...rest] = ev.data.split("|");
  if (kind === "success") void submitWebAuthn(rest.join("|"));
  else if (kind === "error") {
    ui.webauthnPaused = true;
    ui.error = rest.join("|");
    render();
  }
});

async function submitWebAuthn(token: string) {
  webauthnFrame = undefined;
  if (await act({ type: "twoFactorSubmit", provider: TWO_FACTOR.WebAuthn, token, remember: draft.remember }, t("busyVerifying"))) return;
  // A failed attempt makes the server issue a new challenge; pick it up before the next try.
  await stateRequest({ type: "getState" });
  ui.webauthnPaused = true;
  render();
}

const PROVIDER_ORDER: readonly number[] = [TWO_FACTOR.Authenticator, TWO_FACTOR.Email, TWO_FACTOR.YubiKey, TWO_FACTOR.WebAuthn, TWO_FACTOR.Duo, TWO_FACTOR.OrganizationDuo];

const providerChip = (p: number, label: string, ic: IconName) =>
  h("button", { type: "button", class: "chip", "aria-pressed": String(ui.provider === p), disabled: ui.busy, onclick: () => ((ui.provider = p), (ui.info = undefined), (ui.error = undefined), render()) }, icon(ic), label);

function twoFactorChips(s: Extract<State, { phase: "twoFactor" }>, supported: number[], duo: number | undefined): HTMLElement {
  if (!supported.length) return h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, t("twoFactorUnsupported")));
  const offered = s.twoFactor.providers;
  return h(
    "div",
    { class: "chips", role: "group", "aria-label": t("twoFactorMethod") },
    offered.includes(TWO_FACTOR.Authenticator) ? providerChip(TWO_FACTOR.Authenticator, t("providerAuthenticator"), "phone") : null,
    offered.includes(TWO_FACTOR.Email) ? providerChip(TWO_FACTOR.Email, t("providerEmail"), "mail") : null,
    offered.includes(TWO_FACTOR.YubiKey) ? providerChip(TWO_FACTOR.YubiKey, t("providerYubiKey"), "key") : null,
    supported.includes(TWO_FACTOR.WebAuthn) ? providerChip(TWO_FACTOR.WebAuthn, t("providerWebAuthn"), "fingerprint") : null,
    duo !== undefined && supported.includes(duo) ? providerChip(duo, t("providerDuo"), "shield") : null,
  );
}

function twoFactorMethodBody(s: Extract<State, { phase: "twoFactor" }>, duo: number | undefined, typed: boolean): Child[] {
  const sendEmail = () => {
    void act({ type: "twoFactorSendEmail" }, t("busySendingEmail")).then((ok) => {
      if (!ok) return;
      ui.info = t("emailSent", s.twoFactor.emailHint ?? s.email);
      render();
    });
  };
  return [
    ui.provider === TWO_FACTOR.Email ? h("button", { type: "button", class: "btn tonal wide", disabled: ui.busy, onclick: sendEmail }, icon("mail"), t("sendEmailCode", s.twoFactor.emailHint ?? "")) : null,
    ui.info ? h("p", { class: "note", role: "status" }, ui.info) : null,
    ui.provider === TWO_FACTOR.WebAuthn ? webauthnBox(s) : null,
    ui.provider === TWO_FACTOR.YubiKey ? h("p", { class: "note" }, t("yubiKeyHint")) : null,
    duo !== undefined && ui.provider === duo
      ? h("div", { class: "stack" }, h("p", { class: "note" }, t("duoHint")), h("button", { type: "button", class: "btn filled wide", disabled: ui.busy, onclick: () => void act({ type: "twoFactorDuo", remember: draft.remember }) }, icon("external"), t("launchDuo")))
      : null,
    typed
      ? field({
          label: t("verificationCode"),
          extraClass: ui.provider === TWO_FACTOR.YubiKey ? undefined : "code",
          // A YubiKey OTP is 44 modhex letters typed by the key itself.
          input: bound("code", ui.provider === TWO_FACTOR.YubiKey ? { autocomplete: "off", spellcheck: false, required: true, "data-autofocus": "1" } : { inputMode: "numeric", autocomplete: "one-time-code", required: true, "data-autofocus": "1" }),
        })
      : null,
  ];
}

function submitTwoFactor(e: Event) {
  e.preventDefault();
  if (ui.provider === undefined) return;
  const token = draft.code;
  draft.code = "";
  void act({ type: "twoFactorSubmit", provider: ui.provider, token, remember: draft.remember }, t("busyVerifying"));
}

export function twoFactorView(s: Extract<State, { phase: "twoFactor" }>): HTMLElement {
  if (s.settings.limitSignInStorage) draft.remember = false;
  const offered = s.twoFactor.providers;
  const duo = s.twoFactor.duo?.provider;
  const supported = PROVIDER_ORDER.filter(
    (p) => offered.includes(p) && (p !== TWO_FACTOR.WebAuthn || !!s.twoFactor.webauthn) && ((p !== TWO_FACTOR.Duo && p !== TWO_FACTOR.OrganizationDuo) || p === duo),
  );
  if (ui.provider === undefined || !supported.includes(ui.provider)) ui.provider = supported[0];
  const typed = supported.length > 0 && ui.provider !== TWO_FACTOR.WebAuthn && ui.provider !== duo;
  const remember = h("input", { type: "checkbox", checked: draft.remember, id: "remember", onchange: (e: Event) => (draft.remember = checkedOf(e)) });
  return h(
    "form",
    { class: "page", onsubmit: submitTwoFactor },
    h("div", { class: "top" }, h("button", { type: "button", class: "icon-btn", "aria-label": t("back"), onclick: () => void act({ type: "twoFactorCancel" }) }, icon("back")), h("h1", {}, t("twoFactorTitle"))),
    h("p", { class: "caption" }, t("twoFactorSubtitle", s.email)),
    twoFactorChips(s, supported, duo),
    ...twoFactorMethodBody(s, duo, typed),
    supported.length && !s.settings.limitSignInStorage ? h("label", { class: "row check-card", for: "remember" }, h("div", { class: "body" }, t("rememberDevice")), switchOf(remember)) : null,
    errorBox(),
    busyBar(),
    typed ? submitButton(t("continue")) : null,
  );
}

export function lockedView(s: Extract<State, { phase: "locked" }>): HTMLElement {
  const withPin = s.pinUnlock && !ui.usePassword;
  const onsubmit = (e: Event) => {
    e.preventDefault();
    const [password, pin] = [draft.password, draft.pin];
    draft.password = draft.pin = "";
    void act(withPin ? { type: "unlockPin", pin } : { type: "unlock", password }, t("busyUnlocking"));
  };
  const bio = s.biometric;
  return h(
    "form",
    { class: "page center", onsubmit },
    h("div", { class: "brand" }, h("h1", {}, t("lockedTitle")), h("p", {}, s.email), h("p", { class: "host" }, icon("globe"), host(s.serverUrl))),
    peeking(withPin ? field({ label: t("pin"), input: bound("pin", { type: "password", autocomplete: "off", required: true, spellcheck: false, "data-autofocus": "1" }) }) : passwordField("current-password")),
    errorBox(),
    busyBar(),
    h(
      "div",
      { class: "actions" },
      submitButton(t("unlock")),
      // Under the field, not over it: the rabbit and what is typed lead, and the other way in follows.
      bio ? h("button", { type: "button", class: "btn tonal wide", disabled: ui.busy, onclick: () => void unlockBiometric(bio) }, icon("fingerprint"), t("unlockWithBiometrics")) : null,
      s.pinUnlock ? h("button", { type: "button", class: "btn text", disabled: ui.busy, onclick: () => ((ui.usePassword = !ui.usePassword), (ui.error = undefined), render()) }, icon(withPin ? "key" : "hash"), t(withPin ? "useMasterPassword" : "usePin")) : null,
      bio && !inPanel && !inTab ? h("button", { type: "button", class: "btn text", disabled: ui.busy, onclick: () => void chrome.tabs.create({ url: location.href }) }, icon("external"), t("openInTab")) : null,
    ),
    // Leaving the account is not an unlock method: set apart and quieter.
    h("div", { class: "actions apart" }, h("button", { type: "button", class: `btn text small ${ui.armLogout ? "danger" : "quiet"}`, disabled: ui.busy, onclick: armedLogout }, icon("logout"), logoutLabel())),
  );
}

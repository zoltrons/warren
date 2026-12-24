// Shared popup/settings UI state, request bus, biometric/passkey auth helpers, and form primitives.
import type { ExportFormat, LoginRequest, Request, Response, State } from "../shared/messages.ts";
import { createBiometricCredential, getBiometricPrf } from "./biometric.ts";
import { type Child, errMsg, h, inputVal, isDoubleClick, labelled, newSession, plural, type Props, send, sessionNow, t } from "./dom.ts";
import { closeEmergency } from "./emergency.ts";
import { icon } from "./icons.ts";
import { passkeyAssertion } from "./login-passkey.ts";

export interface Ui {
  busy: boolean;
  /** Settings → Log out was clicked once: the next click within 4 s logs out. */
  armLogout?: boolean;
  busyLabel?: string;
  error?: string;
  info?: string;
  tab: "vault" | "generator" | "send" | "settings";
  editServer: boolean;
  reveal: boolean;
  provider?: number;
  /** WebAuthn was cancelled or failed: wait for a click instead of prompting again on every render. */
  webauthnPaused?: boolean;
  /** Locked view: master password instead of the PIN. */
  usePassword?: boolean;
  /** Settings: the page open (Settings lists the pages). */
  settingsPage?: "security" | "autofill" | "watchdog" | "vault" | "saving" | "appearance" | "account";
  /** Settings: the PIN form is open. */
  pinSetup?: boolean;
  /** Settings: the export form (master password) is open. */
  exporting?: boolean;
  exportFormat?: ExportFormat;
  /** Settings: a password-protected export waiting for its file password. */
  importing?: string;
  /** Other devices' login requests: fetched when the approval screen opens. */
  requests?: LoginRequest[];
  /** The login request screen is open (the heads-up's "Review", or the bell's row). */
  requestsOpen?: boolean;
  /** The one Review was clicked on; unset, the first. */
  reviewing?: string;
  /** Settings: the search box's text; rows that do not mention it are hidden. */
  settingsQuery?: string;
}

export const draft = { server: "", email: "", password: "", code: "", pin: "", remember: false, filePassword: "", addBlocked: "", addNeverSave: "" };
export const ui: Ui = { busy: false, tab: "vault", editServer: false, reveal: false };

let state: State | undefined;
/** Unlocks the screen has gone through (locks and account changes: dom.ts sessionNow). */
let unlocks = 0;
let renderFn: () => void = () => {};

export const getState = (): State | undefined => state;
export const setFallbackState = (s: State) => { state = s; };
export const setRenderer = (fn: () => void) => { renderFn = fn; };
export const render = (): void => renderFn();

// Fetched up front so the side panel button can call sidePanel.open synchronously in its click.
export let windowId: number | undefined;
export const setWindowId = (id: number | undefined) => { windowId = id; };
// `getCurrent()` is undefined in the action popup: only there can the system prompt close the window.
export let inTab = true;
export const setInTab = (v: boolean) => { inTab = v; };

export const stateEmail = (s?: State): string | undefined => (s && "email" in s ? s.email : undefined);
export const host = (url?: string) => (url ? new URL(url).host : "");

function clearFinishedChallenge(next: State): void {
  if (state?.phase === "twoFactor" && (next.phase !== "twoFactor" || state.email !== next.email)) {
    draft.code = "";
    draft.remember = false;
    ui.provider = undefined;
    ui.webauthnPaused = false;
  }
}

/**
 * Every State the popup shows comes through here, with when it was asked for. An answer asked before a lock never
 * opens the vault again, and one asked before an unlock never closes it (which would wipe what was done since, an
 * edited item): either way a newer answer is here already or on its way. A lock or another account also makes the
 * answers to everything else asked before it stale (dom.ts send).
 */
export function setState(next: State, asked = { locks: sessionNow(), unlocks }): void {
  const open = next.phase === "unlocked";
  if (open ? asked.locks !== sessionNow() : asked.unlocks !== unlocks) return;
  clearFinishedChallenge(next);
  if (state?.phase === "unlocked" && (!open || state.email !== next.email)) {
    newSession();
    // A master password or PIN typed in the session that ended (export, PIN setup) must not wait on the lock screen.
    draft.password = draft.pin = draft.filePassword = "";
    draft.addBlocked = draft.addNeverSave = "";
    ui.reveal = ui.exporting = ui.pinSetup = false;
    ui.importing = undefined;
    closeEmergency(); // a grantor's items and a typed takeover password belong to the session that ended
  } else if (state && state.phase !== "unlocked" && open) {
    unlocks++;
  }
  state = next;
}

/** A request answered with a State, applied through setState. */
export async function stateRequest(req: Request): Promise<Response> {
  const asked = { locks: sessionNow(), unlocks };
  let res = await send<State>(req, true);
  // A lock can race the first snapshot, before the popup has state to refresh on storage changes.
  if (!state && req.type === "getState" && !res.ok && res.code === "sessionExpired") {
    res = await send<State>({ type: "getState", passive: true }, true);
  }
  if (res.ok) setState(res.data, asked);
  return res;
}

export async function act(req: Request, busyLabel?: string): Promise<boolean> {
  Object.assign(ui, { busy: true, busyLabel, error: undefined, info: undefined });
  render();
  const res = await stateRequest(req);
  ui.busy = false;
  ui.busyLabel = undefined;
  if (!res.ok) ui.error = res.error;
  render();
  return res.ok;
}

let disarm: ReturnType<typeof setTimeout> | undefined;
/** Logging out drops the local vault, PIN and biometric setup: one stray click must not do it, so it takes two. */
export function armedLogout() {
  // Disarmed on use, so the next session starts unarmed (ui outlives a logout).
  if (ui.armLogout) {
    if (isDoubleClick()) return;
    ui.armLogout = false;
    void act({ type: "logout" });
    return;
  }
  ui.armLogout = true;
  render();
  // The label names the offline saves a logout drops: one may have been made since this popup asked for the state.
  void stateRequest({ type: "getState", passive: true }).then(render);
  clearTimeout(disarm); // one from before a logout and a quick login would end this question early
  disarm = setTimeout(() => {
    if (!ui.armLogout) return;
    ui.armLogout = false;
    render();
  }, 4000);
}

export function logoutLabel(): string {
  if (!ui.armLogout) return t("logOut");
  const unsent = state && "unsent" in state ? state.unsent : undefined;
  return unsent ? plural("confirmLogOutUnsent", unsent) : t("confirmLogOut");
}

/** The server's challenge, the passkey's assertion and PRF output here, then the login in the worker. */
export async function loginWithPasskey(): Promise<void> {
  Object.assign(ui, { busy: true, busyLabel: t("busyVerifying"), error: undefined, info: undefined });
  render();
  const start = await send<{ options: Record<string, unknown>; token: string; server: string }>({ type: "passkeyLoginStart" });
  try {
    if (!start.ok) throw new Error(start.error);
    const assertion = await passkeyAssertion(start.data.options);
    await act({ type: "passkeyLogin", server: start.data.server, token: start.data.token, ...assertion }, t("busyLoggingIn"));
  } catch (e) {
    Object.assign(ui, { busy: false, busyLabel: undefined, error: errMsg(e) });
    render();
  }
}

export async function setupBiometric(): Promise<void> {
  const email = stateEmail(state);
  if (!email) return;
  Object.assign(ui, { busy: true, busyLabel: t("busyBiometric"), error: undefined, info: undefined });
  render();
  try {
    const credential = await createBiometricCredential(email);
    if (await act({ type: "setBiometric", ...credential })) {
      ui.info = t("biometricEnabled");
      render();
    }
  } catch (e) {
    Object.assign(ui, { busy: false, busyLabel: undefined, error: errMsg(e) });
    render();
  }
}

export async function disableBiometric(): Promise<void> {
  if (await act({ type: "removeBiometric" })) {
    ui.info = t("biometricRemoved");
    render();
  }
}

/** Locked screen: biometric assertion, then the PRF-wrapped user key in the crypto worker. */
export async function unlockBiometric(bio: { credentialId: string; prfSalt: string }): Promise<void> {
  Object.assign(ui, { busy: true, busyLabel: t("busyVerifying"), error: undefined, info: undefined });
  render();
  try {
    const prf = await getBiometricPrf(bio.credentialId, bio.prfSalt);
    await act({ type: "unlockBiometric", prf });
  } catch (e) {
    Object.assign(ui, { busy: false, busyLabel: undefined, error: errMsg(e) });
    render();
  }
}

// ---------- form primitives ----------

export function field(opts: { label: string; input: HTMLInputElement | HTMLSelectElement; trailing?: Child; extraClass?: string }) {
  return labelled(`f-${opts.label.replace(/\W+/g, "-").toLowerCase()}`, opts.label, opts.input, opts.trailing, `stacked ${opts.extraClass ?? ""}`);
}

export function bound(key: "server" | "email" | "password" | "code" | "pin" | "addBlocked" | "addNeverSave", props: Props) {
  return h("input", { ...props, value: draft[key], disabled: ui.busy, oninput: (e: Event) => (draft[key] = inputVal(e)) });
}

export function passwordField(autocomplete: string) {
  const input = bound("password", {
    type: ui.reveal ? "text" : "password",
    autocomplete,
    required: true,
    spellcheck: false,
    "data-autofocus": draft.email || autocomplete === "current-password" ? "1" : undefined,
  });
  const toggle = h(
    "button",
    { type: "button", class: "icon-btn", "aria-label": t(ui.reveal ? "hidePassword" : "showPassword"), onclick: () => ((ui.reveal = !ui.reveal), render()) },
    icon(ui.reveal ? "eyeOff" : "eye"),
  );
  return field({ label: t("masterPassword"), input, trailing: toggle });
}

export const errorBox = (): Child => (ui.error ? h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, ui.error)) : null);
export const busyBar = (): Child => (ui.busy ? h("div", {}, h("div", { class: "progress" }), ui.busyLabel ? h("p", { class: "note" }, ui.busyLabel) : null) : null);
export const submitButton = (label: string) => h("button", { type: "submit", class: "btn filled wide", disabled: ui.busy }, label);
export const brand = (title: string, subtitle?: Child) =>
  h("div", { class: "brand" }, h("h1", {}, title), subtitle ? h("p", {}, subtitle) : null);

// Settings tab of the popup / side panel: autofill, security, appearance, vault, account, about sections.
import { AUTO_LOCK_CHOICES, CLEAR_CLIPBOARD_CHOICES, type ClearClipboardDelay, URI_MATCH, URI_MATCH_ADVANCED } from "../shared/constants.ts";
import type { Settings, SignupUsernames, State } from "../shared/messages.ts";
import { applyTheme, checkedOf, type Child, h, inPanel, inputVal, leave, plural, type Props, rowOf, savedTheme, setUiPref, switchOf, t, THEMES, uiPref, when, WIDTHS, withChevron, withReveal } from "./dom.ts";
import { openEmergency } from "./emergency.ts";
import { icon } from "./icons.ts";
import { act, armedLogout, bound, busyBar, disableBiometric, draft, errorBox, host, inTab, render, setupBiometric, ui, windowId } from "./popup-state.ts";
import { exportImportRows, filterSettings, loginPasskeySection, row, settingsSearch, settingsSection, syncNow } from "./settings-data.ts";
import { uriMatchLabel } from "./vault-edit.ts";
import { clearOpened, hasOpened, iconButton, recentShown, setRecentShown } from "./vault-shared.ts";

export { retryLoginPasskeys, row } from "./settings-data.ts";

type Unlocked = Extract<State, { phase: "unlocked" }>;
let pinLock = true; // PIN setup: ask for the master password after a browser restart

function autoLockLabel(m: number): string {
  if (m < 0) return t("autoLockRestart");
  return m < 60 ? t("minutes", String(m)) : t("hours", String(m / 60));
}

const openExternal = (url: string) => void chrome.tabs.create({ url });

const toggle = (label: string, checked: boolean, onchange: (box: HTMLInputElement) => void) =>
  switchOf(h("input", { type: "checkbox", checked, "aria-label": label, onchange: (e: Event) => { if (e.target instanceof HTMLInputElement) onchange(e.target); } }));

/** A row to type a website into; the worker turns it into a host name or refuses it. */
const hostForm = (label: string, key: "addBlocked" | "addNeverSave") =>
  h(
    "form",
    {
      class: "row",
      onsubmit: (e: Event) => {
        e.preventDefault();
        const value = draft[key].trim();
        if (!value) return;
        draft[key] = "";
        void act({ type: "setSettings", [key]: value });
      },
    },
    bound(key, { type: "text", inputmode: "url", autocomplete: "off", spellcheck: false, "aria-label": label, placeholder: "example.com" }),
    h("button", { type: "submit", class: "btn tonal small", disabled: ui.busy }, label),
  );

const boolRow = (
  settings: Settings,
  key: "inlineMenu" | "inlineMenuCards" | "inlineMenuIdentities" | "showCardsOnTab" | "showIdentitiesOnTab" | "quickActionMenus" | "autoCopyTotp" | "contextMenu" | "badgeCounter" | "leakWatch" | "phishingWarnings" | "lookalikeWarnings" | "savePrompt" | "autosubmit" | "autofillOnPageLoad" | "favicons" | "lockOnSystemLock",
  titleKey: string,
  hintKey?: string,
  extra: Props = {},
) => row(t(titleKey), hintKey ? t(hintKey) : undefined, toggle(t(titleKey), settings[key], (b) => void act({ type: "setSettings", [key]: b.checked })), extra);

function onOptionalPermToggle(permissions: chrome.runtime.ManifestPermission[], type: "setDefaultManager" | "setBasicAuth") {
  return (box: HTMLInputElement) => {
    if (!box.checked) return void act({ type, enabled: false });
    chrome.permissions.request({ permissions }).then(
      (granted) => (granted ? void act({ type, enabled: true }) : ((box.checked = false), (ui.error = t("errPermissionDenied")), render())),
      (err: unknown) => ((box.checked = false), (ui.error = String(err)), render()),
    );
  };
}
const onDefaultManagerToggle = onOptionalPermToggle(["privacy"], "setDefaultManager");
const onBasicAuthToggle = onOptionalPermToggle(["webRequest", "webRequestAuthProvider"], "setBasicAuth");

const SIGNUP_LABELS: Record<SignupUsernames, [string, string]> = {
  private: ["signupUsernamesPrivate", "signupUsernamesPrivateHint"],
  usual: ["signupUsernamesUsual", "signupUsernamesUsualHint"],
  off: ["signupUsernamesOff", "signupUsernamesOffHint"],
};
const SIGNUP_CHOICES: readonly SignupUsernames[] = ["private", "usual", "off"];
const isSignupChoice = (v: string): v is SignupUsernames => v === "private" || v === "usual" || v === "off";

function autofillSection(s: Unlocked): HTMLElement {
  const cfg = s.settings;
  const signupSelect = withChevron(
    h(
      "select",
      { "aria-label": t("signupUsernames"), onchange: (e: Event) => { const v = inputVal(e); if (isSignupChoice(v)) void act({ type: "setSettings", signupUsernames: v }); } },
      ...SIGNUP_CHOICES.map((v) => h("option", { value: v, selected: v === cfg.signupUsernames }, t(SIGNUP_LABELS[v][0]))),
    ),
  );
  return settingsSection(
    t("autofill"),
    h(
      "div",
      { class: "group" },
      boolRow(cfg, "inlineMenu", "inlineMenu", "inlineMenuHint"),
      cfg.inlineMenu
        ? row(
            t("inlineMenuTrigger"),
            undefined,
            withChevron(
              h(
                "select",
                { "aria-label": t("inlineMenuTrigger"), onchange: (e: Event) => { const v = inputVal(e); if (v === "focus" || v === "icon") void act({ type: "setSettings", inlineMenuTrigger: v }); } },
                h("option", { value: "focus", selected: cfg.inlineMenuTrigger === "focus" }, t("inlineMenuTriggerFocus")),
                h("option", { value: "icon", selected: cfg.inlineMenuTrigger === "icon" }, t("inlineMenuTriggerIcon")),
              ),
            ),
            { class: "row nested" },
          )
        : null,
      cfg.inlineMenu ? boolRow(cfg, "inlineMenuCards", "inlineMenuCards", undefined, { class: "row nested" }) : null,
      cfg.inlineMenu ? boolRow(cfg, "inlineMenuIdentities", "inlineMenuIdentities", undefined, { class: "row nested" }) : null,
      boolRow(cfg, "showCardsOnTab", "showCardsOnTab"),
      boolRow(cfg, "showIdentitiesOnTab", "showIdentitiesOnTab"),
      boolRow(cfg, "quickActionMenus", "quickActionMenus", "quickActionMenusHint"),
      boolRow(cfg, "autoCopyTotp", "autoCopyTotp", "autoCopyTotpHint"),
      boolRow(cfg, "contextMenu", "enableContextMenu"),
      boolRow(cfg, "badgeCounter", "badgeCounter", "badgeCounterHint"),
      boolRow(cfg, "savePrompt", "savePrompt", "savePromptHint"),
      row(t("signupUsernames"), t(SIGNUP_LABELS[cfg.signupUsernames][1]), signupSelect),
      cfg.neverSave.length
        ? row(plural("neverSaveSites", cfg.neverSave.length), undefined, h("button", { type: "button", class: "btn text small", onclick: () => void act({ type: "setSettings", clearNeverSave: true }) }, t("clear")))
        : null,
      ...cfg.neverSave.map((h0) => row(h0, undefined, iconButton("close", t("removeNeverSave", h0), (e) => leave(rowOf(e), () => void act({ type: "setSettings", removeNeverSave: h0 }))))),
      cfg.savePrompt ? hostForm(t("addNeverSave"), "addNeverSave") : null,
      row(t("defaultManager"), t("defaultManagerHint"), toggle(t("defaultManager"), cfg.defaultManager, onDefaultManagerToggle)),
      row(t("basicAuth"), t("basicAuthHint"), toggle(t("basicAuth"), cfg.basicAuth, onBasicAuthToggle)),
      row(t("attentionBanner"), t("attentionBannerHint"), toggle(t("attentionBanner"), uiPref("attentionBanner") === "on", (b) => setUiPref("attentionBanner", b.checked ? "on" : "off"))),
      row(t("breachOnSave"), t("breachOnSaveHint"), toggle(t("breachOnSave"), uiPref("breachSave") === "on", (b) => setUiPref("breachSave", b.checked ? "on" : "off"))),
      boolRow(cfg, "leakWatch", "leakWatch", "leakWatchHint"),
      boolRow(cfg, "phishingWarnings", "phishingWarnings", "phishingWarningsHint"),
      boolRow(cfg, "lookalikeWarnings", "lookalikeWarnings", "lookalikeWarningsHint"),
      boolRow(cfg, "autosubmit", "autosubmit", "autosubmitHint"),
    ),
  );
}

const isClearDelay = (v: string): v is ClearClipboardDelay => (CLEAR_CLIPBOARD_CHOICES as readonly string[]).includes(v);
const URI_MATCH_LIST = [URI_MATCH.Domain, URI_MATCH.Host, URI_MATCH.Exact, URI_MATCH.Never, URI_MATCH.StartsWith, URI_MATCH.RegularExpression];

function pageLoadSection(cfg: Settings): HTMLElement {
  return settingsSection(
    t("autofillOnPageLoad"),
    h(
      "div",
      { class: "group" },
      boolRow(cfg, "autofillOnPageLoad", "autofillOnPageLoad", "autofillOnPageLoadHint"),
      cfg.autofillOnPageLoad
        ? row(
            t("autofillOnPageLoadDefault"),
            t("autofillOnPageLoadDefaultHint"),
            withChevron(
              h(
                "select",
                { "aria-label": t("autofillOnPageLoadDefault"), onchange: (e: Event) => void act({ type: "setSettings", autofillOnPageLoadDefault: inputVal(e) === "true" }) },
                h("option", { value: "true", selected: cfg.autofillOnPageLoadDefault }, t("on")),
                h("option", { value: "false", selected: !cfg.autofillOnPageLoadDefault }, t("off")),
              ),
            ),
          )
        : null,
    ),
  );
}

function additionalSection(cfg: Settings): HTMLElement {
  return settingsSection(
    t("additionalOptions"),
    h(
      "div",
      { class: "group" },
      row(
        t("clearClipboard"),
        t("clearClipboardDesc"),
        withChevron(
          h(
            "select",
            { "aria-label": t("clearClipboard"), onchange: (e: Event) => { const v = inputVal(e); if (isClearDelay(v)) void act({ type: "setSettings", clearClipboardDelay: v }); } },
            ...CLEAR_CLIPBOARD_CHOICES.map((v) => h("option", { value: v, selected: v === cfg.clearClipboardDelay }, t(v))),
          ),
        ),
      ),
      row(
        t("defaultUriMatchDetection"),
        t(URI_MATCH_ADVANCED.includes(cfg.defaultUriMatch) ? "uriMatchDefaultAdvancedHint" : "uriMatchDefaultHint"),
        withChevron(
          h(
            "select",
            { "aria-label": t("defaultUriMatchDetection"), onchange: (e: Event) => void act({ type: "setSettings", defaultUriMatch: Number(inputVal(e)) }) },
            ...URI_MATCH_LIST.map((m) => h("option", { value: String(m), selected: m === cfg.defaultUriMatch }, uriMatchLabel(m))),
          ),
        ),
      ),
    ),
  );
}

function blockedSection(cfg: Settings): HTMLElement {
  return settingsSection(
    t("blockedSites"),
    h("p", { class: "caption" }, t("blockedSitesHint")),
    h(
      "div",
      { class: "group" },
      ...cfg.blocked.map((h0) => row(h0, undefined, iconButton("close", t("unblockSite", h0), (e) => leave(rowOf(e), () => void act({ type: "setSettings", removeBlocked: h0 }))))),
      hostForm(t("blockSite"), "addBlocked"),
    ),
  );
}

function accountSection(s: Unlocked): HTMLElement {
  const wid = windowId;
  return settingsSection(
    t("account"),
    h(
      "div",
      { class: "group" },
      row(s.email, t("loggedIn")),
      row(host(s.serverUrl), s.serverVersion ? t("serverVersion", s.serverVersion) : undefined),
    ),
    s.weakKdf ? h("div", { class: "notice warn" }, icon("shield"), h("div", {}, t("weakKdf"))) : null,
    h(
      "div",
      { class: "group" },
      inPanel || wid === undefined
        ? null
        : row(
            t("openSidePanel"),
            undefined,
            icon("panel"),
            // sidePanel.open needs the user gesture, so no await before it.
            { type: "button", onclick: () => void chrome.sidePanel.open({ windowId: wid }).then(() => window.close(), (e: unknown) => ((ui.error = String(e)), render())) },
            "button",
          ),
      // The OS biometric prompt can close the action popup; setup and unlock also work in a tab.
      !inPanel && !inTab ? row(t("openInTab"), t("openInTabHint"), icon("external"), { type: "button", onclick: () => void chrome.tabs.create({ url: location.href }) }, "button") : null,
      row(ui.armLogout ? t("confirmLogOut") : t("logOut"), undefined, icon("logout"), { type: "button", class: "row danger", onclick: armedLogout }, "button"),
    ),
  );
}

function pinSetupRows(s: Unlocked): Child[] {
  if (!ui.pinSetup || s.pinSet) return [];
  return [
    s.settings.limitSignInStorage ? null : row(t("pinLockOnRestart"), t("pinLockOnRestartHint"), toggle(t("pinLockOnRestart"), pinLock, (b) => (pinLock = b.checked))),
    h(
      "form",
      {
        class: "row",
        onsubmit: (e: Event) => {
          e.preventDefault();
          const pin = draft.pin;
          draft.pin = "";
          void act({ type: "setPin", pin, pinOnly: !s.settings.limitSignInStorage && !pinLock }).then((ok) => {
            if (ok) ui.pinSetup = false;
            render();
          });
        },
      },
      withReveal(h("input", { type: "password", autocomplete: "off", required: true, "data-autofocus": "1", "aria-label": t("pin"), placeholder: t("pin"), value: draft.pin, oninput: (e: Event) => (draft.pin = inputVal(e)) })),
      h("button", { type: "submit", class: "btn tonal small", disabled: ui.busy }, t("setPin")),
    ),
  ];
}

function securitySection(s: Unlocked): HTMLElement {
  const autoLockSelect = h(
    "select",
    { "aria-label": t("autoLock"), onchange: (e: Event) => void act({ type: "setSettings", autoLockMinutes: Number(inputVal(e)) }) },
    ...AUTO_LOCK_CHOICES.map((m) => h("option", { value: String(m), selected: m === s.settings.autoLockMinutes }, autoLockLabel(m))),
  );
  const timeoutSelect = h(
    "select",
    { "aria-label": t("timeoutAction"), onchange: (e: Event) => void act({ type: "setSettings", timeoutAction: inputVal(e) === "logout" ? "logout" : "lock" }) },
    h("option", { value: "lock", selected: s.settings.timeoutAction === "lock" }, t("lock")),
    h("option", { value: "logout", selected: s.settings.timeoutAction === "logout" }, t("logOut")),
  );
  const onPinToggle = (b: HTMLInputElement) => {
    if (b.checked) {
      pinLock = true;
      ui.pinSetup = true;
      return render();
    }
    if (s.pinSet) return void act({ type: "setPin" });
    ui.pinSetup = false;
    draft.pin = "";
    render();
  };
  return settingsSection(
    t("security"),
    h(
      "div",
      { class: "group" },
      row(t("lockNow"), undefined, icon("lock"), { class: "row action-row", type: "button", onclick: () => void act({ type: "lock" }) }, "button"),
      row(t("emergencyAccess"), t("emergencyAccessSub"), icon("chevron"), { type: "button", onclick: () => openEmergency({ rerender: render }) }, "button"),
      row(t("manualFillPreset"), t("manualFillHint"), h("button", { type: "button", class: "btn tonal small", disabled: ui.busy,
        onclick: () => void act({ type: "applyManualFill" }) }, t("applyManualFill"))),
      row(t("limitSignInStorage"), t("limitSignInStorageHint"), toggle(t("limitSignInStorage"), s.settings.limitSignInStorage,
        (b) => void act({ type: "setSignInStorage", limited: b.checked }))),
      row(t("autoLock"), undefined, withChevron(autoLockSelect)),
      row(t("timeoutAction"), undefined, withChevron(timeoutSelect)),
      boolRow(s.settings, "lockOnSystemLock", "lockOnSystemLock"),
      // Switching off before a PIN was saved only closes the setup form; there is nothing to remove yet.
      row(t("unlockWithPin"), t("unlockWithPinHint"), toggle(t("unlockWithPin"), s.pinSet || !!ui.pinSetup, onPinToggle)),
      ...pinSetupRows(s),
      row(t("biometricUnlock"), t("biometricUnlockHint"), toggle(t("biometricUnlock"), !!s.biometric, (b) => void (b.checked ? setupBiometric() : disableBiometric()))),
    ),
  );
}

function appearanceSection(s: Unlocked): HTMLElement {
  return settingsSection(
    t("appearance"),
    h(
      "div",
      { class: "group" },
      row(
        t("theme"),
        undefined,
        withChevron(
          h(
            "select",
            { "aria-label": t("theme"), onchange: (e: Event) => { localStorage.setItem("theme", inputVal(e)); applyTheme(); } },
            ...THEMES.map((v) => h("option", { value: v, selected: v === savedTheme() }, t(`theme_${v}`))),
          ),
        ),
      ),
      row(
        t("extensionWidth"),
        undefined,
        withChevron(
          h(
            "select",
            { "aria-label": t("extensionWidth"), onchange: (e: Event) => setUiPref("width", inputVal(e)) },
            ...WIDTHS.map((v) => h("option", { value: v, selected: v === uiPref("width") }, t(`width_${v}`))),
          ),
        ),
      ),
      row(t("compactMode"), undefined, toggle(t("compactMode"), uiPref("compact") === "on", (b) => setUiPref("compact", b.checked ? "on" : "off"))),
      row(t("showAnimations"), undefined, toggle(t("showAnimations"), uiPref("motion") === "on", (b) => setUiPref("motion", b.checked ? "on" : "off"))),
      boolRow(s.settings, "favicons", "favicons", "faviconsHint"),
    ),
  );
}

function clearRecent() {
  void clearOpened().then((r) => {
    if (r.ok) ui.info = t("recentCleared");
    else ui.error = r.error;
    render();
  });
}

function vaultSection(s: Unlocked): HTMLElement {
  return settingsSection(
    t("vault"),
    h(
      "div",
      { class: "group" },
      // The row is the button: its name was said twice, once as the title and once on a button beside it.
      row(t("syncNow"), s.syncedAt ? t("lastSync", when(s.syncedAt)) : t("lastSync", t("never")), icon("refresh"), { type: "button", disabled: ui.busy, onclick: () => void syncNow() }, "button"),
      row(
        t("showRecent"),
        t("showRecentHint"),
        h(
          "span",
          { class: "trailing" },
          // Only when there is something to clear: a greyed-out Clear beside the switch explained nothing.
          hasOpened() ? h("button", { type: "button", class: "btn text small", onclick: clearRecent }, t("clear")) : null,
          switchOf(h("input", { type: "checkbox", checked: recentShown(), "aria-label": t("showRecent"), onchange: (e: Event) => (setRecentShown(checkedOf(e)), render()) })),
        ),
      ),
      ...exportImportRows(),
    ),
  );
}

function aboutSection(s: Unlocked): HTMLElement {
  return settingsSection(
    t("about"),
    h(
      "div",
      { class: "group" },
      row(t("version"), chrome.runtime.getManifest().version),
      row(t("helpCenter"), undefined, icon("external"), { type: "button", onclick: () => openExternal("https://github.com/zoltrons/warren#readme") }, "button"),
      s.serverUrl ? row(t("webVault"), [host(s.serverUrl), s.webVaultVersion].filter(Boolean).join(" · "), icon("external"), { type: "button", onclick: () => openExternal(`${s.serverUrl}/#/`) }, "button") : null,
    ),
    h("p", { class: "note" }, t("disclaimer")),
  );
}

function settingsFeedback(): Child {
  if (!ui.busy && !ui.error) return null;
  return h("div", { class: "settings-feedback" }, busyBar(), errorBox());
}

export function settingsTab(s: Unlocked): HTMLElement {
  const page = h(
    "div",
    { class: "page" },
    h("div", { class: "top" }, h("h1", {}, t("settings"))),
    settingsSearch(),
    settingsFeedback(),
    ui.info ? h("div", { class: "notice info", role: "status" }, icon("check"), h("div", {}, ui.info)) : null,
    h("p", { class: "empty settings-none", role: "status", hidden: true }, t("noMatchingSettings")),
    autofillSection(s),
    pageLoadSection(s.settings),
    additionalSection(s.settings),
    blockedSection(s.settings),
    accountSection(s),
    securitySection(s),
    loginPasskeySection(),
    appearanceSection(s),
    vaultSection(s),
    aboutSection(s),
  );
  filterSettings(page, ui.settingsQuery ?? "");
  return page;
}

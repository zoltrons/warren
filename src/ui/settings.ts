// Settings tab of the popup / side panel: a list of pages (security, autofill, security watchdog, vault, saving,
// appearance, account) and a search across all of them.
import { AUTO_LOCK_CHOICES, CLEAR_CLIPBOARD_CHOICES, type ClearClipboardDelay, URI_MATCH, URI_MATCH_ADVANCED } from "../shared/constants.ts";
import type { Settings, SignupUsernames, State } from "../shared/messages.ts";
import { type Child, h, inputVal, leave, plural, rowOf, setUiPref, t, uiPref, withChevron, withReveal } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { act, bound, busyBar, disableBiometric, draft, errorBox, render, setupBiometric, type Ui, ui } from "./popup-state.ts";
import { boolRow, filterSettings, loginPasskeySection, row, settingsSearch, settingsSection, toggle } from "./settings-data.ts";
import { aboutSection, accountSection, appearanceSection, vaultSection } from "./settings-general.ts";
import { uriMatchLabel } from "./vault-edit.ts";
import { type Ctx, iconButton, open, st, topBar } from "./vault-shared.ts";

export { retryLoginPasskeys, row } from "./settings-data.ts";

type Unlocked = Extract<State, { phase: "unlocked" }>;
let pinLock = true; // PIN setup: ask for the master password after a browser restart

function autoLockLabel(m: number): string {
  if (m < 0) return t("autoLockRestart");
  return m < 60 ? t("minutes", String(m)) : t("hours", String(m / 60));
}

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

function signupRow(cfg: Settings): HTMLElement {
  const select = withChevron(
    h(
      "select",
      { "aria-label": t("signupUsernames"), onchange: (e: Event) => { const v = inputVal(e); if (isSignupChoice(v)) void act({ type: "setSettings", signupUsernames: v }); } },
      ...SIGNUP_CHOICES.map((v) => h("option", { value: v, selected: v === cfg.signupUsernames }, t(SIGNUP_LABELS[v][0]))),
    ),
  );
  return row(t("signupUsernames"), t(SIGNUP_LABELS[cfg.signupUsernames][1]), select);
}

function menusSection(cfg: Settings): HTMLElement {
  return settingsSection(
    t("settingsMenus"),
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
      boolRow(cfg, "contextMenu", "enableContextMenu"),
      boolRow(cfg, "badgeCounter", "badgeCounter", "badgeCounterHint"),
      boolRow(cfg, "showCardsOnTab", "showCardsOnTab"),
      boolRow(cfg, "showIdentitiesOnTab", "showIdentitiesOnTab"),
    ),
  );
}

function savingSection(cfg: Settings): HTMLElement {
  return settingsSection(
    t("settingsSaving"),
    h(
      "div",
      { class: "group" },
      boolRow(cfg, "savePrompt", "savePrompt", "savePromptHint"),
      signupRow(cfg),
      cfg.neverSave.length
        ? row(plural("neverSaveSites", cfg.neverSave.length), undefined, h("button", { type: "button", class: "btn text small", onclick: () => void act({ type: "setSettings", clearNeverSave: true }) }, t("clear")))
        : null,
      ...cfg.neverSave.map((h0) => row(h0, undefined, iconButton("close", t("removeNeverSave", h0), (e) => leave(rowOf(e), () => void act({ type: "setSettings", removeNeverSave: h0 }))))),
      cfg.savePrompt ? hostForm(t("addNeverSave"), "addNeverSave") : null,
    ),
  );
}

/** The vault's security report, and the checks that feed it or warn on a page. */
function watchdogSection(cfg: Settings, ctx: Ctx): HTMLElement {
  const openScreen = (kind: "report" | "duplicates") => () => (open(ctx, { kind }), (st.trail = ["settings"]), ctx.goto("vault"));
  return settingsSection(
    t("settingsWatchdog"),
    h(
      "div",
      { class: "group" },
      row(t("securityReport"), t("settingsReportHint"), icon("chevron"), { type: "button", onclick: openScreen("report") }, "button"),
      row(t("duplicates"), t("settingsDuplicatesHint"), icon("chevron"), { type: "button", onclick: openScreen("duplicates") }, "button"),
    ),
    h(
      "div",
      { class: "group" },
      boolRow(cfg, "leakWatch", "leakWatch", "leakWatchHint"),
      row(t("breachOnSave"), t("breachOnSaveHint"), toggle(t("breachOnSave"), uiPref("breachSave") === "on", (b) => setUiPref("breachSave", b.checked ? "on" : "off"))),
      row(t("attentionBanner"), t("attentionBannerHint"), toggle(t("attentionBanner"), uiPref("attentionBanner") === "on", (b) => setUiPref("attentionBanner", b.checked ? "on" : "off"))),
      boolRow(cfg, "phishingWarnings", "phishingWarnings", "phishingWarningsHint"),
      boolRow(cfg, "lookalikeWarnings", "lookalikeWarnings", "lookalikeWarningsHint"),
    ),
  );
}

const isClearDelay = (v: string): v is ClearClipboardDelay => (CLEAR_CLIPBOARD_CHOICES as readonly string[]).includes(v);
const URI_MATCH_LIST = [URI_MATCH.Domain, URI_MATCH.Host, URI_MATCH.Exact, URI_MATCH.Never, URI_MATCH.StartsWith, URI_MATCH.RegularExpression];

function fillingSection(cfg: Settings): HTMLElement {
  return settingsSection(
    t("settingsFilling"),
    h(
      "div",
      { class: "group" },
      boolRow(cfg, "autoCopyTotp", "autoCopyTotp", "autoCopyTotpHint"),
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
            { class: "row nested" },
          )
        : null,
      boolRow(cfg, "autosubmit", "autosubmit", "autosubmitHint"),
      row(t("defaultManager"), t("defaultManagerHint"), toggle(t("defaultManager"), cfg.defaultManager, onDefaultManagerToggle)),
      row(t("basicAuth"), t("basicAuthHint"), toggle(t("basicAuth"), cfg.basicAuth, onBasicAuthToggle)),
      uriMatchRow(cfg),
      row(t("manualFillPreset"), t("manualFillHint"), h("button", { type: "button", class: "btn tonal small", disabled: ui.busy,
        onclick: () => void act({ type: "applyManualFill" }) }, t("applyManualFill"))),
    ),
  );
}

const clipboardRow = (cfg: Settings) =>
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
  );

const uriMatchRow = (cfg: Settings) =>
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
  );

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

function lockSection(s: Unlocked): HTMLElement {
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
  return settingsSection(
    t("security"),
    h(
      "div",
      { class: "group" },
      row(t("lockNow"), undefined, icon("lock"), { class: "row action-row", type: "button", onclick: () => void act({ type: "lock" }) }, "button"),
      row(t("autoLock"), undefined, withChevron(autoLockSelect)),
      row(t("timeoutAction"), undefined, withChevron(timeoutSelect)),
      boolRow(s.settings, "lockOnSystemLock", "lockOnSystemLock"),
      clipboardRow(s.settings),
    ),
  );
}

function unlockSection(s: Unlocked): HTMLElement {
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
    t("settingsUnlocking"),
    h(
      "div",
      { class: "group" },
      // Switching off before a PIN was saved only closes the setup form; there is nothing to remove yet.
      row(t("unlockWithPin"), t("unlockWithPinHint"), toggle(t("unlockWithPin"), s.pinSet || !!ui.pinSetup, onPinToggle)),
      ...pinSetupRows(s),
      row(t("biometricUnlock"), t("biometricUnlockHint"), toggle(t("biometricUnlock"), !!s.biometric, (b) => void (b.checked ? setupBiometric() : disableBiometric()))),
      row(t("limitSignInStorage"), t("limitSignInStorageHint"), toggle(t("limitSignInStorage"), s.settings.limitSignInStorage,
        (b) => void act({ type: "setSignInStorage", limited: b.checked }))),
    ),
  );
}

function settingsFeedback(): Child {
  if (!ui.busy && !ui.error) return null;
  return h("div", { class: "settings-feedback" }, busyBar(), errorBox());
}

type Page = Exclude<Ui["settingsPage"], undefined>;

/** The settings, a page each; the first screen lists the pages, and a search looks through all of them at once. */
// Ordered by weight and use: locking and filling first, how it looks and the account last.
const PAGES: readonly { page: Page; title: string; icon: IconName; sections: (s: Unlocked, ctx: Ctx) => Child[] }[] = [
  { page: "security", title: "security", icon: "lock", sections: (s) => [lockSection(s), unlockSection(s), loginPasskeySection()] },
  { page: "autofill", title: "autofill", icon: "fill", sections: (s) => [menusSection(s.settings), fillingSection(s.settings), blockedSection(s.settings)] },
  { page: "watchdog", title: "settingsWatchdog", icon: "shield", sections: (s, ctx) => [watchdogSection(s.settings, ctx)] },
  { page: "vault", title: "vault", icon: "vault", sections: (s) => [vaultSection(s)] },
  { page: "saving", title: "settingsSaving", icon: "addCircle", sections: (s) => [savingSection(s.settings)] },
  { page: "appearance", title: "appearance", icon: "tune", sections: (s) => [appearanceSection(s)] },
  { page: "account", title: "account", icon: "user", sections: (s) => [accountSection(s), aboutSection(s)] },
];

const infoNotice = (): Child => (ui.info ? h("div", { class: "notice info", role: "status" }, icon("check"), h("div", {}, ui.info)) : null);

function openPage(page: Page | undefined) {
  Object.assign(ui, { settingsPage: page, pinSetup: false, exporting: false, info: undefined, error: undefined });
  render();
}

function pageScreen(s: Unlocked, ctx: Ctx, p: (typeof PAGES)[number]): HTMLElement {
  const title = t(p.title);
  const page = h("div", { class: "page" }, topBar(iconButton("back", t("back"), () => openPage(undefined)), h("h1", { class: "grow" }, title)), settingsFeedback(), infoNotice(), ...p.sections(s, ctx));
  // A block named like its page (Security on Security) would say the title twice; a search still shows the name.
  for (const el of page.querySelectorAll(".section-title")) if (el.textContent === title) el.remove();
  return page;
}

const pageRow = (p: (typeof PAGES)[number]) =>
  h("button", { type: "button", class: "row", onclick: () => openPage(p.page) },
    icon(p.icon), h("div", { class: "body" }, h("span", { class: "title" }, t(p.title)), h("span", { class: "sub wrap" }, t(`settingsSub_${p.page}`))), icon("chevron"));

export function settingsTab(s: Unlocked, ctx: Ctx): HTMLElement {
  const shown = PAGES.find((p) => p.page === ui.settingsPage);
  if (shown) return pageScreen(s, ctx, shown);
  const page = h(
    "div",
    { class: "page" },
    h("div", { class: "top" }, h("h1", {}, t("settings"))),
    settingsSearch(),
    settingsFeedback(),
    infoNotice(),
    h("div", { class: "empty settings-none", role: "status", hidden: true }, icon("search"), h("strong", {}, t("noMatchingSettings"))),
    h("div", { class: "group settings-nav" }, ...PAGES.map(pageRow)),
    // Every page's rows, hidden until a search shows the ones that match.
    ...PAGES.flatMap((p) => p.sections(s, ctx)),
  );
  filterSettings(page, ui.settingsQuery ?? "");
  return page;
}

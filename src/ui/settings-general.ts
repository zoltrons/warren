// Settings pages that are not about filling or locking: appearance, vault, account (with emergency access) and about.
import type { State } from "../shared/messages.ts";
import { applyTheme, checkedOf, h, inPanel, inputVal, savedTheme, setUiPref, switchOf, t, THEMES, uiPref, when, WIDTHS, withChevron } from "./dom.ts";
import { openEmergency } from "./emergency.ts";
import { icon } from "./icons.ts";
import { armedLogout, host, inTab, render, ui, windowId } from "./popup-state.ts";
import { boolRow, exportImportRows, row, settingsSection, syncNow, toggle } from "./settings-data.ts";
import { clearOpened, hasOpened, recentShown, setRecentShown } from "./vault-shared.ts";

type Unlocked = Extract<State, { phase: "unlocked" }>;

const openExternal = (url: string) => void chrome.tabs.create({ url });

export function appearanceSection(s: Unlocked): HTMLElement {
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
      boolRow(s.settings, "favicons", "favicons", "faviconsHint"),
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
      boolRow(s.settings, "quickActionMenus", "quickActionMenus", "quickActionMenusHint"),
      row(t("showAnimations"), undefined, toggle(t("showAnimations"), uiPref("motion") === "on", (b) => setUiPref("motion", b.checked ? "on" : "off"))),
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

export function vaultSection(s: Unlocked): HTMLElement {
  return settingsSection(
    t("vault"),
    h(
      "div",
      { class: "group" },
      // The row is the button: its name was said twice, once as the title and once on a button beside it.
      row(t("syncNow"), s.syncedAt ? t("lastSync", when(s.syncedAt)) : t("lastSync", t("never")), icon("refresh"), { type: "button", disabled: ui.busy, onclick: () => void syncNow() }, "button"),
      ...exportImportRows(),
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
    ),
  );
}

export function accountSection(s: Unlocked): HTMLElement {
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
    h("div", { class: "group" }, row(t("emergencyAccess"), t("emergencyAccessSub"), icon("chevron"), { type: "button", onclick: () => openEmergency({ rerender: render }) }, "button")),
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

export function aboutSection(s: Unlocked): HTMLElement {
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

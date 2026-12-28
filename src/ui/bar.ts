// Save / update bar (bar.html), framed by the content script at the top of the page after a login
// was submitted. The credentials stay in the service worker; this page only shows host and username.
import type { BarInfo } from "../shared/messages.ts";
import { guardClicks, h, send as ask, t, withChevron } from "./dom.ts";
import { icon } from "./icons.ts";

const app = document.getElementById("app") ?? document.body;
/** The secret of the save prompt that opened this bar (see showBar); the worker checks it. */
const token = location.hash.slice(1);
guardClicks();

/** The frame fits the bar (content.ts), so an error line gets room and nothing is left blank under the buttons. */
const fit = () => parent.postMessage({ barHeight: Math.ceil((app.firstElementChild?.getBoundingClientRect().height ?? 0) + 8) }, "*");

/** A new login's username, editable before it is saved. */
let usernameInput: HTMLInputElement | undefined;
/** Which login an update is for, when the page did not say. */
let choiceSelect: HTMLSelectElement | undefined;

const setButtonsDisabled = (disabled: boolean) => {
  for (const b of app.querySelectorAll("button")) b.disabled = disabled;
};

async function act(action: "save" | "never" | "close" | "unlock") {
  setButtonsDisabled(true);
  const r = await ask({ type: "barAction", action, token, ...(action === "save" && usernameInput ? { username: usernameInput.value } : {}), ...(action === "save" && choiceSelect ? { itemId: choiceSelect.value } : {}) });
  // Unlocking happens in the popup; on error re-enable so the user can retry or dismiss the bar.
  if (!r.ok || action === "unlock") setButtonsDisabled(false);
  if (!r.ok) {
    app.querySelector(".error")?.remove();
    (app.firstElementChild ?? app).append(h("p", { class: "error", role: "alert" }, icon("error"), r.error));
    fit();
  }
}

// Escape dismisses the bar like Chrome's bubble (the same as its close button).
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !app.querySelector("button:disabled")) void act("close");
});

const barHeader = (title: string, host: string) =>
  h(
    "div",
    { class: "top" },
    // Warren's logo leads: the bar sits inside someone else's page, so who is asking shows at a glance.
    h("img", { class: "bar-mark", src: "icons/warren-128.png", alt: "" }),
    h("div", { class: "body" }, h("strong", {}, title), h("span", { class: "sub" }, host)),
    h("button", { type: "button", class: "icon-btn sm", "aria-label": t("close"), onclick: () => void act("close") }, icon("close")),
  );

type LoginBar = Extract<BarInfo, { kind: "add" | "update" }>;

function barTitle(d: LoginBar): string {
  if (d.addUsername) return t("barAddUsernameTitle");
  if (d.kind === "update") return t("barUpdateTitle");
  return t(d.generated ? "barSaveGeneratedTitle" : "barSaveTitle");
}

function accountRow(d: LoginBar): HTMLElement | null {
  if (d.choices) {
    choiceSelect = h("select", { class: "value" }, ...d.choices.map((c) => h("option", { value: c.id }, c.sub ? `${c.name} (${c.sub})` : c.name)));
    return h("label", { class: "row" }, h("span", { class: "label" }, t("barWhichLogin")), withChevron(choiceSelect));
  }
  if (d.kind === "add" || d.addUsername) {
    // The form's other values and the user's usual account names drop down from the box, as in Chrome's bubble.
    usernameInput = h("input", { class: "value", type: "text", value: d.username, autocomplete: "off", spellcheck: false });
    // `list` is an attribute only (the property is read-only), so h() cannot set it.
    if (d.usernames?.length) usernameInput.setAttribute("list", "usernames");
    return h(
      "label",
      { class: "row" },
      h("span", { class: "label" }, t("username")),
      usernameInput,
      d.usernames?.length ? h("datalist", { id: "usernames" }, ...d.usernames.map((u) => h("option", { value: u }))) : null,
    );
  }
  return d.username ? h("div", { class: "row" }, h("span", { class: "label" }, t("username")), h("span", { class: "value ellipsis" }, d.username)) : null;
}

/**
 * The masked password, or one line naming the other site's login that holds it. One line either way: the frame's
 * height reaches the page (fit), and it must not tell the page whether a typed password is in the vault.
 */
function passwordValue(d: { reusedFrom?: { name: string; site: string } }) {
  if (!d.reusedFrom) return h("span", { class: "value", "aria-hidden": "true" }, "••••••••");
  const full = t("barReusedPassword", d.reusedFrom.name, d.reusedFrom.site);
  return h("span", { class: "value ellipsis reused", role: "alert", title: full, "aria-label": full }, icon("error"), " ", t("barReusedShort", d.reusedFrom.site));
}

void ask<BarInfo | null>({ type: "barInfo", token }).then((r) => {
  if (!r.ok || !r.data) return;
  const d = r.data;
  if (d.kind === "locked") {
    app.replaceChildren(
      h("div", { class: "bar" }, barHeader(t("barLockedTitle"), d.host), h("div", { class: "actions row-actions" }, h("button", { type: "button", class: "btn filled", onclick: () => void act("unlock") }, t("unlock")))),
    );
    return fit();
  }
  if (d.kind === "card" || d.kind === "identity") {
    const title = t(d.kind === "card" ? "barSaveCardTitle" : "barSaveIdentityTitle");
    const detail = d.kind === "card"
      ? h("div", { class: "row" }, h("span", { class: "label" }, t("typeCard")), h("span", { class: "value ellipsis" }, d.label))
      : h("div", { class: "row" }, h("span", { class: "label" }, d.label), h("span", { class: "value ellipsis" }, d.sub));
    app.replaceChildren(
      h("div", { class: "bar" }, barHeader(title, d.host), h("div", { class: "group" }, detail),
        h("div", { class: "actions row-actions" },
          h("button", { type: "button", class: "btn text quiet", onclick: () => void act("never") }, t("barNever")),
          h("button", { type: "button", class: "btn filled", onclick: () => void act("save") }, t("save")),
        )),
    );
    return fit();
  }
  app.replaceChildren(
    h(
      "div",
      { class: "bar" },
      barHeader(barTitle(d), d.host),
      // What is saved, as in Chrome's bubble: the username and a masked password (its value stays in the worker).
      h("div", { class: "group" }, accountRow(d), h("div", { class: "row" }, h("span", { class: "label" }, t("password")), passwordValue(d))),
      h(
        "div",
        { class: "actions row-actions" },
        d.kind === "add" ? h("button", { type: "button", class: "btn text quiet", onclick: () => void act("never") }, t("barNever")) : null,
        h("button", { type: "button", class: "btn filled", onclick: () => void act("save") }, t(d.kind === "add" ? "save" : "barUpdate")),
      ),
    ),
  );
  fit();
});

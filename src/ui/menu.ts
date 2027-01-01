// Inline menu (menu.html), framed by the content script under a login / card / identity field.
// An extension page, so the website cannot read the list. Fill happens in the service worker.
import type { GeneratorPanel } from "../shared/generator-panel.ts";
import type { FrameRequest, MenuData, MenuItem } from "../shared/messages.ts";
import { guardClicks, h, send as ask, t } from "./dom.ts";
import { icon } from "./icons.ts";
import { openGenerator } from "./menu-generator.ts";
import { tile } from "./vault-shared.ts";

const app = document.getElementById("app") ?? document.body;
document.documentElement.classList.add("menu-frame");
/** The secret of the document that opened this menu (see content.ts); the worker checks it. */
const nonce = location.hash.slice(1);

const showErr = (error: string) => app.replaceChildren(h("div", { class: "note", role: "alert" }, icon("error"), error));

const fire = (req: FrameRequest) => () => {
  void ask(req).then((res) => {
    if (!res.ok) showErr(res.error);
  });
};

function row(icn: Node, title: string, sub: string, onclick: () => void, opts?: { label?: string; role?: string; tag?: string }) {
  return h(
    "button",
    { type: "button", class: "row", "aria-label": opts?.label ?? title, role: opts?.role, onclick },
    icn,
    h("div", { class: "body" }, h("span", { class: "title" }, title), sub ? h("span", { class: "sub" }, sub) : null),
    opts?.tag ? h("span", { class: "pk-tag", "aria-hidden": "true" }, opts.tag) : null,
  );
}

const opt = (icn: Node, title: string, sub: string, onclick: () => void, opts?: string | { label?: string; tag?: string }) =>
  row(icn, title, sub, onclick, { ...(typeof opts === "string" ? { label: opts } : opts), role: "option" });

type OpenMenu = Exclude<MenuData, { locked: true }>;

function passkeyRows(d: OpenMenu): HTMLElement[] {
  const out = (d.passkeys ?? []).map((c) => {
    const who = c.userName || c.name || t("passkeySignInTitle");
    const sub = c.name && c.name !== who ? c.name : "";
    const label = [t("passkeySignInTitle"), who, c.userName && c.name && c.name !== c.userName ? c.name : ""].filter(Boolean).join(", ");
    const el = opt(icon("fingerprint"), who, sub, fire({ type: "inlinePasskey", nonce, itemId: c.itemId, credentialId: c.credentialId }), { label, tag: t("passkey") });
    el.classList.add("passkey");
    return el;
  });
  if (d.morePasskeys) {
    const more = opt(icon("fingerprint"), t("passkeySignInTitle"), t("appName"), fire({ type: "inlinePasskey", nonce }), { label: t("passkeySignInTitle"), tag: t("passkey") });
    more.classList.add("passkey");
    out.push(more);
  }
  return out;
}

function actionRows(d: OpenMenu): (HTMLElement | null)[] {
  if (d.quickGenerate) {
    const generate = opt(icon("generator"), t("inlineGenerateFill"), t("appName"), () => {
      generate.disabled = true;
      void ask<GeneratorPanel>({ type: "inlineGenerator", nonce }).then((r) => {
        if (!r.ok) return showErr(r.error);
        fire({ type: "inlineGenerate", nonce, value: r.data.value })();
      });
    });
    generate.classList.add("quick-generate");
    return [generate];
  }
  return [
    d.username ? opt(icon("user"), t("inlinePrivateUsername"), d.username, fire({ type: "inlineUsername", nonce }), `${t("inlinePrivateUsername")}, ${d.username}`) : null,
    d.alias ? opt(icon("mail"), t("inlineAlias"), t("appName"), fire({ type: "inlineAlias", nonce })) : null,
    d.create ? opt(icon("plus"), t(d.signup ? "createAccount" : "saveNewLogin"), t(d.signup ? "saveNewLogin" : "appName"), fire({ type: "inlineNewLogin", nonce })) : null,
  ];
}

/** A login saved for another site, which only the server calls the same as this one: filled once the user saw which. */
function askSite(item: MenuItem, site: string): void {
  const list = [...app.childNodes];
  const height = innerHeight;
  const cancel = row(icon("back"), t("cancel"), "", () => {
    app.replaceChildren(...list);
    parent.postMessage({ menuHeight: height }, "*");
  });
  const note = h("div", { class: "note", role: "alert" }, icon("error"), t("fillSavedFor", site));
  app.replaceChildren(
    note,
    h("div", { class: "group" }, h("div", { class: "menu-card" }, cancel, row(icon("fill"), t("fillAnyway"), item.sub, fire({ type: "inlineFill", id: item.id, nonce })))),
  );
  parent.postMessage({ menuHeight: note.offsetHeight + 2 * 44 + 12 }, "*");
  cancel.focus();
}

/** Set while the generator panel covers the list: the way back to it. */
let closePanel: (() => void) | undefined;

function showPanel(): void {
  const height = innerHeight;
  const list = [...app.childNodes];
  closePanel = () => {
    closePanel = undefined;
    app.replaceChildren(...list);
    parent.postMessage({ menuHeight: height }, "*");
    document.getElementById("open-generator")?.focus();
  };
  openGenerator({ app, nonce, back: closePanel, fail: showErr });
}

function itemRow(d: OpenMenu, i: MenuItem): HTMLElement {
  const name = i.name || t("untitled");
  // Logins lead with the account, as Chrome's dropdown does; the item name says where it is from.
  const [title, sub] = d.kind === "login" && i.sub ? [i.sub, name] : [name, i.sub];
  const detail = d.otp ? [t("verificationCode"), sub].filter(Boolean).join(" · ") : sub;
  const { site } = i;
  const pick = site ? () => askSite(i, site) : fire({ type: "inlineFill", id: i.id, nonce });
  return opt(tile("", i.type), title, detail, pick, [title, detail].filter(Boolean).join(", "));
}

function menuFoot(d: OpenMenu): HTMLElement {
  return h(
    "div",
    { class: "menu-foot" },
    row(icon("key"), t("managePasswords"), "", () => void ask({ type: "inlineOpen", nonce })),
    d.kind === "login" && !d.otp && (!d.create || d.quickGenerate) ? h("button", { type: "button", class: "icon-btn sm", "aria-label": t("saveNewLogin"), title: t("saveNewLogin"), onclick: fire({ type: "inlineNewLogin", nonce }) }, icon("addCircle")) : null,
    d.generator ? h("button", { id: "open-generator", type: "button", class: "icon-btn sm", "aria-label": t("generator"), title: t("generator"), onclick: showPanel }, icon("generator")) : null,
    // Settings → Blocked websites undoes it.
    h("button", { type: "button", class: "icon-btn sm", "aria-label": t("hideOnSite"), title: t("hideOnSite"), onclick: () => void ask({ type: "inlineBlock", nonce }) }, icon("eyeOff")),
  );
}

async function render() {
  const r = await ask<MenuData>({ type: "inlineList", nonce });
  if (!r.ok) return showErr(r.error);
  const d = r.data;
  if (d.locked) {
    app.replaceChildren(h("div", { class: "group" }, h("div", { class: "menu-card" }, row(icon("lock"), t("unlock"), t("appName"), () => void ask({ type: "inlineOpen", nonce })))));
    if (innerHeight > 0 && innerHeight < 56) parent.postMessage({ menuHeight: 56 }, "*");
    return;
  }
  const notices: HTMLElement[] = [
    ...(d.suspiciousAction ? [h("div", { class: "note", role: "alert" }, icon("error"), t("warnCrossSiteForm", d.suspiciousAction))] : []),
    ...(d.ssoHint ? [h("div", { class: "note info" }, icon("info"), t("ssoSignedInWith", d.ssoHint))] : []),
  ];
  const pks = passkeyRows(d);
  const rest = [...actionRows(d).filter((el): el is HTMLElement => el !== null), ...d.items.map((i) => itemRow(d, i))];
  const cards: HTMLElement[] = [
    ...(pks.length ? [h("div", { class: "menu-card", role: "presentation" }, ...pks)] : []),
    ...(rest.length ? [h("div", { class: "menu-card", role: "presentation" }, ...rest)] : []),
  ];
  app.replaceChildren(...notices, h("div", { class: "group", role: "listbox", "aria-label": t("appName") }, ...cards), menuFoot(d));
  // Two cards (passkeys + logins) add a 6 px gap between them: grow the frame so <= 5 rows stay unclipped.
  if (cards.length > 1 && pks.length + rest.length <= 5 && innerHeight > 0) {
    parent.postMessage({ menuHeight: innerHeight + 6 }, "*");
  }
}

// Keyboard: the field's ArrowDown focuses this frame (content.ts) and the first row takes it; the arrows move between
// rows, Enter fills (a click, still behind guardClicks), Escape or ArrowUp on the first row goes back to the field.
const rows = () => [...app.querySelectorAll<HTMLElement>("button.row")];
addEventListener("focus", () => {
  if (!app.contains(document.activeElement)) rows()[0]?.focus();
});
// The focused option is the selected one (listbox semantics), and is what the filled highlight marks.
addEventListener("focusin", () => {
  for (const r of rows()) if (r.getAttribute("role") === "option") r.setAttribute("aria-selected", String(r === document.activeElement));
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    return closePanel ? closePanel() : parent.postMessage("warren:back", "*");
  }
  if (closePanel) return; // the arrows belong to the panel's slider and list
  const list = rows();
  const at = document.activeElement instanceof HTMLElement ? list.indexOf(document.activeElement) : -1;
  // When focus is on the footer's icon button (not a button.row), ArrowUp returns to the list instead of closing.
  const moves: Record<string, number> = at < 0
    ? { ArrowDown: 0, ArrowUp: list.length - 1, Home: 0, End: list.length - 1 }
    : { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 };
  const next = moves[e.key];
  if (next === undefined) return;
  e.preventDefault();
  if (next < 0) return parent.postMessage("warren:back", "*");
  list[Math.min(next, list.length - 1)]?.focus();
});

guardClicks();
void render();

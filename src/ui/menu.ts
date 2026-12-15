// Inline menu (menu.html), framed by the content script under a login / card / identity field.
// An extension page, so the website cannot read the list. Fill happens in the service worker.
import type { FrameRequest, MenuData } from "../shared/messages.ts";
import { guardClicks, h, send as ask, t } from "./dom.ts";
import { icon } from "./icons.ts";
import { tile } from "./vault-shared.ts";

const app = document.getElementById("app") ?? document.body;
/** The secret of the document that opened this menu (see content.ts); the worker checks it. */
const nonce = location.hash.slice(1);

const showErr = (error: string) => app.replaceChildren(h("div", { class: "note", role: "alert" }, icon("error"), error));

const fire = (req: FrameRequest) => () => {
  void ask(req).then((res) => {
    if (!res.ok) showErr(res.error);
  });
};

function row(icn: Node, title: string, sub: string, onclick: () => void, opts?: { label?: string; role?: string }) {
  return h(
    "button",
    { type: "button", class: "row", "aria-label": opts?.label ?? title, role: opts?.role, onclick },
    icn,
    h("div", { class: "body" }, h("span", { class: "title" }, title), sub ? h("span", { class: "sub" }, sub) : null),
  );
}

const opt = (icn: Node, title: string, sub: string, onclick: () => void, label = title) => row(icn, title, sub, onclick, { label, role: "option" });

type OpenMenu = Exclude<MenuData, { locked: true }>;

function passkeyRows(d: OpenMenu): HTMLElement[] {
  const out = (d.passkeys ?? []).map((c) => {
    const who = c.userName || c.name || t("passkeySignInTitle");
    const sub = c.name && c.userName ? `${t("passkeySignInTitle")} · ${c.name}` : t("passkeySignInTitle");
    const label = [t("passkeySignInTitle"), who, c.userName && c.name && c.name !== c.userName ? c.name : ""].filter(Boolean).join(", ");
    return opt(icon("fingerprint"), who, sub, fire({ type: "inlinePasskey", nonce, itemId: c.itemId, credentialId: c.credentialId }), label);
  });
  if (d.morePasskeys) out.push(opt(icon("fingerprint"), t("passkeySignInTitle"), t("appName"), fire({ type: "inlinePasskey", nonce })));
  return out;
}

function actionRows(d: OpenMenu): (HTMLElement | null)[] {
  const generate = d.generate
    ? opt(icon("generator"), t("inlineGenerate"), d.suggested ?? t("inlineGenerateSub"), fire({ type: "inlineGenerate", nonce }), t("inlineGenerate"))
    : null;
  // The password it fills, in the type that tells 0 from O; the row's name stays "Use a strong password".
  if (d.suggested) generate?.querySelector(".sub")?.classList.add("mono");
  return [
    generate,
    d.username ? opt(icon("user"), t("inlinePrivateUsername"), d.username, fire({ type: "inlineUsername", nonce }), `${t("inlinePrivateUsername")}, ${d.username}`) : null,
    d.create ? opt(icon("plus"), t("createAccount"), t("appName"), () => void ask({ type: "inlineNewLogin", nonce })) : null,
    d.alias ? opt(icon("mail"), t("inlineAlias"), t("appName"), fire({ type: "inlineAlias", nonce })) : null,
  ];
}

async function render() {
  const r = await ask<MenuData>({ type: "inlineList", nonce });
  if (!r.ok) return showErr(r.error);
  const d = r.data;
  if (d.locked)
    return app.replaceChildren(h("div", { class: "group" }, row(icon("lock"), t("unlock"), t("appName"), () => void ask({ type: "inlineOpen", nonce }))));
  const notices: HTMLElement[] = [
    ...(d.suspiciousAction ? [h("div", { class: "note", role: "alert" }, icon("error"), t("warnCrossSiteForm", d.suspiciousAction))] : []),
    ...(d.ssoHint ? [h("div", { class: "note info" }, icon("info"), t("ssoSignedInWith", d.ssoHint))] : []),
  ];
  app.replaceChildren(
    ...notices,
    h(
      "div",
      { class: "group", role: "listbox", "aria-label": t("appName") },
      ...passkeyRows(d),
      ...actionRows(d),
      ...d.items.map((i) => {
        const name = i.name || t("untitled");
        // Logins lead with the account, as Chrome's dropdown does; the item name says where it is from.
        const [title, sub] = d.kind === "login" && i.sub ? [i.sub, name] : [name, i.sub];
        const detail = d.otp ? [t("verificationCode"), sub].filter(Boolean).join(" · ") : sub;
        return opt(tile("", i.type), title, detail, fire({ type: "inlineFill", id: i.id, nonce }), [title, detail].filter(Boolean).join(", "));
      }),
    ),
    // Pinned under the list, like Chrome's "Manage passwords…": the frame height counts it (content.ts).
    h(
      "div",
      { class: "menu-foot" },
      row(icon("key"), t("managePasswords"), "", () => void ask({ type: "inlineOpen", nonce })),
      // Settings → Blocked websites undoes it.
      h("button", { type: "button", class: "icon-btn sm", "aria-label": t("hideOnSite"), title: t("hideOnSite"), onclick: () => void ask({ type: "inlineBlock", nonce }) }, icon("eyeOff")),
    ),
  );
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
    return parent.postMessage("warren:back", "*");
  }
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

// Approval window for a website's passkey request. The service worker opens popup.html?passkey=<id>;
// after unlocking (if needed) the user picks a passkey (or a saved password in Immediate UI), saves a
// new one, or hands the call back to the browser.
import type { PasskeyCandidate, PasskeyPrompt, PasswordCandidate } from "../shared/messages.ts";
import { h, send, t } from "./dom.ts";
import { icon } from "./icons.ts";
import { type Ctx, sectionTitle, tile } from "./vault-shared.ts";

export const passkeyRequestId = new URLSearchParams(location.search).get("passkey");

const fresh = () => ({
  prompt: undefined as PasskeyPrompt | undefined,
  loading: false,
  busy: false,
  error: undefined as string | undefined,
  /** Create: the login whose passkey the user is being asked to replace. */
  confirm: undefined as PasskeyCandidate | undefined,
});
let pk = fresh();

/** A lock or another account: no prompt of the session before stays (popup.ts render). */
export const resetPasskey = (): void => void (pk = fresh());

async function load(ctx: Ctx) {
  if (!passkeyRequestId) return;
  const mine = pk;
  mine.loading = true;
  const r = await send<PasskeyPrompt>({ type: "passkeyPrompt", id: passkeyRequestId });
  if (pk !== mine) return; // reset meanwhile: the next screen asks again
  pk.loading = false;
  if (r.ok) pk.prompt = r.data;
  else pk.error = r.error;
  ctx.rerender();
}

async function decide(ctx: Ctx, action: "use" | "password" | "fallback", itemId?: string, credentialId?: string, replace = false) {
  if (!passkeyRequestId) return;
  const mine = pk;
  pk.busy = true;
  pk.confirm = undefined;
  ctx.rerender();
  const r = await send<null>({
    type: "passkeyDecision", id: passkeyRequestId, action,
    ...(itemId ? { itemId, ...(credentialId !== undefined ? { credentialId } : {}) } : {}),
    ...(replace ? { replace } : {}),
  });
  if (r.ok) return window.close();
  if (pk !== mine) return;
  pk.busy = false;
  pk.error = r.error;
  ctx.rerender();
}

function candidateSub(c: PasskeyCandidate): string {
  if (c.replaces) return t("passkeyHasOne", c.userName);
  if (c.stale) return t("passkeyStaleHint", c.userName);
  return c.userName;
}

/** One login to pick: a stored passkey to sign in with, or (create) the item a new passkey joins. */
const list = (ctx: Ctx, candidates: PasskeyCandidate[]) =>
  h(
    "div",
    { class: "group", role: "list" },
    ...candidates.map((c) =>
      h(
        "div",
        { role: "listitem" },
        h(
          "button",
          {
            type: "button",
            class: "row",
            disabled: pk.busy,
            // A login that holds a passkey is only replaced after the user confirms it.
            onclick: () => (c.replaces ? ((pk.confirm = c), ctx.rerender()) : void decide(ctx, "use", c.itemId, c.credentialId)),
          },
          tile(c.name, 1),
          h("div", { class: "body" }, h("span", { class: "title" }, c.name), h("span", { class: "sub" }, candidateSub(c))),
          icon("chevron"),
        ),
      ),
    ),
  );

/** Saved password logins offered alongside passkeys when the site calls Immediate UI with `password: true`. */
const passwordList = (ctx: Ctx, passwords: PasswordCandidate[]) =>
  h(
    "div",
    { class: "group", role: "list" },
    ...passwords.map((p) =>
      h(
        "div",
        { role: "listitem" },
        h(
          "button",
          { type: "button", class: "row", disabled: pk.busy, onclick: () => void decide(ctx, "password", p.itemId) },
          tile(p.name, 1),
          h("div", { class: "body" }, h("span", { class: "title" }, p.name), h("span", { class: "sub" }, p.userName)),
          icon("key"),
        ),
      ),
    ),
  );

function getBody(ctx: Ctx, p: PasskeyPrompt): HTMLElement {
  const passwords = p.passwords ?? [];
  if (p.candidates.length && passwords.length) {
    return h("div", { class: "actions" }, sectionTitle(t("passkeys")), list(ctx, p.candidates), sectionTitle(t("passwords")), passwordList(ctx, passwords));
  }
  if (p.candidates.length) return list(ctx, p.candidates);
  if (passwords.length) return passwordList(ctx, passwords);
  return h(
    "div",
    { class: "empty" },
    icon("fingerprint"),
    h("strong", {}, t("passkeyNone")),
    h("p", {}, p.others ? t("passkeyNotAsked", p.rpId) : t("passkeyNoneFor", p.rpId)),
  );
}

function promptBody(ctx: Ctx, p: PasskeyPrompt | undefined): HTMLElement | null {
  if (pk.confirm) {
    const target = pk.confirm;
    return h(
      "div",
      { class: "actions", role: "alertdialog", "aria-label": t("passkeyReplaceTitle"), "aria-describedby": "passkey-replace-desc" },
      h("p", { id: "passkey-replace-desc", class: "note" }, t("passkeyReplaceConfirm", target.name)),
      h("button", { type: "button", class: "btn filled wide", disabled: pk.busy, "data-autofocus": "1", "data-escape": "1", onclick: () => ((pk.confirm = undefined), ctx.rerender()) }, t("cancel")),
      h("button", { type: "button", class: "btn neutral danger wide", disabled: pk.busy, onclick: () => void decide(ctx, "use", target.itemId, "", true) }, t("passkeyReplace")),
    );
  }
  if (!p) return pk.error ? null : h("div", { class: "progress", role: "status" });
  if (p.kind === "create") {
    return h(
      "div",
      { class: "actions" },
      h("p", { class: "note" }, t("passkeySaveFor", p.userName ?? "", p.rpName || p.rpId)),
      h("button", { type: "button", class: "btn filled wide", disabled: pk.busy, onclick: () => void decide(ctx, "use") }, t(p.candidates.length ? "passkeySaveNew" : "passkeySave")),
      p.candidates.length ? h("p", { class: "note" }, t("passkeySaveTo")) : null,
      p.candidates.length ? list(ctx, p.candidates) : null,
    );
  }
  return getBody(ctx, p);
}

function screenTitle(p: PasskeyPrompt | undefined): string {
  if (p?.kind === "create") return "passkeySaveTitle";
  if (p?.passwords?.length) return "passkeySignInCombinedTitle";
  return "passkeySignInTitle";
}

export function passkeyScreen(ctx: Ctx): HTMLElement {
  if (!pk.prompt && !pk.loading && !pk.error) void load(ctx);
  const p = pk.prompt;
  return h(
    "div",
    { class: "page" },
    h("div", { class: "brand" }, h("img", { class: "logo", src: "icons/warren-128.png", alt: "" }), h("h1", {}, t(screenTitle(p))), p ? h("p", {}, p.origin) : null),
    pk.error ? h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, pk.error)) : null,
    promptBody(ctx, p),
    pk.busy ? h("div", { class: "progress", role: "status" }) : null,
    pk.confirm ? null : h("button", { type: "button", class: "btn text", disabled: pk.busy, onclick: () => void decide(ctx, "fallback") }, t("passkeyUseBrowser")),
  );
}

// Item view building blocks: reprompt, field rows, Large Type, QR, TOTP, vault actions, attachments.
import { MAX_QR_BYTES } from "../shared/qr.ts";
import { MAX_UPLOAD_BYTES } from "../shared/constants.ts";
import type { VaultItem, VaultList } from "../shared/messages.ts";
import { type Child, fileBase64, h, isDoubleClick, labelled, plural, revealToggle, send, t, when } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { qrSvg } from "./qr.ts";
import {
  charKind,
  colorize,
  copy,
  copiedClass,
  copiedLabel,
  copyOnClick,
  type Ctx,
  errorBox,
  goBack,
  iconButton,
  type Json,
  menu,
  type MenuItem,
  obj,
  open,
  progress,
  refreshPageMatches,
  st,
  stopRepromptWatch,
  str,
  timers,
  toast,
  topBar,
  TOTP_SOON,
} from "./vault-shared.ts";

/**
 * Master-password re-prompt, for items the user flagged in the web vault (`reprompt`). The worker
 * enforces it too: this screen only asks for the password that lifts the gate.
 */
export function repromptView(ctx: Ctx, id: string): HTMLElement {
  const input = h("input", { id: "reprompt-password", type: "password", autocomplete: "current-password", required: true, "data-autofocus": "1", spellcheck: false });
  const onsubmit = async (e: Event) => {
    e.preventDefault();
    const password = input.value;
    input.value = "";
    st.busy = true;
    st.error = undefined;
    ctx.rerender();
    const r = await send({ type: "confirmReprompt", id, password });
    st.busy = false;
    if (!r.ok) st.error = r.error;
    else {
      st.overlay = undefined;
      st.item = undefined; // refetched with the gate lifted
    }
    ctx.rerender();
  };
  return h(
    "form",
    { class: "page", onsubmit },
    topBar(
      iconButton("back", t("back"), () =>
        // Never back to the draft, which shows the same secrets: unsaved changes go only on a second click.
        st.route.kind === "edit" ? leaveEditor(ctx, () => open(ctx, { kind: "list" })) : goBack(ctx),
      ),
    ),
    h("div", { class: "brand" }, h("div", { class: "logo" }, icon("lock")), h("h1", {}, t("repromptTitle")), h("p", {}, t("repromptHint"))),
    labelled("reprompt-password", t("masterPassword"), input, revealToggle(input), "stacked"),
    errorBox(),
    st.busy ? progress() : null,
    h("div", { class: "actions" }, h("button", { type: "submit", class: "btn filled wide", disabled: st.busy }, t("repromptConfirm"))),
  );
}

export interface FieldRowOpts {
  icon: IconName;
  secret?: boolean;
  mono?: boolean;
  extra?: Child;
  copyValue?: string;
  menu?: MenuItem[];
  display?: string;
}

function fieldValueEl(value: string, shown: boolean, opts: FieldRowOpts): HTMLElement {
  const el = h("span", { class: `value${opts.mono ? " mono" : ""}${opts.mono && opts.secret ? " pw" : ""}` });
  if (!shown) {
    el.textContent = "•".repeat(Math.min(Math.max(value.length, 8), 10));
    return el;
  }
  // A secret as it is (a password) gets cells: its groups and positions under the pointer; a formatted one (a card
  // number in fours) keeps its own spacing.
  if (opts.mono && opts.secret) el.append(...colorize(opts.display ?? value, opts.display === undefined));
  else el.textContent = opts.display ?? value;
  return el;
}

export function fieldRow(ctx: Ctx, key: string, title: string, value: string, opts: FieldRowOpts): HTMLElement {
  const shown = !opts.secret || st.reveal.has(key);
  const toggleReveal = () => {
    if (shown) st.reveal.delete(key);
    else st.reveal.add(key);
    ctx.rerender();
  };
  return h(
    "div",
    { class: `row field-row${opts.secret ? " elevated" : ""}` },
    icon(opts.icon),
    h("div", copyOnClick(ctx, key, () => opts.copyValue ?? value, title), h("span", { class: "label" }, ...copiedLabel(key, title)), fieldValueEl(value, shown, opts), opts.extra),
    h(
      "span",
      { class: "field-actions" },
      opts.secret ? iconButton(shown ? "eyeOff" : "eye", t(shown ? "hideField" : "showField", title), toggleReveal) : null,
      moreButton(ctx, value, opts.menu),
    ),
  );
}

/** "⋮" for a value: Large Type, share as a Send, plus whatever the row adds. */
export function moreButton(ctx: Ctx, value: string, extra: MenuItem[] = [], hideQr = false): HTMLElement {
  const items: MenuItem[] = [
    ...extra,
    { label: t("largeType"), icon: "largeText", onClick: () => ((st.overlay = { kind: "large", text: value }), ctx.rerender()) },
    ...(!hideQr && new TextEncoder().encode(value).length <= MAX_QR_BYTES
      ? [{ label: t("showQr"), icon: "qr" as const, onClick: () => ((st.overlay = { kind: "qr", text: value }), ctx.rerender()) }]
      : []),
    { label: t("shareAsSend"), icon: "send", onClick: () => ctx.shareAsSend(value) },
  ];
  const b: HTMLElement = iconButton("more", t("moreActions"), () => menu(b, t("moreActions"), items), { "aria-haspopup": "menu" });
  return b;
}

export function qrView(ctx: Ctx, qr: { text: string; note?: string }): HTMLElement {
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((st.overlay = undefined), ctx.rerender())), h("h1", { class: "grow" }, t("qrCode"))),
    h("div", { class: "qr-box" }, qrSvg(qr.text, t("qrCode"))),
    qr.note ? h("p", { class: "caption center" }, qr.note) : null,
  );
}

/** The authenticator key as an otpauth:// URI, which is what authenticator apps scan. */
export const otpauthUri = (secret: string, name: string): string =>
  secret.includes("://") ? secret : `otpauth://totp/${encodeURIComponent(name)}?secret=${encodeURIComponent(secret.replace(/\s+/g, ""))}`;

/** Every character on its own tile with its position, so look-alikes (O/0, l/1) can be told apart. */
export function largeTypeView(ctx: Ctx, text: string): HTMLElement {
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((st.overlay = undefined), ctx.rerender())), h("h1", { class: "grow" }, t("largeType"))),
    h(
      "div",
      { class: "large mono", role: "img", "aria-label": text },
      ...Array.from(text, (c, i) => h("span", { class: `ch ${charKind(c)}` }, c === " " ? "␣" : c, h("small", {}, String(i + 1)))),
    ),
  );
}

export const RING_CIRCUMFERENCE = 2 * Math.PI * 9;

/** A countdown ring for the one-time code. */
export function ring(fraction: number): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "ring");
  svg.setAttribute("aria-hidden", "true");
  const circle = (cls: string) => {
    const c = document.createElementNS(NS, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "12");
    c.setAttribute("r", "9");
    c.setAttribute("class", cls);
    return c;
  };
  const bar = circle("ring-bar");
  bar.setAttribute("transform", "rotate(-90 12 12)");
  bar.style.strokeDasharray = String(RING_CIRCUMFERENCE);
  bar.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - fraction));
  svg.append(circle("ring-track"), bar);
  return svg;
}

// In two halves (6 digits 3·3, 8 digits 4·4) with a faint dot between them drawn by CSS (.half + .half::before): the
// dot is no character, so a selection or copy is the code as it is, and no gap reads as a space to type.
const splitCode = (c: string): Child[] =>
  c.length === 6 || c.length === 8 ? [h("span", { class: "half" }, c.slice(0, c.length / 2)), h("span", { class: "half" }, c.slice(c.length / 2))] : [c];

export function totpRow(ctx: Ctx, id: string, secret: string, name: string): HTMLElement {
  if (st.totpFailed === id)
    return h("div", { class: "row" }, icon("timer"), h("div", { class: "body" }, h("span", { class: "label" }, t("oneTimeCode")), h("span", { class: "value" }, t("totpInvalid"))));
  if (!st.totp) {
    void refreshTotp(ctx, id);
    return h("div", { class: "row" }, icon("timer"), h("div", { class: "body" }, h("span", { class: "label" }, t("oneTimeCode")), h("span", { class: "value" }, "…")));
  }
  const { code, next, remaining, period } = st.totp;
  const authUri = otpauthUri(secret, name);
  const canShowAuthQr = new TextEncoder().encode(authUri).length <= MAX_QR_BYTES;
  return h(
    "div",
    { class: `row field-row totp-row elevated${remaining <= TOTP_SOON ? " soon" : ""}` },
    icon("timer"),
    h(
      "div",
      { class: "body" },
      h("div", copyOnClick(ctx, "totp", () => st.totp?.code ?? code, t("oneTimeCode")), h("span", { class: "label" }, ...copiedLabel("totp", t("oneTimeCode"))), h("span", { class: "value mono totp", "data-totp": "1" }, ...splitCode(code))),
      // Sibling of the copyable block (not nested inside role="button") so screen readers expose both actions cleanly.
      next
        ? h("button", { type: "button", class: `totp-next${copiedClass("totp.next")}`, title: t("copyNextCode"), "aria-label": `${t("copyNextCode")}: ${next}`, onclick: () => void copy(ctx, next, "totp.next") }, ...copiedLabel("totp.next", t("nextCode")), " ", h("span", { class: "mono" }, ...splitCode(next)))
        : null,
    ),
    h(
      "span",
      { class: "field-actions" },
      h("span", { class: "totp-ring", "data-remaining": String(remaining), role: "img", "aria-label": plural("secondsLeft", remaining) }, ring(remaining / Math.max(period, 1)), h("span", { class: "totp-seconds", "aria-hidden": "true" }, String(remaining))),
      moreButton(
        ctx,
        code,
        [
          ...(next ? [{ label: t("copyNextCode"), icon: "copy" as const, onClick: () => void copy(ctx, next, "totp.next") }] : []),
          { label: t("copyAuthKey"), icon: "copy", onClick: () => void copy(ctx, secret) },
          ...(canShowAuthQr ? [{ label: t("showAuthQr"), icon: "qr" as const, onClick: () => ((st.overlay = { kind: "qr", text: authUri, note: t("authQrNote") }), ctx.rerender()) }] : []),
        ],
        true,
      ),
    ),
  );
}

/** The re-prompt grant ran out: hide the item again until the password is re-entered. */
export function hideForReprompt(ctx: Ctx, id: string) {
  clearInterval(timers.totp);
  stopRepromptWatch();
  // The large-type and QR overlays may show this item's password or TOTP key.
  Object.assign(st, { item: undefined, totp: undefined, overlay: { kind: "reprompt", id }, reveal: new Set(), copied: "" });
  ctx.rerender();
}

function tickTotp(ctx: Ctx, id: string) {
  if (!st.totp) return;
  // By the clock, not by counted ticks: a hidden tab's timers slow down and a sleeping computer's stop.
  st.totp.remaining = Math.ceil((st.totp.endsAt - Date.now()) / 1000);
  if (st.totp.remaining <= 0) {
    clearInterval(timers.totp);
    void refreshTotp(ctx, id);
    return;
  }
  // Tick the ring and the counter without re-rendering the whole screen.
  const pill = document.querySelector<HTMLElement>("[data-remaining]");
  if (!pill) return;
  pill.setAttribute("aria-label", plural("secondsLeft", st.totp.remaining));
  pill.setAttribute("data-remaining", String(st.totp.remaining));
  pill.closest(".totp-row")?.classList.toggle("soon", st.totp.remaining <= TOTP_SOON);
  const seconds = pill.querySelector<HTMLElement>(".totp-seconds");
  if (seconds) seconds.textContent = String(st.totp.remaining);
  const bar = pill.querySelector<SVGCircleElement>(".ring-bar");
  if (bar) bar.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - st.totp.remaining / st.totp.period));
}

export async function refreshTotp(ctx: Ctx, id: string) {
  const r = await send<{ code: string; next: string; period: number; remaining: number }>({ type: "totp", id });
  if (st.route.kind !== "item" || st.route.id !== id) return;
  if (!r.ok) {
    if (r.code === "reprompt") return hideForReprompt(ctx, id);
    st.totpFailed = id;
    return ctx.rerender();
  }
  st.totp = { code: r.data.code, next: r.data.next, period: r.data.period || 30, remaining: r.data.remaining, endsAt: Date.now() + r.data.remaining * 1000 };
  ctx.rerender();
  clearInterval(timers.totp);
  timers.totp = setInterval(() => tickTotp(ctx, id), 1000);
}

export const actionRow = (ic: IconName, title: string, onclick: () => void, danger = false) =>
  h("button", { type: "button", class: `row${danger ? " danger" : ""}`, disabled: st.busy, onclick }, icon(ic), h("div", { class: "body" }, h("span", { class: "title" }, title)));

export function trashActions(ctx: Ctx, id: string, inTrash: boolean, summary?: VaultItem): Child[] {
  if (!summary) return [];
  const canDelete = summary.canDelete ?? !summary.readOnly;
  const canRestore = summary.canRestore ?? !summary.readOnly;
  const confirm = st.confirmDelete > 0 && st.armed === "item";
  if (inTrash) return [
    canRestore && actionRow("restore", t("restore"), () => void vaultAction(ctx, { type: "restoreItem", id }, "restored")),
    canDelete && actionRow("trash", t(confirm ? "confirmPurge" : "deleteForever"), () => twoTap(ctx, () => void vaultAction(ctx, { type: "purgeItem", id }, "deleted")), true),
  ];
  const undo = () => void vaultAction(ctx, { type: "restoreItem", id }, "restored", false);
  return [canDelete && actionRow("trash", t("moveToTrash"), () => void vaultAction(ctx, { type: "deleteItem", id }, "movedToTrash", true, canRestore ? undo : undefined), true)];
}

function repromptTargetId(req: Parameters<typeof send>[0]): string {
  if ("id" in req && typeof req.id === "string") return req.id;
  if ("cipherId" in req && typeof req.cipherId === "string") return req.cipherId;
  if ("item" in req) return str(obj(req.item)?.id);
  return "";
}

/** Resolves to whether the worker took it. */
export async function vaultAction(ctx: Ctx, req: Parameters<typeof send>[0], done: string, back = true, undo?: () => void): Promise<boolean> {
  st.busy = true;
  ctx.rerender();
  const r = await send<VaultList>(req);
  st.busy = false;
  st.confirmDelete = 0;
  if (!r.ok) {
    const targetId = r.code === "reprompt" ? repromptTargetId(req) : "";
    if (targetId) {
      if (st.route.kind !== "item" && st.route.kind !== "edit") st.route = { kind: "item", id: targetId };
      hideForReprompt(ctx, targetId);
      return false;
    }
    st.error = r.error;
    ctx.rerender();
    return false;
  }
  st.list = r.data;
  st.item = undefined;
  await refreshPageMatches(); // e.g. a restored login of this site is back under "On this site"
  if (r.data.collectionUnavailable) {
    open(ctx, { kind: "list" });
    toast(ctx, t("collectionUnavailable"), { info: true });
    return true;
  }
  if (back) goBack(ctx);
  else {
    // Refetch before rendering, so the item page shows the saved item instead of flashing its loading bar.
    if (st.route.kind === "item") {
      const fresh = await send<Json>({ type: "getItem", id: st.route.id });
      if (fresh.ok) st.item = fresh.data;
    }
    ctx.rerender();
  }
  toast(ctx, t(done), undo ? { action: { label: t("undo"), run: undo } } : {});
  return true;
}

/** Edits are not dropped on one click: the first says so and offers Discard; a second click within 4 s leaves. */
export function leaveEditor(ctx: Ctx, exit: () => void) {
  if (JSON.stringify(st.draft) === st.draftAtOpen) return exit();
  if (!(st.confirmDelete && st.armed === "discard")) toast(ctx, t("unsavedChanges"), { info: true, action: { label: t("discard"), run: exit, shortcut: false } });
  twoTap(ctx, exit, "discard");
}

/** Arm a destructive action on the first tap, run it on the second; disarms itself after a while. */
export function twoTap(ctx: Ctx, run: () => void, key = "item") {
  if (!st.confirmDelete || st.armed !== key) {
    const at = Date.now();
    st.confirmDelete = at;
    st.armed = key;
    ctx.rerender();
    setTimeout(() => {
      if (st.confirmDelete !== at) return; // disarmed, or armed again since
      st.confirmDelete = 0;
      if (st.route.kind === "item" || st.route.kind === "folders") ctx.rerender();
    }, 4000);
    return;
  }
  if (isDoubleClick()) return;
  st.confirmDelete = 0;
  run();
}

export async function download(ctx: Ctx, cipherId: string, attachmentId: string) {
  const r = await send<{ fileName: string; data: string }>({ type: "downloadAttachment", cipherId, attachmentId });
  if (!r.ok) return ((st.error = r.error), ctx.rerender());
  const url = URL.createObjectURL(new Blob([Uint8Array.fromBase64(r.data.data)]));
  h("a", { href: url, download: safeFileName(r.data.fileName) }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The name comes from the server: keep it a plain file name (no separators, no control characters). */
export function safeFileName(name: string): string {
  const clean = Array.from(name, (c) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f || '\\/:*?"<>|'.includes(c) ? "_" : c))
    .join("")
    .trim()
    .slice(0, 100);
  return clean || "attachment";
}

export async function upload(ctx: Ctx, cipherId: string, file: File | undefined) {
  if (!file) return;
  if (file.size > MAX_UPLOAD_BYTES) return ((st.error = t("fileTooLarge")), ctx.rerender());
  const data = await fileBase64(file);
  if (data === undefined) return ((st.error = t("fileUnreadable")), ctx.rerender());
  await vaultAction(ctx, { type: "addAttachment", cipherId, file: { name: file.name, data } }, "saved", false);
}

/** One row for a card's expiry: copies MMYY (what payment forms want), flags an expired or soon-to-expire card. */
export function expiryRow(ctx: Ctx, month: string, year: string): HTMLElement | undefined {
  const m = Number(month);
  const y = Number(year);
  if (!(m >= 1 && m <= 12) || !Number.isInteger(y) || y < 0) return undefined;
  const y4 = y < 100 ? 2000 + y : y;
  const mm = String(m).padStart(2, "0");
  const left = new Date(y4, m, 1).getTime() - Date.now(); // a card works through the end of its month
  let status = "";
  if (left <= 0) status = "expired";
  else if (left < 60 * 86_400_000) status = "expiringSoon";
  return fieldRow(ctx, "expiry", t("expiry"), `${mm}/${y4}`, {
    icon: "calendar",
    copyValue: `${mm}${String(y4).slice(-2)}`,
    menu: [
      { label: t("copyMonth"), icon: "copy", onClick: () => void copy(ctx, mm) },
      { label: t("copyYear"), icon: "copy", onClick: () => void copy(ctx, String(y4)) },
    ],
    extra: status ? h("span", { class: `badge ${status === "expired" ? "s0" : "s1"}` }, t(status)) : null,
  });
}

const extLinkRow = (ic: IconName, title: string, href: string) =>
  h("a", { class: "row", href, target: "_blank", rel: "noopener noreferrer", onclick: (e: Event) => (e.preventDefault(), void chrome.tabs.create({ url: href })) }, icon(ic), h("div", { class: "body" }, h("span", { class: "title" }, title)), icon("external"));

/** Mail, call, text and show-on-map shortcuts for an identity. Maps go to OpenStreetMap, not an ad network. */
export function identityActions(data: Json): Child {
  const email = str(data.email).trim();
  const phone = str(data.phone).replace(/[^\d+*#]/g, "");
  const address = ["address1", "address2", "address3", "city", "state", "postalCode", "country"].map((k) => str(data[k]).trim()).filter(Boolean).join(", ");
  const rows = [
    email ? extLinkRow("mail", t("sendEmail"), `mailto:${encodeURIComponent(email)}`) : null,
    phone ? extLinkRow("phone", t("callPhone"), `tel:${phone}`) : null,
    phone ? extLinkRow("phone", t("textPhone"), `sms:${phone}`) : null,
    address ? extLinkRow("mapPin", t("showOnMap"), `https://www.openstreetmap.org/search?query=${encodeURIComponent(address)}`) : null,
  ].filter(Boolean);
  return rows.length ? h("div", { class: "group" }, ...rows) : null;
}

/** "Type it from memory": compared here, against the password the open item already holds. */
export function memoryForm(ctx: Ctx, password: string, verdict: boolean | undefined): HTMLElement {
  const input = h("input", { type: "password", autocomplete: "off", spellcheck: false, "aria-label": t("memoryTest"), "data-autofocus": "1" });
  return h(
    "form",
    {
      class: "field-card add",
      onsubmit: (e: Event) => {
        e.preventDefault();
        const ok = input.value === password;
        input.value = "";
        st.overlay = { kind: "memory", ok };
        ctx.rerender();
      },
    },
    h("p", { class: "field-card-hint" }, t("memoryHint")),
    h("div", { class: "field-card-bottom" }, input, h("button", { type: "submit", class: "btn tonal small" }, t("check"))),
    verdict === undefined ? null : h("div", { class: `notice ${verdict ? "info" : "warn"}`, role: "status" }, icon(verdict ? "check" : "error"), h("div", {}, t(verdict ? "memoryMatch" : "memoryMismatch"))),
  );
}

export const passkeyRow = (passkey: Json) =>
  h("div", { class: "row field-row" }, icon("fingerprint"), h("div", { class: "body" }, h("span", { class: "label" }, t("passkey")), h("span", { class: "value" }, t("passkeyCreated", passkey.creationDate ? when(str(passkey.creationDate)) : ""))));

export function statusBanner(inTrash: boolean, inArchive: boolean, summary: VaultItem | undefined): Child {
  if (inTrash) return h("div", { class: "notice warn" }, icon("trash"), h("div", {}, t("inTrash")));
  if (inArchive) return h("div", { class: "notice" }, icon("archive"), h("div", {}, t("inArchive")));
  if (summary?.readOnly && !summary.failed) return h("div", { class: "notice" }, icon("lock"), h("div", {}, t(summary.canDelete ? "cannotEditItem" : "readOnlyItem")));
  return null;
}

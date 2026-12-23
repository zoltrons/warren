// Send screen: the user's sends, create a text or file send, edit or disable one, copy its link, delete it.
import { MAX_UPLOAD_BYTES } from "../shared/constants.ts";
import type { Response, SendItem } from "../shared/messages.ts";
import { ci } from "../shared/validate.ts";
import { allowedRecipients, recipients, type SendControls, type SendList, validRecipients } from "../shared/send-access.ts";
import { checkedOf, type Child, day, fieldError, fileBase64, firstFile, h, inputVal, isDoubleClick, plural, type Props, revealToggle, send, sessionNow, switchOf, t, withChevron } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { twoTap } from "./vault-item-parts.ts";
import { copy, type Ctx, iconButton, progress, retryButton, st, str, toast } from "./vault-shared.ts";

export const sendSubScreen = (): boolean => Boolean(sd.draft);

const DELETION_DAYS = [1, 2, 3, 7, 14, 30] as const;

interface Draft {
  /** Set when editing an existing send. */
  id?: string;
  /** Edit: the current deletion date, kept while `days` is 0. */
  deletionDate?: string;
  disabled: boolean;
  kind: "text" | "file";
  name: string;
  text: string;
  hidden: boolean;
  /** Recipients do not see the sender's email address. */
  hideEmail: boolean;
  file?: File;
  password: string;
  specific: boolean;
  emails: string;
  previousEmails?: string;
  days: number;
  maxAccess: string;
  /** Edit: the send currently has an access password. */
  originalHasPassword: boolean;
  /**
   * Edit: the fields as opened. Only the ones changed are sent; the rest come from the server's copy at save time, so
   * a limit or a disable another app set meanwhile is not undone by an untouched field.
   */
  orig?: Pick<Draft, "maxAccess" | "disabled" | "text" | "hidden" | "hideEmail">;
  /** Edit: remove the access password (PUT /sends/{id}/remove-password). */
  removePassword: boolean;
}

const newDraft = (): Draft => ({ kind: "text", name: "", text: "", hidden: false, hideEmail: false, password: "", specific: false, emails: "", days: 7, maxAccess: "", disabled: false, originalHasPassword: false, removePassword: false });
const editDraft = (s: SendItem): Draft => ({
  ...newDraft(),
  id: s.id,
  kind: s.type === 1 ? "file" : "text",
  name: s.name,
  days: 0,
  deletionDate: s.deletionDate,
  maxAccess: s.maxAccessCount === undefined ? "" : String(s.maxAccessCount),
  disabled: s.disabled,
});

const sd = {
  controls: undefined as SendControls | undefined,
  list: undefined as SendItem[] | undefined,
  loading: false,
  busy: false,
  error: undefined as string | undefined,
  draft: undefined as Draft | undefined,
  draftAtOpen: "",
  confirmDelete: "",
};

const draftSnapshot = (d: Draft) => JSON.stringify({ ...d, file: d.file?.name ?? "" });

function openDraft(d: Draft) {
  if (!d.id && sd.controls?.access === 2) d.specific = true;
  Object.assign(sd, { draft: d, draftAtOpen: draftSnapshot(d), error: undefined });
}

/** Starts a new text send holding `text` (from "Share as Send" on a vault value). */
export function startTextSend(text: string): void {
  openDraft({ ...newDraft(), text, hidden: true });
}

export function resetSend(): void {
  Object.assign(sd, { controls: undefined, list: undefined, loading: false, busy: false, error: undefined, draft: undefined, draftAtOpen: "", confirmDelete: "" });
}

function applyControls(controls?: SendControls) {
  if (!sd.draft || sd.draft.id || controls?.access !== 2 || draftSnapshot(sd.draft) !== sd.draftAtOpen) return;
  sd.draft.specific = true;
  sd.draftAtOpen = draftSnapshot(sd.draft);
}

async function load(ctx: Ctx) {
  sd.loading = true;
  const r = await send<SendList>({ type: "sendList" });
  sd.loading = false;
  if (r.ok) {
    Object.assign(sd, { list: r.data.items, controls: r.data.controls });
    applyControls(r.data.controls);
  } else sd.error = r.error;
  ctx.rerender();
}

function errorBox(): Child {
  return sd.error ? h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, sd.error)) : null;
}

async function remove(ctx: Ctx, id: string) {
  if (sd.confirmDelete !== id) {
    sd.confirmDelete = id;
    // Disarms on its own, as the vault's delete does (twoTap), so a stray click later cannot delete.
    setTimeout(() => {
      if (sd.confirmDelete !== id) return;
      sd.confirmDelete = "";
      ctx.rerender();
    }, 4000);
    return ctx.rerender();
  }
  if (isDoubleClick()) return;
  sd.confirmDelete = "";
  const r = await send<SendList>({ type: "deleteSend", id });
  if (r.ok) {
    Object.assign(sd, { list: r.data.items, controls: r.data.controls });
    toast(ctx, t("sendDeleted"));
  } else sd.error = r.error;
  ctx.rerender();
}

async function editSend(ctx: Ctx, item: SendItem) {
  const d = editDraft(item);
  sd.busy = true;
  ctx.rerender();
  const r = await send<Record<string, unknown>>({ type: "getSend", id: item.id });
  sd.busy = false;
  if (!r.ok) {
    sd.error = r.error;
    return ctx.rerender();
  }
  const text = ci(r.data, "text");
  d.text = str(ci(text, "text"));
  d.hidden = ci(text, "hidden") === true;
  d.originalHasPassword = Boolean(ci(r.data, "password"));
  d.specific = ci(r.data, "authType") === 0;
  if (d.specific) {
    d.emails = str(ci(r.data, "emails"));
    d.previousEmails = d.emails;
  }
  d.hideEmail = ci(r.data, "hideEmail") === true;
  d.orig = { maxAccess: d.maxAccess, disabled: d.disabled, text: d.text, hidden: d.hidden, hideEmail: d.hideEmail };
  openDraft(d);
  ctx.rerender();
}

const sendDate = (iso: string) => (iso ? day(iso) : "");

function sendRow(ctx: Ctx, s: SendItem): HTMLElement {
  const armed = sd.confirmDelete === s.id;
  const flags = [s.hasPassword ? t("sendPasswordProtected") : "", s.emailVerified ? t("sendEmailProtected") : "", s.disabled ? t("sendDisabled") : ""].filter(Boolean).join(", ");
  return h(
    "div",
    { class: "row", role: "listitem" },
    // The name opens the Send for editing, as a vault row opens its item; status is written out under it.
    h(
      s.failed ? "div" : "button",
      s.failed ? { class: "row-main" } : { type: "button", class: "row-main", onclick: () => ((sd.error = undefined), void editSend(ctx, s)) },
      // What the Send holds, at a glance: a file or a text.
      h("span", { class: "tile glyph", "aria-hidden": "true" }, icon(s.type === 1 ? "attach" : "note")),
      h(
        "div",
        { class: "body" },
        h("span", { class: "title" }, s.failed ? t("decryptFailed") : s.name),
        h("span", { class: "sub wrap" }, t("sendDeletes", sendDate(s.deletionDate))),
        flags ? h("span", { class: "sub wrap" }, flags) : null,
        armed ? h("span", { class: "sub wrap warn-text", role: "status" }, t("tapAgainToDelete")) : null,
      ),
    ),
    h(
      "span",
      { class: "field-actions hover-actions" },
      s.failed ? null : iconButton("copy", t("copyLinkNamed", s.name), () => void copy(ctx, s.link)),
      // Armed, the icon turns red in place (the row does not shift) and the row says it in words below.
      armed
        ? iconButton("trash", t("tapAgainToDelete"), () => void remove(ctx, s.id), { class: "icon-btn danger" })
        : iconButton("trash", t("deleteNamed", s.name), () => void remove(ctx, s.id)),
    ),
  );
}

function listBody(ctx: Ctx, items: SendItem[]): HTMLElement {
  if (sd.loading && !sd.list) return progress();
  if (!sd.list) return retryButton(() => ((sd.error = undefined), ctx.rerender())); // rendering without a list or an error loads it
  if (items.length) return h("div", { class: "group", role: "list" }, ...items.map((s) => sendRow(ctx, s)));
  return h(
    "div",
    { class: "empty" },
    h("strong", {}, t("noSends")),
    h("p", {}, t("noSendsHint")),
    h("button", { type: "button", class: "btn filled small", onclick: () => (openDraft(newDraft()), ctx.rerender()) }, icon("plus"), t("newSend")),
  );
}

function listView(ctx: Ctx): HTMLElement {
  const items = sd.list ?? [];
  return h(
    "div",
    { class: "page" },
    h(
      "div",
      { class: "top" },
      h("h1", { class: "grow" }, t("send")),
      // The empty list leads with its own "New Send": the header one would say it twice.
      h("button", { type: "button", class: "icon-btn sm add", hidden: !!sd.list && !items.length, "aria-label": t("newSend"), title: t("newSend"), onclick: () => (openDraft(newDraft()), ctx.rerender()) }, icon("plus")),
    ),
    errorBox(),
    sd.busy ? progress() : null,
    listBody(ctx, items),
  );
}

function textDelta(d: Draft): Record<string, unknown> | undefined {
  if (d.kind !== "text") return undefined;
  if (!d.id) return { text: d.text, hidden: d.hidden };
  const edit: Record<string, unknown> = {};
  if (d.orig?.text !== d.text) edit.text = d.text;
  if (d.orig?.hidden !== d.hidden) edit.hidden = d.hidden;
  return Object.keys(edit).length ? edit : undefined;
}

function accessDelta(d: Draft) {
  if (d.specific && d.emails !== d.previousEmails) return { emails: recipients(d.emails) };
  return d.password ? { password: d.password } : {};
}

function buildSendBody(d: Draft): Record<string, unknown> {
  const out: Record<string, unknown> = { name: d.name.trim(), ...accessDelta(d) };
  if (d.id) out.id = d.id;
  if (d.orig?.hideEmail !== d.hideEmail) out.hideEmail = d.hideEmail;
  if (d.days) out.deletionDate = new Date(Date.now() + d.days * 86_400_000).toISOString();
  if (d.orig?.maxAccess !== d.maxAccess) out.maxAccessCount = d.maxAccess ? Number(d.maxAccess) : null;
  if (d.orig?.disabled !== d.disabled) out.disabled = d.disabled;
  const text = textDelta(d);
  if (text) out.text = text;
  return out;
}

function validateAccess(d: Draft): string | undefined {
  const policy = sd.controls;
  if (passwordOptions(d).required && !d.password) return t("sendPasswordRequired");
  if (policy) {
    if (policy.disabled) return t("sendDisabledPolicy");
    if (policy.noHide && d.hideEmail) return t("sendShowEmail");
    if (policy.access === 2 && !d.specific) return t("sendRequireRecipients");
    if (policy.access === 1 && d.specific) return t("sendRequirePassword");
  }
  return d.specific ? recipientError(d, policy) : undefined;
}

function passwordOptions(d: Draft) {
  if (d.originalHasPassword && !d.removePassword) return { label: "newPasswordOptional", required: false };
  const required = !d.specific && (d.previousEmails !== undefined || sd.controls?.access === 1);
  return { label: required ? "password" : "sendPasswordOptional", required };
}

function recipientError(d: Draft, policy?: SendControls): string | undefined {
  if (!validRecipients(d.emails)) return t("sendInvalidRecipients");
  if (!allowedRecipients(d.emails, policy?.domains ?? [])) return t("sendDomainDenied");
  return undefined;
}

function validateDraft(d: Draft): string | undefined {
  if (!d.id && d.kind === "file" && !d.file) return t("chooseFile");
  if (d.file && d.kind === "file" && d.file.size > MAX_UPLOAD_BYTES) return t("fileTooLarge");
  return undefined;
}

/** The file of a new file send, read; `unread`: it was moved or deleted since it was chosen. */
async function chosenFile(d: Draft): Promise<{ file?: { name: string; data: string }; unread?: true }> {
  if (d.id || d.kind !== "file" || !d.file) return {};
  const data = await fileBase64(d.file);
  return data === undefined ? { unread: true } : { file: { name: d.file.name, data } };
}

async function create(ctx: Ctx, d: Draft) {
  if (!d.name.trim()) return fieldError("send-name", t("nameRequired"));
  const err = validateDraft(d) ?? validateAccess(d);
  if (err) {
    sd.error = err;
    return ctx.rerender();
  }
  sd.busy = true;
  sd.error = undefined;
  ctx.rerender();
  const asked = sessionNow();
  const request = { send: buildSendBody(d), previousEmails: d.previousEmails, hadPassword: d.originalHasPassword, removePassword: d.removePassword };
  const { file, unread } = await chosenFile(d);
  // A lock or another account while the file was read: this send was meant for the session before.
  if (asked !== sessionNow()) {
    sd.busy = false;
    return ctx.rerender();
  }
  const r: Response<SendList> = unread ? { ok: false, error: t("fileUnreadable") } : await send<SendList>({ type: "saveSend", ...request, file });
  sd.busy = false;
  if (!r.ok) {
    sd.error = r.error;
    return ctx.rerender();
  }
  Object.assign(sd, { list: r.data.items, controls: r.data.controls, draft: undefined });
  const created = r.data.items.find((s) => s.id === r.data.createdId);
  if (created) await copy(ctx, created.link).catch(() => toast(ctx, t("saved")));
  else toast(ctx, t("saved"));
  ctx.rerender();
}

function sendField(id: string, label: string, control: HTMLElement, trailing?: Child): HTMLElement {
  (control.querySelector("select") ?? control).id = id;
  return h("div", { class: "field" }, h("label", { for: id }, h("span", {}, label), control), trailing);
}

function sendContentField(ctx: Ctx, d: Draft, isNew: boolean): Child {
  if (d.kind === "text") return sendField("send-text", t("sendText"), h("textarea", { rows: 4, value: d.text, oninput: (e: Event) => (d.text = inputVal(e)) }));
  if (!isNew) return null;
  // The app's own row instead of the browser's "Choose File / no file selected"; it names the chosen file.
  return h(
    "label",
    { class: "row form-row" },
    icon("attach"),
    h("div", { class: "body" }, h("span", { class: "title" }, d.file?.name ?? t("chooseFile"))),
    h("input", { type: "file", class: "sr-only", "aria-label": t("sendFile"), onchange: (e: Event) => ((d.file = firstFile(e)), ctx.rerender()) }),
  );
}

const toggleRow = (ic: IconName, label: string, checked: boolean, onChange: (on: boolean) => void, cls = "row form-row") =>
  h("label", { class: cls }, icon(ic), h("div", { class: "body" }, label), switchOf(h("input", { type: "checkbox", checked, "aria-label": label, onchange: (e: Event) => onChange(checkedOf(e)) })));

function removePasswordRow(ctx: Ctx, d: Draft): Child {
  if (!d.id || !d.originalHasPassword || d.specific || sd.controls?.access === 1) return null;
  return h(
    "label",
    { class: "row form-row" },
    icon("lock"),
    h("div", { class: "body" }, h("span", { class: "title" }, t("removePassword")), h("span", { class: "sub wrap" }, t("removeSendPasswordHint"))),
    switchOf(h("input", { type: "checkbox", checked: d.removePassword, "aria-label": t("removePassword"), onchange: (e: Event) => ((d.removePassword = checkedOf(e)), (d.password = ""), ctx.rerender()) })),
  );
}

function recipientFields(ctx: Ctx, d: Draft): Child[] {
  const toggle = toggleRow("lock", t("sendSpecific"), d.specific, (on) => {
    d.specific = on;
    d.password = "";
    d.removePassword = false;
    ctx.rerender();
  });
  const fields: Child[] = [toggle];
  if (!d.specific) {
    if (d.previousEmails !== undefined) fields.push(h("p", { class: "caption" }, t("sendReplaceEmail")));
    return fields;
  }
  fields.push(sendField("send-emails", t("sendRecipients"), h("input", { type: "email", multiple: true, required: true, value: d.emails, oninput: (e: Event) => (d.emails = inputVal(e)) })));
  fields.push(h("p", { class: "caption" }, t(d.originalHasPassword ? "sendReplacePassword" : "sendRecipientHint")));
  for (const list of sd.controls?.domains ?? []) fields.push(h("p", { class: "caption" }, t("sendAllowedDomains", list.join(", "))));
  return fields;
}

function createView(ctx: Ctx, d: Draft): HTMLElement {
  const input = (key: "name" | "password" | "maxAccess", props: Props) =>
    h("input", { ...props, value: d[key], oninput: (e: Event) => (d[key] = inputVal(e)) });
  const kindChip = (kind: Draft["kind"], label: string, ic: IconName) =>
    h("button", { type: "button", class: "chip", "aria-pressed": String(d.kind === kind), onclick: () => ((d.kind = kind), ctx.rerender()) }, icon(ic), label);
  const isNew = !d.id;
  // Edit: 0 keeps the current deletion date.
  const dayChoices: number[] = isNew ? [...DELETION_DAYS] : [0, ...DELETION_DAYS];
  const dayLabel = (n: number) => (n ? plural("days", n) : t("sendDeletes", d.deletionDate ? day(d.deletionDate) : ""));
  const pw = passwordOptions(d);
  const pwInput = input("password", { type: "password", autocomplete: "new-password", disabled: d.removePassword, required: pw.required });
  const exit = () => ((sd.draft = undefined), (sd.error = undefined), ctx.rerender());
  const back = () => {
    if (draftSnapshot(d) === sd.draftAtOpen) return exit();
    if (!(st.confirmDelete && st.armed === "send-discard")) toast(ctx, t("unsavedChanges"), { info: true, action: { label: t("discard"), run: exit, shortcut: false } });
    twoTap(ctx, exit, "send-discard");
  };
  return h(
    "form",
    { class: "page", onsubmit: (e: Event) => (e.preventDefault(), void create(ctx, d)) },
    h("div", { class: "top" }, iconButton("back", t("cancel"), back), h("h1", {}, t(isNew ? "newSend" : "editSend"))),
    isNew ? h("div", { class: "chips segmented", role: "group", "aria-label": t("sendType") }, kindChip("text", t("sendText"), "note"), kindChip("file", t("sendFile"), "attach")) : null,
    sendField("send-name", t("name"), input("name", { required: true, "data-autofocus": "1" })),
    sendContentField(ctx, d, isNew),
    d.kind === "text" ? toggleRow("eyeOff", t("hideText"), d.hidden, (on) => (d.hidden = on)) : null,
    sendField(
      "send-days",
      t("deleteAfter"),
      withChevron(h("select", { onchange: (e: Event) => (d.days = Number(inputVal(e))) }, ...dayChoices.map((n) => h("option", { value: String(n), selected: n === d.days }, dayLabel(n))))),
    ),
    ...recipientFields(ctx, d),
    !d.specific && sendField("send-password", t(pw.label), pwInput, revealToggle(pwInput)),
    sendField("send-max", t("maxAccessOptional"), input("maxAccess", { type: "number", min: 1, inputMode: "numeric" })),
    removePasswordRow(ctx, d),
    toggleRow("eyeOff", t("hideEmail"), d.hideEmail, (on) => (d.hideEmail = on)),
    !isNew && toggleRow("disable", t("disableSend"), d.disabled, (on) => (d.disabled = on)),
    sd.busy ? progress() : null,
    h("div", { class: "editor-footer" }, errorBox(), h("button", { type: "submit", class: "btn filled wide", disabled: sd.busy }, t(isNew ? "createSendCopyLink" : "save"))),
  );
}

export function sendScreen(ctx: Ctx): HTMLElement {
  if (!sd.list && !sd.loading && !sd.error) void load(ctx);
  return sd.draft ? createView(ctx, sd.draft) : listView(ctx);
}

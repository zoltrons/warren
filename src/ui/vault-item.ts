// Item view: schema-driven field display, websites, custom fields, notes, history, attachments, actions.
import { groupCardNumber, shownBrand } from "../shared/card.ts";
import { linkedKey } from "../shared/linked-fields.ts";
import { hasMarkup, toggleTask } from "../shared/markdown.ts";
import { isInsecureUri, mainPage, toHttps } from "../shared/uri-tools.ts";
import type { VaultItem } from "../shared/messages.ts";
import { type Child, firstFile, h, isRecord, plural, send, t, UI_LOCALE, when } from "./dom.ts";
import { icon } from "./icons.ts";
import { renderMarkdown } from "./markdown.ts";
import { pwnedCount } from "./pwned.ts";
import { startEdit, uriMatchLabel } from "./vault-edit.ts";
import {
  actionRow,
  download,
  expiryRow,
  fieldRow,
  hideForReprompt,
  identityActions,
  moreButton,
  repromptView,
  totpRow,
  twoTap,
  upload,
  vaultAction,
} from "./vault-item-parts.ts";
import { fill } from "./vault-list.ts";
import { passwordIsOld } from "./vault-list-rows.ts";
import { label, SCHEMA, type Spec, strength, TYPE_LABEL } from "./vault-schema.ts";
import {
  actOnClick,
  copyButton,
  copyOnClick,
  type Ctx,
  errorBox,
  iconButton,
  type Json,
  type MenuItem,
  obj,
  open,
  progress,
  REPROMPT_CHECK_MS,
  section,
  sectionTitle,
  spacer,
  st,
  str,
  tile,
  timers,
  toast,
  topBar,
  webUrl,
} from "./vault-shared.ts";
import { collectionName, writableCollections, writableOrgs } from "./vault-tools.ts";

export { label, SCHEMA, type Spec, strength } from "./vault-schema.ts";
export { largeTypeView, qrView, repromptView, twoTap, vaultAction } from "./vault-item-parts.ts";

const jsonList = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const fmtDate = (v: unknown) => (typeof v === "string" && v ? when(v) : "");

/** Fill / open actions for the item, when a web page is open (a login for another site asks first) or the item has a site. */
export function quickActions(ctx: Ctx, id: string, uris: string[], login: boolean): Child {
  const onSite = login && !!st.page?.host;
  const url = uris.map(webUrl).find(Boolean);
  if (!onSite && !url) return null;
  return h(
    "div",
    { class: "quick" },
    onSite ? h("button", { type: "button", class: "btn tonal", onclick: () => void fill(ctx, id) }, icon("fill"), t("fillThisSite")) : null,
    url
      ? h(
          "a",
          { class: "btn text", href: url, target: "_blank", rel: "noopener noreferrer", onclick: (e: Event) => (e.preventDefault(), void chrome.tabs.create({ url })) },
          icon("external"),
          t("openWebsite"),
        )
      : null,
  );
}

export async function checkBreach(ctx: Ctx, id: string, password: string) {
  st.pwned = { text: t("checking"), bad: false };
  ctx.rerender();
  let result: { text: string; bad: boolean };
  try {
    const n = await pwnedCount(password);
    result = n > 0 ? { text: t("pwnedFound", n.toLocaleString(UI_LOCALE)), bad: true } : { text: t("pwnedClean"), bad: false };
  } catch {
    result = { text: t("pwnedFailed"), bad: false };
  }
  if (st.route.kind !== "item" || st.route.id !== id) return; // the user moved on
  st.pwned = result;
  ctx.rerender();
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
    h("p", { class: "caption" }, t("memoryHint")),
    h("div", { class: "field-card-bottom" }, input, h("button", { type: "submit", class: "btn tonal small" }, t("check"))),
    verdict === undefined ? null : h("div", { class: `notice ${verdict ? "info" : "warn"}` }, icon(verdict ? "check" : "error"), h("div", {}, t(verdict ? "memoryMatch" : "memoryMismatch"))),
  );
}

/**
 * A URI with its host leading and the scheme and path quiet around it, so which site it is reads at a glance. Cut on
 * the text as saved (not a parsed URL), so what is shown is exactly what is stored; no "://" leaves it whole.
 */
function uriParts(uri: string): Child[] {
  const at = uri.indexOf("://");
  if (at < 0) return [uri];
  const start = at + 3;
  const end = uri.slice(start).search(/[/?#]/);
  const stop = end < 0 ? uri.length : start + end;
  return [h("span", { class: "quiet" }, uri.slice(0, start)), uri.slice(start, stop), stop < uri.length ? h("span", { class: "quiet" }, uri.slice(stop)) : null];
}

/** A website row: open, copy, and a menu with the main page and the https upgrade. */
export function uriRow(ctx: Ctx, index: number, uri: string, match: number | null, onHttps: ((to: string) => void) | undefined): HTMLElement {
  const href = webUrl(uri);
  const insecure = isInsecureUri(uri);
  const front = mainPage(uri);
  const https = onHttps ? toHttps(uri) : undefined;
  const items: MenuItem[] = [];
  if (front) items.push({ label: t("openMainPage"), icon: "home", onClick: () => void chrome.tabs.create({ url: front }) });
  if (https && onHttps) items.push({ label: t("switchToHttps"), icon: "shield", onClick: () => onHttps(https) });
  // The site's own "change your password" page (W3C well-known URL); sites without one usually redirect home.
  if (href) items.push({ label: t("changePasswordPage"), icon: "key", onClick: () => void chrome.tabs.create({ url: new URL("/.well-known/change-password", href).href }) });
  const sub = [insecure ? t("insecureUri") : "", match !== null ? uriMatchLabel(match) : ""].filter(Boolean).join(", ");
  return h(
    "div",
    { class: "row" },
    icon(insecure ? "error" : "globe"),
    h("div", copyOnClick(ctx, `uri.${index}`, () => uri, uri), h("span", { class: "title ellipsis" }, ...uriParts(uri)), sub ? h("span", { class: `sub${insecure ? " warn" : ""}` }, sub) : null),
    h("span", { class: "field-actions" }, href ? iconButton("external", t("openWebsite"), () => void chrome.tabs.create({ url: href })) : null, copyButton(ctx, `uri.${index}`, uri, t("copyField", uri)), moreButton(ctx, uri, items)),
  );
}

export const NOTES_KEY = "formatNotes";
export const notesFormatted = (): boolean => {
  try {
    return localStorage.getItem(NOTES_KEY) === "1";
  } catch {
    return false;
  }
};

function schemaFieldRow(ctx: Ctx, item: { id: string; name: string; type: number }, f: Spec, v: string): Child {
  if (item.type === 1 && f.key === "totp") return totpRow(ctx, item.id, v, item.name);
  const s = item.type === 1 && f.key === "password" ? strength(v) : undefined;
  return fieldRow(ctx, f.key, label(f.key), v, {
    icon: f.icon,
    secret: f.secret,
    mono: f.mono,
    display: item.type === 3 && f.key === "number" ? groupCardNumber(v) : undefined,
    extra: s ? h("span", { class: `badge s${s.level}` }, s.label) : null,
  });
}

const passkeyRow = (passkey: Json) =>
  h("div", { class: "row field-row" }, icon("fingerprint"), h("div", { class: "body" }, h("span", { class: "label" }, t("passkey")), h("span", { class: "value" }, t("passkeyCreated", passkey.creationDate ? when(str(passkey.creationDate)) : ""))));

const passkeyOf = (type: number, data: Json) =>
  type === 1 && Array.isArray(data.fido2Credentials) ? obj(data.fido2Credentials[0]) : undefined;

function schemaRows(ctx: Ctx, id: string, item: Json, type: number, data: Json): Child[] {
  const rows: Child[] = [];
  const expiry = type === 3 ? expiryRow(ctx, str(data.expMonth), str(data.expYear)) : undefined;
  // Like the official clients: the passkey sits after the password as "Created <date>"; creationDate is not encrypted.
  const passkey = passkeyOf(type, data);
  const meta = { id, name: str(item.name), type };
  for (const f of SCHEMA[type]?.fields ?? []) {
    if (passkey && f.key === "totp") rows.push(passkeyRow(passkey));
    const v = str(data[f.key]);
    if (!v) continue;
    if (expiry && f.key === "expMonth") rows.push(expiry);
    else if (!expiry || f.key !== "expYear") rows.push(schemaFieldRow(ctx, meta, f, v));
  }
  return rows;
}

function customFieldRow(ctx: Ctx, item: Json, fields: Json[], type: number, editable: boolean) {
  return (f: Json, i: number): HTMLElement => {
    const kind = Number(f.type);
    if (kind === 3) {
      const lk = linkedKey(type, f.linkedId);
      // Which field it stands for, not its value: that is already on this screen, with its own protection.
      return h("div", { class: "row" }, icon("note"), h("div", { class: "body" }, h("span", { class: "label" }, str(f.name) || t("untitled")), h("span", { class: "value" }, lk ? `${t("fieldLinked")}: ${label(lk)}` : t("fieldLinked"))));
    }
    if (kind === 2) {
      const toggle = () => void vaultAction(ctx, { type: "saveItem", item: { ...item, fields: fields.map((x, j) => (j === i ? { ...x, value: str(x.value) === "true" ? "false" : "true" } : x)) } }, "saved", false);
      return h(
        editable ? "button" : "div",
        { class: "row", ...(editable ? { type: "button", disabled: st.busy, onclick: toggle } : {}) },
        icon("note"),
        h("div", { class: "body" }, h("span", { class: "label" }, str(f.name)), h("span", { class: "value" }, t(str(f.value) === "true" ? "yes" : "no"))),
      );
    }
    return fieldRow(ctx, `field.${i}`, str(f.name) || t("untitled"), str(f.value), { icon: "note", secret: kind === 1 });
  };
}

function statusBanner(inTrash: boolean, inArchive: boolean, summary: VaultItem | undefined): Child {
  if (inTrash) return h("div", { class: "notice warn" }, icon("trash"), h("div", {}, t("inTrash")));
  if (inArchive) return h("div", { class: "notice" }, icon("archive"), h("div", {}, t("inArchive")));
  if (summary?.readOnly && !summary.failed) return h("div", { class: "notice" }, icon("lock"), h("div", {}, t("readOnlyItem")));
  return null;
}

function notesSection(ctx: Ctx, item: Json, editable: boolean, inTrash: boolean): Child[] {
  const notes = str(item.notes);
  if (!notes) return [];
  // A ticked box is saved at once, like a favorite star: no edit screen for a to-do list.
  const onToggle = editable && !inTrash ? (line: number) => void vaultAction(ctx, { type: "saveItem", item: { ...item, notes: toggleTask(notes, line) } }, "saved", false) : undefined;
  const formatted = notesFormatted();
  return [
    h(
      "div",
      { class: "section-head" },
      sectionTitle(t("notes")),
      hasMarkup(notes) ? h("button", { type: "button", class: "chip small", "aria-pressed": String(formatted), onclick: () => (localStorage.setItem(NOTES_KEY, formatted ? "0" : "1"), ctx.rerender()) }, t("formatNotes")) : null,
    ),
    formatted ? renderMarkdown(notes, onToggle) : h("div", { class: "notes" }, notes),
  ];
}

function historySection(ctx: Ctx, history: Json[]): Child[] {
  if (!history.length) return [];
  const rows = st.reveal.has("history")
    ? history.map((p, i) => fieldRow(ctx, `history.${i}`, fmtDate(p.lastUsedDate), str(p.password), { icon: "key", secret: true, mono: true }))
    : [actionRow("history", plural("showPasswordHistory", history.length), () => (st.reveal.add("history"), ctx.rerender()))];
  return section(t("passwordHistory"), ...rows);
}

function attachmentsSection(ctx: Ctx, id: string, attachments: Json[], canEdit: boolean): Child[] {
  const rows = attachments.map((a) => {
    const aid = str(a.id);
    const armed = st.confirmDelete > 0 && st.armed === aid;
    return h(
      "div",
      { class: "row" },
      icon("attach"),
      h("div", actOnClick(t("downloadNamed", str(a.fileName)), () => void download(ctx, id, aid)), h("span", { class: "title ellipsis" }, str(a.fileName) || t("untitled")), h("span", { class: "sub" }, str(a.sizeName))),
      iconButton("download", t("downloadNamed", str(a.fileName)), () => void download(ctx, id, aid)),
      canEdit
        ? iconButton("trash", armed ? t("tapAgainToDelete") : t("deleteNamed", str(a.fileName)), () => twoTap(ctx, () => void vaultAction(ctx, { type: "deleteAttachment", cipherId: id, attachmentId: aid }, "deleted", false), aid), armed ? { class: "icon-btn danger" } : {})
        : null,
    );
  });
  const addRow = canEdit
    ? h("label", { class: "row" }, icon("plus"), h("div", { class: "body" }, h("span", { class: "title" }, t("addAttachment"))), h("input", { type: "file", class: "sr-only", "aria-label": t("addAttachment"), onchange: (e: Event) => void upload(ctx, id, firstFile(e)) }))
    : null;
  return section(t("attachments"), ...rows, addRow);
}

function detailsSection(ctx: Ctx, item: Json): Child[] {
  const folder = st.list?.folders.find((f) => f.id === item.folderId);
  const org = st.list?.organizations?.find((o) => o.id === item.organizationId);
  const colIds = Array.isArray(item.collectionIds) ? item.collectionIds.filter((c): c is string => typeof c === "string") : [];
  const collections = colIds.map((c) => st.list?.collections?.find((x) => x.id === c)).filter((c) => c !== undefined).map(collectionName).filter(Boolean);
  return section(
    t("details"),
    org ? h("div", { class: "row" }, icon("shield"), h("div", { class: "body" }, h("span", { class: "label" }, t("organization")), h("span", { class: "value" }, org.name))) : null,
    collections.length ? h("div", { class: "row" }, icon("folder"), h("div", { class: "body" }, h("span", { class: "label" }, t("collections")), h("span", { class: "value" }, collections.join(", ")))) : null,
    // A click on the folder lists its items, as its chip in the list does.
    folder
      ? h("div", { class: "row" }, icon("folder"), h("div", actOnClick(t("showFolderItems", folder.name), () => ((st.folder = folder.id), (st.query = ""), open(ctx, { kind: "list" }))), h("span", { class: "label" }, t("folder")), h("span", { class: "value" }, folder.name)), icon("chevron"))
      : null,
    item.revisionDate ? h("div", { class: "row" }, icon("edit"), h("div", { class: "body" }, h("span", { class: "label" }, t("lastEdited")), h("span", { class: "value" }, fmtDate(item.revisionDate)))) : null,
  );
}

function orgActionRow(ctx: Ctx, id: string, item: Json, editable: boolean): Child {
  if (!editable) return null;
  if (!item.organizationId && writableOrgs().length) return actionRow("shield", t("moveToOrg"), () => open(ctx, { kind: "org", id }));
  if (item.organizationId && writableCollections(str(item.organizationId)).length) return actionRow("folder", t("editCollections"), () => open(ctx, { kind: "org", id }));
  return null;
}

function itemFooterActions(ctx: Ctx, id: string, item: Json, flags: { inTrash: boolean; inArchive: boolean; editable: boolean; canArchive: boolean }): HTMLElement {
  const { inTrash, inArchive, editable, canArchive } = flags;
  const confirm = st.confirmDelete > 0 && st.armed === "item";
  const rows: Child[] = [orgActionRow(ctx, id, item, editable && !inTrash)];
  if (canArchive) {
    rows.push(
      inArchive
        ? actionRow("archive", t("unarchive"), () => void vaultAction(ctx, { type: "unarchiveItem", id }, "unarchived"))
        : actionRow("archive", t("archive"), () => void vaultAction(ctx, { type: "archiveItem", id }, "archived", true, () => void vaultAction(ctx, { type: "unarchiveItem", id }, "unarchived", false))),
    );
  }
  if (inTrash) {
    rows.push(
      actionRow("refresh", t("restore"), () => void vaultAction(ctx, { type: "restoreItem", id }, "restored")),
      actionRow("trash", t(confirm ? "confirmPurge" : "deleteForever"), () => twoTap(ctx, () => void vaultAction(ctx, { type: "purgeItem", id }, "deleted")), true),
    );
  } else if (editable) {
    rows.push(
      actionRow("copy", t("clone"), () => startEdit(ctx, { ...structuredClone(item), id: undefined, attachments: null, name: `${str(item.name)} ${t("copySuffix")}`, passwordHistory: null }, {}, true)),
      // One click: the notice's Undo is the safety net (a second click on top of it was only friction).
      actionRow("trash", t("moveToTrash"), () => void vaultAction(ctx, { type: "deleteItem", id }, "movedToTrash", true, () => void vaultAction(ctx, { type: "restoreItem", id }, "restored", false)), true),
    );
  }
  return h("div", { class: "group" }, ...rows);
}

function loadingItemView(ctx: Ctx, id: string): HTMLElement {
  // The worker refuses to hand over a flagged item until the master password is re-entered.
  if (st.overlay?.kind === "reprompt" && st.overlay.id === id) return repromptView(ctx, id);
  if (!st.itemLoading && st.itemFailedFor !== id) {
    st.itemLoading = true;
    void send<Json>({ type: "getItem", id }).then((r) => {
      st.itemLoading = false;
      if (r.ok) st.item = r.data;
      else if (r.code === "reprompt") st.overlay = { kind: "reprompt", id };
      else {
        st.error = r.error;
        st.itemFailedFor = id; // a failed fetch is shown, not retried in a loop
      }
      ctx.rerender();
    });
  }
  return h("div", { class: "page" }, topBar(iconButton("back", t("back"), () => open(ctx, { kind: "list" }))), errorBox(), st.error ? null : progress());
}

function watchReprompt(ctx: Ctx, id: string, item: Json) {
  if (Number(item.reprompt) !== 1 || timers.reprompt) return;
  timers.reprompt = setInterval(() => {
    void send<boolean>({ type: "repromptGranted", id }).then((r) => {
      if (r.ok && !r.data && st.route.kind === "item" && st.route.id === id) hideForReprompt(ctx, id);
    });
  }, REPROMPT_CHECK_MS);
}

function passwordTools(ctx: Ctx, id: string, password: string): Child[] {
  if (!password) return [];
  const mem = st.overlay?.kind === "memory" ? st.overlay : undefined;
  return [
    // Password tools come after what the user opened the item for: the credentials and where they go.
    h("div", { class: "group" }, actionRow("shield", t("checkBreaches"), () => void checkBreach(ctx, id, password)), actionRow("memory", t("memoryTest"), () => ((st.overlay = mem ? undefined : { kind: "memory" }), ctx.rerender()))),
    st.pwned ? h("div", { class: `notice ${st.pwned.bad ? "warn" : "info"}` }, icon(st.pwned.bad ? "error" : "info"), h("div", {}, st.pwned.text)) : null,
    mem ? memoryForm(ctx, password, mem.ok) : null,
  ];
}

function itemHeader(ctx: Ctx, item: Json, editable: boolean): HTMLElement {
  const favBtn = editable
    ? iconButton(item.favorite ? "star" : "starBorder", t(item.favorite ? "unfavorite" : "favorite"), () => void vaultAction(ctx, { type: "saveItem", item: { ...item, favorite: !item.favorite } }, "saved", false), {
        class: `icon-btn${item.favorite ? " fav" : ""}`,
        "aria-pressed": String(item.favorite === true),
      })
    : null;
  return topBar(iconButton("back", t("back"), () => open(ctx, { kind: "list" })), spacer(), favBtn, editable ? iconButton("edit", t("edit"), () => startEdit(ctx, item)) : null);
}

/**
 * A weak, reused or old password: opens the site's change-password page (the standard /.well-known/change-password
 * address), and Warren fills that form with the current password and a new one (background/change-password.ts).
 */
function changeOnSite(ctx: Ctx, summary: VaultItem | undefined, uris: string[]): Child {
  if (!summary || summary.readOnly || !uris.some((u) => webUrl(u)) || !(summary.weak || summary.reused || passwordIsOld(summary))) return null;
  const run = async () => {
    const r = await send({ type: "startPasswordChange", id: summary.id });
    if (!r.ok) toast(ctx, r.error, { error: true });
  };
  return h("button", { type: "button", class: "btn text small", onclick: () => void run() }, icon("external"), t("changeOnSite"));
}

function loginMetaNodes(ctx: Ctx, item: Json, login: Json | undefined, summary: VaultItem | undefined, editable: boolean): Child[] {
  const rawUris = jsonList(login?.uris);
  const uriEntries = rawUris.map((u) => ({ uri: str(u.uri), match: typeof u.match === "number" ? u.match : null })).filter((u) => u.uri);
  const reused = summary?.reused ?? 0;
  const fixUri = (from: string, to: string) =>
    void vaultAction(ctx, { type: "saveItem", item: { ...item, login: { ...login, uris: rawUris.map((x) => (str(x.uri) === from ? { ...x, uri: to } : x)) } } }, "saved", false);
  return [
    reused
      ? h("div", { class: "notice warn" }, icon("error"), h("div", {}, plural("reusedNotice", reused)), h("button", { type: "button", class: "btn text small", onclick: () => ((st.folder = "reused"), open(ctx, { kind: "list" })) }, t("showReused")))
      : null,
    login?.passwordRevisionDate ? h("p", { class: "caption" }, t("passwordChanged", fmtDate(login.passwordRevisionDate))) : null,
    changeOnSite(ctx, summary, uriEntries.map((u) => u.uri)),
    ...section(t("websites"), ...uriEntries.map(({ uri: u, match }, i) => uriRow(ctx, i, u, match, editable ? (to) => fixUri(u, to) : undefined))),
  ];
}

function itemSummaryOf(id: string): VaultItem | undefined {
  return [...(st.list?.items ?? []), ...(st.list?.archive ?? []), ...(st.list?.trash ?? [])].find((i) => i.id === id);
}

function itemMeta(id: string, item: Json) {
  const inTrash = !!item.deletedDate;
  const inArchive = !inTrash && !!item.archivedDate;
  const summary = itemSummaryOf(id);
  const type = Number(item.type);
  const canEdit = !summary?.readOnly && type >= 1 && type <= 8;
  const schema = SCHEMA[type];
  const data = schema ? (obj(item[schema.obj]) ?? {}) : {};
  const login = type === 1 ? data : undefined;
  const uris = jsonList(login?.uris).map((u) => str(u.uri)).filter(Boolean);
  const brand = type === 3 ? shownBrand(str(data.brand), str(data.number)) : "";
  return { inTrash, inArchive, summary, type, editable: canEdit && !inTrash, canArchive: canEdit && !inTrash, data, login, uris, brand };
}

export function itemView(ctx: Ctx, id: string): HTMLElement {
  const item = st.item?.id === id ? st.item : undefined;
  if (!item) return loadingItemView(ctx, id);
  watchReprompt(ctx, id, item);
  const m = itemMeta(id, item);
  const rows = schemaRows(ctx, id, item, m.type, m.data);
  const fields = jsonList(item.fields);
  return h(
    "div",
    {
      class: "page item-page",
      // A dropped file must never navigate the popup away; on an editable personal item it becomes an attachment.
      ondragover: (e: DragEvent) => e.preventDefault(),
      ondrop: (e: DragEvent) => {
        e.preventDefault();
        if (m.editable) void upload(ctx, id, e.dataTransfer?.files[0]);
      },
    },
    itemHeader(ctx, item, m.editable),
    h("div", { class: "hero" }, tile(str(item.name), m.type, m.uris, m.brand), h("div", { class: "body" }, h("h1", {}, str(item.name) || t("untitled")), h("span", { class: "sub" }, t(TYPE_LABEL[m.type] ?? "untitled")))),
    quickActions(ctx, id, m.uris, m.type === 1 && !m.inTrash),
    errorBox(),
    statusBanner(m.inTrash, m.inArchive, m.summary),
    item.viewPassword === false ? h("div", { class: "notice" }, icon("lock"), h("div", {}, t("passwordHiddenByOrg"))) : null,
    rows.length ? h("div", { class: "group" }, ...rows) : null,
    m.type === 4 ? identityActions(m.data) : null,
    ...loginMetaNodes(ctx, item, m.login, m.summary, m.editable),
    ...passwordTools(ctx, id, m.type === 1 ? str(m.data.password) : ""),
    ...section(t("customFields"), ...fields.map(customFieldRow(ctx, item, fields, m.type, m.editable))),
    ...notesSection(ctx, item, m.editable, m.inTrash),
    ...historySection(ctx, jsonList(item.passwordHistory)),
    ...attachmentsSection(ctx, id, jsonList(item.attachments), m.editable && !m.inTrash),
    ...detailsSection(ctx, item),
    itemFooterActions(ctx, id, item, m),
  );
}

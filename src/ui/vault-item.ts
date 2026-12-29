// Item view: schema-driven field display, websites, custom fields, notes, history, attachments, actions.
import { groupCardNumber, shownBrand } from "../shared/card.ts";
import { linkedKey } from "../shared/linked-fields.ts";
import { hasMarkup, toggleTask } from "../shared/markdown.ts";
import { isInsecureUri, mainPage, toHttps } from "../shared/uri-tools.ts";
import type { VaultItem } from "../shared/messages.ts";
import { checkedOf, type Child, firstFile, h, plural, send, switchOf, t, UI_LOCALE, when } from "./dom.ts";
import { icon } from "./icons.ts";
import { renderMarkdown } from "./markdown.ts";
import { stalePasskeyBanner } from "./notices.ts";
import { pwnedCount } from "./pwned.ts";
import { startEdit, uriMatchLabel } from "./vault-edit.ts";
import {
  actionRow,
  download,
  expiryRow,
  fieldRow,
  hideForReprompt,
  identityActions,
  memoryForm,
  moreButton,
  passkeyRow,
  repromptView,
  statusBanner,
  totpRow,
  trashActions,
  twoTap,
  upload,
  vaultAction,
} from "./vault-item-parts.ts";
import { fill } from "./vault-list.ts";
import { siteActions } from "./vault-site-actions.ts";
import { label, SCHEMA, type Spec, strength, strengthText, TYPE_LABEL } from "./vault-schema.ts";
import {
  actOnClick,
  copiedClass,
  copiedIcon,
  copiedLabel,
  copyButton,
  copyOnClick,
  type Ctx,
  errorBox,
  goBack,
  iconButton,
  type Json,
  jsonList,
  type MenuItem,
  narrowTo,
  obj,
  open,
  progress,
  section,
  sectionTitle,
  st,
  str,
  tile,
  topBar,
  watchReprompt,
  webUrl,
} from "./vault-shared.ts";
import { collectionName, writableCollections, writableOrgs } from "./vault-tools.ts";

export { label, SCHEMA, type Spec, strength } from "./vault-schema.ts";
export { largeTypeView, qrView, repromptView, twoTap, vaultAction } from "./vault-item-parts.ts";

const fmtDate = (v: unknown) => (typeof v === "string" && v ? when(v) : "");

/**
 * Fill / open actions for the item, when a web page is open (a login for another site asks first) or the item has a
 * site. `fillable`: a login, card, identity, SSH key (its public key) or document, not in the trash.
 */
export function quickActions(ctx: Ctx, id: string, uris: string[], fillable: boolean): Child {
  const onSite = fillable && !!st.page?.host;
  const url = uris.map(webUrl).find(Boolean);
  if (!onSite && !url) return null;
  return h(
    "div",
    { class: "quick" },
    onSite ? h("button", { type: "button", class: "btn filled", onclick: () => void fill(ctx, id) }, icon("fill"), t("fillThisSite")) : null,
    url
      ? h(
          "a",
          { class: "btn tonal", href: url, target: "_blank", rel: "noopener noreferrer", onclick: (e: Event) => (e.preventDefault(), void chrome.tabs.create({ url })) },
          icon("external"),
          t("openWebsite"),
        )
      : null,
  );
}

export async function checkBreach(ctx: Ctx, id: string, password: string) {
  st.pwned = { text: t("checking"), state: "unknown" };
  ctx.rerender();
  let result: NonNullable<typeof st.pwned>;
  try {
    const n = await pwnedCount(password);
    result = n > 0 ? { text: t("pwnedFound", n.toLocaleString(UI_LOCALE)), state: "bad" } : { text: t("pwnedClean"), state: "clean" };
  } catch {
    result = { text: t("pwnedFailed"), state: "unknown" };
  }
  if (st.route.kind !== "item" || st.route.id !== id) return; // the user moved on
  st.pwned = result;
  ctx.rerender();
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

/** A website row: a click copies it; open, and a menu with the main page and the https upgrade. */
export function uriRow(ctx: Ctx, index: number, uri: string, match: number | null, onHttps: ((to: string) => void) | undefined): HTMLElement {
  const href = webUrl(uri);
  const insecure = isInsecureUri(uri);
  const front = mainPage(uri);
  const https = onHttps ? toHttps(uri) : undefined;
  const items: MenuItem[] = [];
  if (front) items.push({ label: t("openMainPage"), icon: "home", onClick: () => void chrome.tabs.create({ url: front }) });
  if (https && onHttps) items.push({ label: t("switchToHttps"), icon: "lock", onClick: () => onHttps(https) });
  // The site's own "change your password" page (W3C well-known URL); sites without one usually redirect home.
  if (href) items.push({ label: t("changePasswordPage"), icon: "key", onClick: () => void chrome.tabs.create({ url: new URL("/.well-known/change-password", href).href }) });
  const sub = [insecure ? t("insecureUri") : "", match !== null ? uriMatchLabel(match) : ""].filter(Boolean).join(", ");
  return h(
    "div",
    { class: "row" },
    copiedIcon(`uri.${index}`, insecure ? "error" : "globe"),
    h("div", copyOnClick(ctx, `uri.${index}`, () => uri, uri), h("span", { class: "title ellipsis" }, ...uriParts(uri)), sub ? h("span", { class: `sub${insecure ? " warn" : ""}` }, sub) : null),
    h("span", { class: "field-actions" }, href ? iconButton("external", t("openWebsite"), () => void chrome.tabs.create({ url: href })) : null, moreButton(ctx, uri, items)),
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

function schemaFieldRow(ctx: Ctx, item: { id: string; name: string; type: number; username: string }, f: Spec, v: string): Child {
  if (item.type === 1 && f.key === "totp") return totpRow(ctx, item.id, v, item.name);
  const s = item.type === 1 && f.key === "password" ? strength(v, [item.name, item.username]) : undefined;
  return fieldRow(ctx, f.key, label(f.key), v, {
    icon: f.icon,
    secret: f.secret,
    mono: f.mono,
    display: item.type === 3 && f.key === "number" ? groupCardNumber(v) : undefined,
    // The reason says how the password is built: shown only with the password, not under its dots.
    extra: s ? h("span", { class: `badge s${s.level}` }, st.reveal.has(f.key) ? strengthText(s) : s.label) : null,
  });
}

const passkeyOf = (type: number, data: Json) =>
  type === 1 && Array.isArray(data.fido2Credentials) ? obj(data.fido2Credentials[0]) : undefined;

function schemaRows(ctx: Ctx, id: string, item: Json, type: number, data: Json): Child[] {
  const rows: Child[] = [];
  const expiry = type === 3 ? expiryRow(ctx, str(data.expMonth), str(data.expYear)) : undefined;
  // Like the official clients: the passkey sits after the password as "Created <date>"; creationDate is not encrypted.
  const passkey = passkeyOf(type, data);
  const meta = { id, name: str(item.name), type, username: str(data.username) };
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
      const on = str(f.value) === "true";
      const name = str(f.name) || t("untitled");
      if (!editable) return h("div", { class: "row" }, icon("note"), h("div", { class: "body" }, h("span", { class: "label" }, name), h("span", { class: "value" }, t(on ? "yes" : "no"))));
      const save = (checked: boolean) => void vaultAction(ctx, { type: "saveItem", item: { ...item, fields: fields.map((x, j) => (j === i ? { ...x, value: String(checked) } : x)) } }, "saved", false);
      return h(
        "label",
        { class: "row" },
        icon("note"),
        h("div", { class: "body" }, h("span", { class: "title" }, name)),
        switchOf(h("input", { type: "checkbox", checked: on, disabled: st.busy, "aria-label": name, onchange: (e: Event) => save(checkedOf(e)) })),
      );
    }
    return fieldRow(ctx, `field.${i}`, str(f.name) || t("untitled"), str(f.value), { icon: "note", secret: kind === 1 });
  };
}

function notesSection(ctx: Ctx, item: Json, editable: boolean, inTrash: boolean): Child[] {
  const notes = str(item.notes);
  if (!notes) return [];
  // A ticked box is saved at once, like a favorite star: no edit screen for a to-do list.
  // Off while a save is on its way: a second tick would be built on the notes before it, and refused as stale.
  const onToggle = editable && !inTrash && !st.busy ? (line: number) => void vaultAction(ctx, { type: "saveItem", item: { ...item, notes: toggleTask(notes, line) } }, "saved", false) : undefined;
  const formatted = notesFormatted();
  return [
    h(
      "div",
      { class: "section-head" },
      sectionTitle(...copiedLabel("notes", t("notes"))),
      h(
        "span",
        { class: "field-actions" },
        hasMarkup(notes) ? h("button", { type: "button", class: "chip small", "aria-pressed": String(formatted), onclick: () => (localStorage.setItem(NOTES_KEY, formatted ? "0" : "1"), ctx.rerender()) }, t("formatNotes")) : null,
        // Formatted notes hold links and boxes of their own to click, so they keep a button; plain ones copy on a click.
        formatted ? copyButton(ctx, "notes", notes, t("copyField", t("notes"))) : null,
      ),
    ),
    formatted ? renderMarkdown(notes, onToggle) : h("div", { ...copyOnClick(ctx, "notes", () => notes, t("notes")), class: `notes copyable${copiedClass("notes")}` }, notes),
  ];
}

function historySection(ctx: Ctx, history: Json[]): Child[] {
  if (!history.length) return [];
  if (!st.reveal.has("history")) {
    return section(
      t("passwordHistory"),
      h(
        "button",
        { type: "button", class: "row", disabled: st.busy, onclick: () => (st.reveal.add("history"), ctx.rerender()) },
        icon("history"),
        h("div", { class: "body" }, h("span", { class: "title" }, plural("showPasswordHistory", history.length))),
        icon("chevron"),
      ),
    );
  }
  return [
    h(
      "div",
      { class: "section-head" },
      sectionTitle(t("passwordHistory")),
      h("button", { type: "button", class: "btn text small", onclick: () => (st.reveal.delete("history"), ctx.rerender()) }, t("hidePasswordHistory")),
    ),
    h("div", { class: "group" }, ...history.map((p, i) => fieldRow(ctx, `history.${i}`, fmtDate(p.lastUsedDate), str(p.password), { icon: "key", secret: true, mono: true }))),
  ];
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
      h(
        "span",
        { class: "field-actions" },
        iconButton("download", t("downloadNamed", str(a.fileName) || t("untitled")), () => void download(ctx, id, aid), { disabled: st.busy }),
        canEdit
          ? iconButton("trash", armed ? t("tapAgainToDelete") : t("deleteNamed", str(a.fileName) || t("untitled")), () => twoTap(ctx, () => void vaultAction(ctx, { type: "deleteAttachment", cipherId: id, attachmentId: aid }, "deleted", false), aid), { class: armed ? "icon-btn danger" : "icon-btn delete", disabled: st.busy })
          : null,
      ),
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
    org ? h("div", { class: "row" }, icon("building"), h("div", { class: "body" }, h("span", { class: "label" }, t("organization")), h("span", { class: "value" }, org.name))) : null,
    collections.length ? h("div", { class: "row" }, icon("folder"), h("div", { class: "body" }, h("span", { class: "label" }, t("collections")), h("span", { class: "value" }, collections.join(", ")))) : null,
    // Keep the chosen vault when following a folder shared by personal and organization items.
    folder
      ? h("button", { type: "button", class: "row", "aria-label": t("showFolderItems", folder.name), onclick: () => (narrowTo({ folder: [folder.id] }), open(ctx, { kind: "list" })) }, icon("folder"), h("div", { class: "body" }, h("span", { class: "label" }, t("folder")), h("span", { class: "value" }, folder.name)), icon("chevron"))
      : null,
    item.revisionDate ? h("div", { class: "row" }, icon("edit"), h("div", { class: "body" }, h("span", { class: "label" }, t("lastEdited")), h("span", { class: "value" }, fmtDate(item.revisionDate)))) : null,
  );
}

function orgActionRow(ctx: Ctx, id: string, item: Json, editable: boolean): Child {
  if (!editable) return null;
  if (!item.organizationId && writableOrgs().length) return actionRow("building", t("moveToOrg"), () => open(ctx, { kind: "org", id }));
  if (item.organizationId && writableCollections(str(item.organizationId)).length) return actionRow("folder", t("editCollections"), () => open(ctx, { kind: "org", id }));
  return null;
}

function itemFooterActions(ctx: Ctx, id: string, item: Json, flags: ReturnType<typeof itemMeta>): Child {
  const { inTrash, inArchive, editable, canArchive, summary } = flags;
  const rows: Child[] = [orgActionRow(ctx, id, item, editable)];
  if (canArchive) {
    rows.push(
      inArchive
        ? actionRow("archive", t("unarchive"), () => void vaultAction(ctx, { type: "unarchiveItem", id }, "unarchived"))
        : actionRow("archive", t("archive"), () => void vaultAction(ctx, { type: "archiveItem", id }, "archived", true, () => void vaultAction(ctx, { type: "unarchiveItem", id }, "unarchived", false))),
    );
  }
  if (editable) {
    rows.push(
      actionRow("clone", t("clone"), () => startEdit(ctx, { ...structuredClone(item), id: undefined, attachments: null, name: `${str(item.name)} ${t("copySuffix")}`, passwordHistory: null }, {}, true)),
    );
  }
  rows.push(...trashActions(ctx, id, inTrash, summary));
  const present = rows.filter(Boolean);
  return present.length ? h("div", { class: "group" }, ...present) : null;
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
  return h("div", { class: "page" }, topBar(iconButton("back", t("back"), () => goBack(ctx))), errorBox(), st.error ? null : progress());
}

/** Green only for a clean answer: a check that failed or still runs has said nothing about the password. */
const PWNED_LOOK = { bad: ["warn", "error"], clean: ["info", "check"], unknown: ["", "info"] } as const;

function passwordTools(ctx: Ctx, id: string, password: string): Child[] {
  if (!password) return [];
  const mem = st.overlay?.kind === "memory" ? st.overlay : undefined;
  return [
    // Password tools come after what the user opened the item for: the credentials and where they go.
    h("div", { class: "group" }, actionRow("shield", t("checkBreaches"), () => void checkBreach(ctx, id, password)), actionRow("memory", t("memoryTest"), () => ((st.overlay = mem ? undefined : { kind: "memory" }), ctx.rerender()))),
    st.pwned ? h("div", { class: `notice ${PWNED_LOOK[st.pwned.state][0]}`, role: "status" }, icon(PWNED_LOOK[st.pwned.state][1]), h("div", {}, st.pwned.text)) : null,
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
  return topBar(iconButton("back", t("back"), () => goBack(ctx)), h("span", { class: "grow ellipsis bar-title", "aria-hidden": "true" }, str(item.name)), favBtn, editable ? iconButton("edit", t("edit"), () => startEdit(ctx, item)) : null);
}

function loginMetaNodes(ctx: Ctx, item: Json, login: Json | undefined, summary: VaultItem | undefined, editable: boolean): Child[] {
  const rawUris = jsonList(login?.uris);
  const uriEntries = rawUris.map((u) => ({ uri: str(u.uri), match: typeof u.match === "number" ? u.match : null })).filter((u) => u.uri);
  const reused = summary?.reused ?? 0;
  const fixUri = (from: string, to: string) =>
    void vaultAction(ctx, { type: "saveItem", item: { ...item, login: { ...login, uris: rawUris.map((x) => (str(x.uri) === from ? { ...x, uri: to } : x)) } } }, "saved", false);
  const creds = jsonList(login?.fido2Credentials);
  const rpIds = creds.map((c) => str(c.rpId).toLowerCase()).filter(Boolean);
  const removePasskey = editable && login
    ? (rpId: string) =>
        twoTap(ctx, () => {
          const rest = creds.filter((c) => str(c.rpId).toLowerCase() !== rpId.toLowerCase());
          void vaultAction(ctx, { type: "saveItem", item: { ...item, login: { ...login, fido2Credentials: rest } } }, "saved", false);
        }, "stale-passkey")
    : undefined;
  return [
    stalePasskeyBanner(ctx, str(item.id), rpIds, removePasskey),
    reused
      ? h("div", { class: "notice warn" }, icon("error"), h("div", { class: "grow" }, plural("reusedNotice", reused)), h("button", { type: "button", class: "btn text small", onclick: () => (narrowTo({ kind: "reused" }), open(ctx, { kind: "list" })) }, t("showReused")))
      : null,
    login?.passwordRevisionDate ? h("p", { class: "caption" }, t("passwordChanged", fmtDate(login.passwordRevisionDate))) : null,
    ...siteActions(ctx, summary, uriEntries.map((u) => u.uri)),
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
  watchReprompt(id, item, () => { if (st.route.kind === "item" && st.route.id === id) hideForReprompt(ctx, id); });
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
    quickActions(ctx, id, m.uris, m.type !== 2 && !m.inTrash),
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

// Vault list item search, sort, rows, quick actions, and page fill / save helpers.
import type { FillResult, PageLogin } from "../autofill/types.ts";
import { type Clause, duplicateIds, folded, itemFlags, matchesQuery, type Searchable } from "../shared/search.ts";
import type { VaultItem } from "../shared/messages.ts";
import { isDirect } from "../shared/types.ts";
import { type Child, h, type Props, send, t, targetEl, UI_LOCALE } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { sitePrefill, startEdit } from "./vault-edit.ts";
import { vaultAction } from "./vault-item-parts.ts";
import { label, TYPE_ENGLISH, TYPE_LABEL } from "./vault-schema.ts";
import {
  copy,
  type Ctx,
  type Json,
  jsonList,
  loadOpened,
  menu,
  type MenuItem,
  obj,
  open,
  refreshPageMatches,
  settingsOf,
  st,
  str,
  tile,
  toast,
  webUrl,
} from "./vault-shared.ts";

// A new list (sync, save, rename) brings new item objects, so an entry never outlives its item's text.
export const searchCache = new WeakMap<VaultItem, Searchable>();
const folderNameCache = new WeakMap<readonly { id: string; name: string }[], Map<string, string>>();

function folderName(id: string | undefined): string {
  if (!id || !st.list) return "";
  let map = folderNameCache.get(st.list.folders);
  if (!map) {
    map = new Map(st.list.folders.map((f) => [f.id, f.name]));
    folderNameCache.set(st.list.folders, map);
  }
  return map.get(id) ?? "";
}

export function searchable(i: VaultItem): Searchable {
  let s = searchCache.get(i);
  if (!s) {
    s = folded(searchFields(i));
    searchCache.set(i, s);
  }
  return s;
}

const dupeCache = new WeakMap<readonly VaultItem[], Set<string>>();

function isDuplicate(i: VaultItem): boolean {
  const items = st.list?.items;
  if (!items) return false;
  let ids = dupeCache.get(items);
  if (!ids) dupeCache.set(items, (ids = duplicateIds(items)));
  return ids.has(i.id);
}

export function searchFields(i: VaultItem): Searchable {
  const typeKey = TYPE_LABEL[i.type];
  const flags = [...itemFlags(i), ...(isDuplicate(i) ? ["duplicate"] : [])];
  return {
    name: i.name,
    sub: i.sub,
    uris: i.uris,
    folder: folderName(i.folderId),
    type: [typeKey ? t(typeKey) : "", TYPE_ENGLISH[i.type] ?? ""].filter(Boolean),
    flags,
  };
}

function matchesKind(i: VaultItem, kind: string): boolean {
  if (kind.startsWith("t:")) return i.type === Number(kind.slice(2));
  if (kind === "reused") return !!i.reused;
  if (kind === "weak") return !!i.weak;
  return true;
}

export function matches(i: VaultItem, clauses: Clause[], { kind, favorites } = st.filters): boolean {
  if (favorites && !i.favorite) return false;
  return matchesKind(i, kind) && (!clauses.length || matchesQuery(clauses, searchable(i)));
}

/** One collator for every comparison: localeCompare with options builds one per call, slow over thousands of items. */
const collator = new Intl.Collator(UI_LOCALE, { sensitivity: "base" });
const cmpId = (a: string, b: string) => (a < b ? -1 : Number(a > b));
const byName = (a: VaultItem, b: VaultItem) => collator.compare(a.name, b.name) || cmpId(a.id, b.id);

export function sortItems(items: VaultItem[]): VaultItem[] {
  if (st.sort === "nameDesc") return items.toSorted((a, b) => byName(b, a));
  if (st.sort === "updated") return items.toSorted((a, b) => (b.revisionDate ?? 0) - (a.revisionDate ?? 0) || byName(a, b));
  if (st.sort === "created") return items.toSorted((a, b) => (b.creationDate ?? 0) - (a.creationDate ?? 0) || byName(a, b));
  if (st.sort === "opened") {
    const opened = loadOpened();
    return items.toSorted((a, b) => (opened[b.id]?.n ?? 0) - (opened[a.id]?.n ?? 0) || byName(a, b));
  }
  return items.toSorted(byName);
}

// ---------- quick actions ----------

/** The full item for a quick action. A flagged one opens its view instead, where the master password is asked. */
export async function fullItem(ctx: Ctx, id: string): Promise<Json | undefined> {
  const r = await send<Json>({ type: "getItem", id });
  if (r.ok) return r.data;
  if (r.code === "reprompt") open(ctx, { kind: "item", id });
  else toast(ctx, r.error, { error: true });
  return undefined;
}

/** Copies a value of a listed item and flashes its row, so it shows which one it came from. */
async function copyFrom(ctx: Ctx, id: string, value: string) {
  await copy(ctx, value);
  for (const el of document.querySelectorAll(`[data-item="${CSS.escape(id)}"]`)) el.classList.add("copied");
}

export async function copyOf(ctx: Ctx, id: string, pick: (item: Json) => string) {
  const item = await fullItem(ctx, id);
  if (!item) return;
  const value = pick(item);
  if (value) await copyFrom(ctx, id, value);
  else toast(ctx, t("nothingToCopy"), { info: true });
}

export async function copyTotp(ctx: Ctx, id: string) {
  const r = await send<{ code: string }>({ type: "totp", id });
  if (r.ok) await copyFrom(ctx, id, r.data.code);
  else if (r.code === "reprompt") open(ctx, { kind: "item", id });
  else toast(ctx, r.error, { error: true });
}

export const iconMode = () => !settingsOf()?.quickActionMenus;
const pickField = (o: string, k: string) => (item: Json) => str(obj(item[o])?.[k]);

const rowItems = new WeakMap<Element, VaultItem>();

function actionButton(ic: IconName, text: string, act: string, extra: Props = {}): HTMLElement {
  return h("button", { type: "button", class: "icon-btn sm", "aria-label": text, title: text, "data-act": act, ...extra }, icon(ic));
}

function iconQuickActions(i: VaultItem, name: string, onSite = false): Child[] {
  const button = (ic: IconName, text: string, act: string, enabled: boolean) =>
    actionButton(ic, `${text} (${name})`, act, { class: "icon-btn sm quick-action", disabled: !enabled });
  if (i.type === 3) {
    return [
      button("card", t("copyField", label("number")), "copy-card-num", true),
      button("key", t("copyField", label("code")), "copy-card-code", true),
    ];
  }
  if (i.type !== 1) return [];
  const hasUrl = !onSite && i.uris.some((u) => Boolean(webUrl(u)));
  return [
    // On "On this site" rows the browser is already on the page, and Fill already sits on the right.
    hasUrl ? button("external", t("openWebsite"), "open-url", true) : null,
    button("user", t("copyField", label("username")), "copy-user", Boolean(i.sub)),
    button("key", t("copyField", label("password")), "copy-pw", !i.noPassword && !i.hidesPassword),
    button("timer", t("copyField", t("oneTimeCode")), "copy-totp", i.hasTotp),
  ];
}

function copyMenuItems(ctx: Ctx, i: VaultItem): MenuItem[] {
  if (i.type === 1) {
    const out: MenuItem[] = [];
    if (i.sub) out.push({ label: t("copyField", label("username")), icon: "user", onClick: () => void copyFrom(ctx, i.id, i.sub) });
    if (!i.noPassword && !i.hidesPassword) out.push({ label: t("copyField", label("password")), icon: "key", onClick: () => void copyOf(ctx, i.id, pickField("login", "password")) });
    if (i.hasTotp) out.push({ label: t("copyField", t("oneTimeCode")), icon: "timer", onClick: () => void copyTotp(ctx, i.id) });
    return out;
  }
  if (i.type === 3) {
    return [
      { label: t("copyField", label("number")), icon: "card", onClick: () => void copyOf(ctx, i.id, pickField("card", "number")) },
      { label: t("copyField", label("code")), icon: "key", onClick: () => void copyOf(ctx, i.id, pickField("card", "code")) },
    ];
  }
  if (i.type === 2) return [{ label: t("copyField", t("notes")), icon: "note", onClick: () => void copyOf(ctx, i.id, (item) => str(item.notes)) }];
  return [];
}

function moreMenuItems(ctx: Ctx, i: VaultItem): MenuItem[] {
  const url = i.uris.map(webUrl).find(Boolean);
  const editable = !i.readOnly && st.filters.kind !== "trash";
  const out: MenuItem[] = [];
  if (editable) {
    out.push({
      label: t(i.favorite ? "unfavorite" : "favorite"),
      icon: i.favorite ? "starBorder" : "star",
      onClick: () => void fullItem(ctx, i.id).then((item) => item && vaultAction(ctx, { type: "saveItem", item: { ...item, favorite: !i.favorite } }, "saved", false)),
    });
  }
  if (url) out.push({ label: t("openWebsite"), icon: "external", onClick: () => void chrome.tabs.create({ url }) });
  if (editable) {
    out.push(
      { label: t("edit"), icon: "edit", onClick: () => void fullItem(ctx, i.id).then((item) => item && startEdit(ctx, item)) },
      {
        label: t("clone"),
        icon: "copy",
        onClick: () =>
          void fullItem(ctx, i.id).then(
            (item) => item && startEdit(ctx, { ...structuredClone(item), id: undefined, attachments: null, name: `${str(item.name)} ${t("copySuffix")}`, passwordHistory: null }, {}, true),
          ),
      },
    );
  }
  return out;
}

function menuCopyButton(i: VaultItem, name: string): HTMLElement | null {
  if (i.type === 2) return actionButton("copy", `${t("copyField", t("notes"))} (${name})`, "copy-menu");
  if (i.type === 3) return actionButton("copy", t("copyOptions", name), "copy-menu", { "aria-haspopup": "menu" });
  if (i.type !== 1) return null;
  const labels: string[] = [];
  if (i.sub) labels.push(t("copyField", label("username")));
  if (!i.noPassword && !i.hidesPassword) labels.push(t("copyField", label("password")));
  if (i.hasTotp) labels.push(t("copyField", t("oneTimeCode")));
  if (!labels.length) return null;
  if (labels.length === 1 && labels[0]) return actionButton("copy", `${labels[0]} (${name})`, "copy-menu");
  return actionButton("copy", t("copyOptions", name), "copy-menu", { "aria-haspopup": "menu" });
}

/**
 * Quick actions of a list row, like the official extension. By default one button each for a login:
 * open the website, copy the username, the password and the code (dimmed when the login has none); for a
 * card: copy the number and the security code. With
 * the "Compact row actions" setting: a copy button (a menu when there is a choice) and "⋮" with
 * favorite, website, edit and clone. Secrets are fetched on use, through the worker's re-prompt check.
 */
export function rowActions(i: VaultItem, onSite = false): Child[] {
  if (i.failed) return [];
  const name = i.name || t("untitled");
  if (iconMode()) return iconQuickActions(i, name, onSite);
  const editable = !i.readOnly && st.filters.kind !== "trash";
  const hasMore = editable || i.uris.some((u) => Boolean(webUrl(u)));
  return [
    menuCopyButton(i, name),
    hasMore ? actionButton("more", t("moreOptions", name), "more-menu", { "aria-haspopup": "menu" }) : null,
  ];
}

function copyKeyAllowed(i: VaultItem, e: KeyboardEvent): boolean {
  return !i.failed && i.type === 1 && (e.ctrlKey || e.metaKey) && e.code === "KeyC" && !(e.shiftKey && e.altKey);
}

function handleCopyKey(ctx: Ctx, i: VaultItem, e: KeyboardEvent): void {
  if (!copyKeyAllowed(i, e)) return;
  e.preventDefault();
  if (e.altKey) {
    if (i.hasTotp) void copyTotp(ctx, i.id);
    else toast(ctx, t("nothingToCopy"), { info: true });
    return;
  }
  if (e.shiftKey) {
    if (i.sub) void copyFrom(ctx, i.id, i.sub);
    else toast(ctx, t("nothingToCopy"), { info: true });
    return;
  }
  if (i.hidesPassword) return toast(ctx, t("passwordHiddenByOrg"), { info: true });
  void copyOf(ctx, i.id, (item) => str(obj(item.login)?.password));
}

function runMenuAction(ctx: Ctx, i: VaultItem, btn: HTMLElement, act: "copy-menu" | "more-menu"): void {
  const name = i.name || t("untitled");
  if (act === "copy-menu") {
    const copies = copyMenuItems(ctx, i);
    if (copies.length === 1 && copies[0]) copies[0].onClick();
    else if (copies.length) menu(btn, t("copyOptions", name), copies);
    return;
  }
  const more = moreMenuItems(ctx, i);
  if (more.length) menu(btn, t("moreOptions", name), more);
}

function runRowAction(ctx: Ctx, i: VaultItem, btn: HTMLElement, act: string): void {
  switch (act) {
    case "open": return open(ctx, { kind: "item", id: i.id });
    case "fill": return void fill(ctx, i.id);
    case "open-url": {
      const url = i.uris.map(webUrl).find(Boolean);
      if (url) void chrome.tabs.create({ url });
      return;
    }
    case "copy-user": return void copyFrom(ctx, i.id, i.sub);
    case "copy-pw": return void copyOf(ctx, i.id, pickField("login", "password"));
    case "copy-totp": return void copyTotp(ctx, i.id);
    case "copy-card-num": return void copyOf(ctx, i.id, pickField("card", "number"));
    case "copy-card-code": return void copyOf(ctx, i.id, pickField("card", "code"));
    case "copy-menu":
    case "more-menu": return runMenuAction(ctx, i, btn, act);
    default: return;
  }
}

/** One delegated click + keydown listener on a list container instead of 5-6 listeners on every row. */
export function bindRowEvents(container: HTMLElement, ctx: Ctx): void {
  container.addEventListener("click", (e) => {
    const btn = targetEl(e)?.closest<HTMLElement>("[data-act]");
    const row = btn?.closest(".row");
    const item = row ? rowItems.get(row) : undefined;
    if (btn && item) runRowAction(ctx, item, btn, btn.dataset.act ?? "");
  });
  container.addEventListener("keydown", (e) => {
    const main = targetEl(e)?.closest<HTMLElement>(".row-main");
    const row = main?.closest(".row");
    const item = row ? rowItems.get(row) : undefined;
    if (item) handleCopyKey(ctx, item, e);
  });
}

/** The status marks after a row's name (weak or reused, expired card, favorite), the same in every list section. */
export function rowMarks(i: VaultItem): Child[] {
  return [
    i.reused || i.weak ? h("span", { class: "meta warn" }, icon("error", t(i.reused ? "filterReused" : "filterWeak"))) : null,
    i.expired ? h("span", { class: "meta warn" }, icon("calendar", t("expired"))) : null,
    i.favorite ? h("span", { class: "meta fav" }, icon("star", t("favorite"))) : null,
  ];
}

/** What a screen reader says for a row: the action, then what the eye sees in it (username and the marks). */
export function rowLabel(i: VaultItem, name: string): string {
  let warn = "";
  if (i.reused) warn = t("filterReused");
  else if (i.weak) warn = t("filterWeak");
  const marks = [i.sub, warn, i.expired ? t("expired") : "", i.favorite ? t("favorite") : ""];
  return [t("showItem", name), ...marks.filter(Boolean)].join(", ");
}

const copyShortcutAttr = (i: VaultItem): Props =>
  !i.failed && i.type === 1 ? { "aria-keyshortcuts": "Control+C Meta+C Control+Shift+C Meta+Shift+C Control+Alt+C Meta+Alt+C" } : {};

export function itemRow(i: VaultItem): HTMLElement {
  const name = i.failed ? t("decryptFailed") : i.name || t("untitled");
  const row = h(
    "div",
    // The row is the list item; the button inside keeps its button role (a role on it would replace that).
    { class: "row", role: "listitem" },
    h(
      "button",
      { type: "button", class: "row-main", "data-item": i.id, "data-act": "open", "aria-label": rowLabel(i, name), ...copyShortcutAttr(i) },
      tile(i.name, i.type, i.uris, i.brand),
      h("div", { class: "body" }, h("span", { class: "title", title: name }, name), h("span", { class: "sub" }, i.sub || t(TYPE_LABEL[i.type] ?? "untitled"))),
      ...rowMarks(i),
    ),
    ...rowActions(i),
    // Fill sits only on the rows listed for this page (suggestionRow): repeated down the whole vault it hid which
    // rows match. Any other item still fills from its own view ("Fill this site", with the mismatch check).
  );
  rowItems.set(row, i);
  return row;
}

// ---------- this site ----------

async function handleFillMiss(ctx: Ctx, id: string, err: string | undefined, noMatchHost: string | undefined, page: typeof st.page): Promise<void> {
  if (noMatchHost) {
    const editable = st.list?.items.some((i) => i.id === id && !i.readOnly) ?? false;
    const choice = await confirmFill(noMatchHost, editable);
    if (choice === "add") return fillAndAddSite(ctx, id, page);
    if (choice === "fill") return fill(ctx, id, true, page);
  }
  toast(ctx, err ?? t("fillFailed"), { error: true });
  // Show the site the browser is on now, so the next click is for the page the user sees.
  if (err) await refreshPageMatches(true).then(() => ctx.rerender());
}

/** The site is saved only once the page took the login, and the popup closes only once it is saved. */
async function fillAndAddSite(ctx: Ctx, id: string, page: typeof st.page): Promise<void> {
  const item = await fullItem(ctx, id);
  if (!item || !page?.origin) return;
  const login = obj(item.login);
  const uris = [...jsonList(login?.uris), { uri: page.origin, match: null }];
  await fill(ctx, id, true, page, () => vaultAction(ctx, { type: "saveItem", item: { ...item, login: { ...login, uris } } }, "saved", false));
}

async function closeAfter(run: (() => Promise<boolean>) | undefined): Promise<void> {
  if (!run || (await run())) window.close();
}

export async function fill(ctx: Ctx, id: string, anyway = false, page = st.page, afterFill?: () => Promise<boolean>): Promise<void> {
  // Bound to the page shown here: the worker refuses once the tab or its site changed, also after the dialog.
  const { tabId, origin, host } = page ?? {};
  if (tabId === undefined || !origin) return toast(ctx, t("fillFailed"), { error: true });
  const r = await send<FillResult>({ type: "fill", id, tabId, origin, anyway });
  if (!r.ok) {
    if (r.code === "reprompt") return open(ctx, { kind: "item", id });
    return handleFillMiss(ctx, id, r.error, undefined, page);
  }
  if (r.data.filled) return closeAfter(afterFill);
  // A login saved for another site: fill only after the user says so, like the official client.
  await handleFillMiss(ctx, id, undefined, r.data.reason === "noMatch" && !anyway ? host : undefined, page);
}

/** Cancel is the filled button: the others can hand a password to the wrong site. `canAdd`: offer to save the site too. */
export function confirmFill(host: string, canAdd: boolean): Promise<string> {
  const button = (key: string, value: string, cls: string) => h("button", { type: "button", class: `btn ${cls}`, onclick: () => d.close(value) }, t(key));
  const d: HTMLDialogElement = h(
    "dialog",
    { class: "confirm", "aria-labelledby": "confirm-fill-text" },
    icon("error"),
    h("p", { id: "confirm-fill-text" }, t("fillNoMatch", host)),
    h("div", { class: "actions" }, button("cancel", "", "filled"), button("fillAnyway", "fill", "neutral danger"), canAdd ? button("fillAddSite", "add", "neutral danger") : null),
  );
  document.body.append(d);
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => (d.remove(), resolve(d.returnValue))));
}

export const fillButton = (i: VaultItem) =>
  h("button", { type: "button", class: "btn small tonal", "aria-label": t("fillNamed", i.name), "data-act": "fill" }, t("fill"));

/** Save what the user typed on the page: update the login with the same username, or create one. */
export async function saveFromPage(ctx: Ctx) {
  const page = st.page;
  if (page?.tabId === undefined || !page.origin) return toast(ctx, t("noLoginOnPage"), { error: true });
  // The page the site section shows, so the logins compared below are that site's.
  const r = await send<PageLogin | null>({ type: "readPageLogin", tabId: page.tabId, origin: page.origin });
  if (!r.ok || !r.data) return toast(ctx, r.ok ? t("noLoginOnPage") : r.error, { error: true });
  const login = r.data;
  const same = page.items.find((i) => i.type === 1 && !i.readOnly && isDirect(i) && i.sub.toLowerCase() === login.username.toLowerCase());
  if (same) {
    const item = await send<Json>({ type: "getItem", id: same.id });
    if (item.ok) return startEdit(ctx, item.data, { data: { password: login.password } });
    if (item.code === "reprompt") return open(ctx, { kind: "item", id: same.id }); // never fall through to a duplicate
  }
  startEdit(ctx, undefined, { ...sitePrefill(new URL(login.url).origin), data: { username: login.username, password: login.password } });
}

/** A row of the site section: the body opens the item, the button fills it (cards and identities too). */
export function suggestionRow(i: VaultItem): HTMLElement {
  const name = i.name || t("untitled");
  const row = h(
    "div",
    // A list item like the vault rows, so the arrow keys and Enter from the search reach the site's matches first.
    { class: "row", role: "listitem" },
    h(
      "button",
      { type: "button", class: "row-main", "data-item": i.id, "data-act": "open", "aria-label": rowLabel(i, name), ...copyShortcutAttr(i) },
      tile(i.name, i.type, i.uris, i.brand),
      h("div", { class: "body" }, h("span", { class: "title", title: name }, name), i.sub ? h("span", { class: "sub" }, i.sub) : null),
      ...rowMarks(i),
    ),
    ...rowActions(i, true),
    fillButton(i),
  );
  rowItems.set(row, i);
  return row;
}

// Vault list item search, sort, rows, quick actions, and page fill / save helpers.
import type { FillResult, PageLogin } from "../autofill/types.ts";
import { type Clause, duplicateIds, folded, matchesQuery, type Searchable } from "../shared/search.ts";
import type { VaultItem } from "../shared/messages.ts";
import { isInsecureUri } from "../shared/uri-tools.ts";
import { type Child, h, type Props, send, t } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { sitePrefill, startEdit } from "./vault-edit.ts";
import { vaultAction } from "./vault-item-parts.ts";
import { label, TYPE_ENGLISH, TYPE_LABEL } from "./vault-schema.ts";
import {
  copy,
  type Ctx,
  iconButton,
  type Json,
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

const YEAR_MS = 365 * 24 * 3600 * 1000;

/** A login password not changed for over a year (never changed: counted from the item's creation). */
export const passwordIsOld = (i: VaultItem): boolean => i.type === 1 && !i.noPassword && Date.now() - (i.passwordDate ?? i.creationDate ?? Date.now()) > YEAR_MS;

/** What `is:` answers to. */
const FLAGS: Record<string, (i: VaultItem) => boolean> = {
  favorite: (i) => i.favorite, reused: (i) => !!i.reused, weak: (i) => !!i.weak, totp: (i) => i.hasTotp, reprompt: (i) => !!i.reprompt,
  passkey: (i) => !!i.hasPasskey, nopassword: (i) => !!i.noPassword, readonly: (i) => i.readOnly, insecure: (i) => i.uris.some(isInsecureUri),
  duplicate: isDuplicate, expired: (i) => !!i.expired,
  old: (i) => passwordIsOld(i),
};

export function searchFields(i: VaultItem): Searchable {
  const typeKey = TYPE_LABEL[i.type];
  const flags = Object.keys(FLAGS).filter((f) => FLAGS[f]?.(i));
  return {
    name: i.name,
    sub: i.sub,
    uris: i.uris,
    folder: folderName(i.folderId),
    type: [typeKey ? t(typeKey) : "", TYPE_ENGLISH[i.type] ?? ""].filter(Boolean),
    flags,
  };
}

function matchesFolder(i: VaultItem, f: string): boolean {
  if (!f || f === "trash" || f === "archive") return true;
  if (f === "fav") return i.favorite;
  if (f.startsWith("t:")) return i.type === Number(f.slice(2));
  if (f === "reused") return !!i.reused;
  if (f === "weak") return !!i.weak;
  if (f === "none") return !i.folderId;
  return i.folderId === f;
}

export const matches = (i: VaultItem, clauses: Clause[]): boolean =>
  matchesFolder(i, st.folder) && (!clauses.length || matchesQuery(clauses, searchable(i)));

/** One collator for every comparison: localeCompare with options builds one per call, slow over thousands of items. */
const collator = new Intl.Collator(undefined, { sensitivity: "base" });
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

export async function copyOf(ctx: Ctx, id: string, pick: (item: Json) => string) {
  const item = await fullItem(ctx, id);
  if (!item) return;
  const value = pick(item);
  if (value) await copy(ctx, value);
  else toast(ctx, t("nothingToCopy"));
}

export async function copyTotp(ctx: Ctx, id: string) {
  const r = await send<{ code: string }>({ type: "totp", id });
  if (r.ok) await copy(ctx, r.data.code);
  else if (r.code === "reprompt") open(ctx, { kind: "item", id });
  else toast(ctx, r.error, { error: true });
}

export const iconMode = () => !settingsOf()?.quickActionMenus;
const pickField = (o: string, k: string) => (item: Json) => str(obj(item[o])?.[k]);

function iconQuickActions(ctx: Ctx, i: VaultItem, name: string): Child[] {
  const button = (ic: IconName, text: string, run: () => void, enabled: boolean) =>
    iconButton(ic, `${text} (${name})`, run, { class: "icon-btn sm quick-action", disabled: !enabled });
  if (i.type === 3) {
    return [
      button("card", t("copyField", label("number")), () => void copyOf(ctx, i.id, pickField("card", "number")), true),
      button("key", t("copyField", label("code")), () => void copyOf(ctx, i.id, pickField("card", "code")), true),
    ];
  }
  if (i.type !== 1) return [];
  const url = i.uris.map(webUrl).find(Boolean);
  return [
    button("external", t("openWebsite"), () => { if (url) void chrome.tabs.create({ url }); }, !!url),
    button("user", t("copyField", label("username")), () => void copy(ctx, i.sub), !!i.sub),
    button("key", t("copyField", label("password")), () => void copyOf(ctx, i.id, pickField("login", "password")), !i.noPassword && !i.hidesPassword),
    button("timer", t("copyField", t("oneTimeCode")), () => void copyTotp(ctx, i.id), i.hasTotp),
  ];
}

function copyMenuItems(ctx: Ctx, i: VaultItem): MenuItem[] {
  if (i.type === 1) {
    const out: MenuItem[] = [];
    if (i.sub) out.push({ label: t("copyField", label("username")), icon: "user", onClick: () => void copy(ctx, i.sub) });
    if (!i.hidesPassword) out.push({ label: t("copyField", label("password")), icon: "key", onClick: () => void copyOf(ctx, i.id, pickField("login", "password")) });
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
  const editable = !i.readOnly && st.folder !== "trash";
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

/**
 * Quick actions of a list row, like the official extension. By default one button each for a login:
 * open the website, copy the username, the password and the code (dimmed when the login has none); for a
 * card: copy the number and the security code. With
 * the "Compact row actions" setting: a copy button (a menu when there is a choice) and "⋮" with
 * favorite, website, edit and clone. Secrets are fetched on use, through the worker's re-prompt check.
 */
export function rowActions(ctx: Ctx, i: VaultItem): Child[] {
  if (i.failed) return [];
  const name = i.name || t("untitled");
  if (iconMode()) return iconQuickActions(ctx, i, name);
  const copies = copyMenuItems(ctx, i);
  const more = moreMenuItems(ctx, i);
  const firstCopy = copies[0];
  let copyBtn: HTMLElement | null = null;
  if (copies.length === 1 && firstCopy) {
    copyBtn = iconButton("copy", `${firstCopy.label} (${name})`, firstCopy.onClick, { class: "icon-btn sm" });
  } else if (copies.length) {
    const btn = iconButton("copy", t("copyOptions", name), () => menu(btn, t("copyOptions", name), copies), { class: "icon-btn sm", "aria-haspopup": "menu" });
    copyBtn = btn;
  }
  const moreBtn = more.length
    ? (() => {
        const btn = iconButton("more", t("moreOptions", name), () => menu(btn, t("moreOptions", name), more), { class: "icon-btn sm", "aria-haspopup": "menu" });
        return btn;
      })()
    : null;
  return [copyBtn, moreBtn];
}

/**
 * Copy from a focused login row without opening it: Ctrl/Cmd+C the password, +Shift the username, +Alt the code.
 * e.code, as Alt changes e.key on a Mac. Secrets still go through the worker's re-prompt check (copyOf, copyTotp).
 */
function copyKeys(ctx: Ctx, i: VaultItem): Props {
  if (i.failed || i.type !== 1) return {};
  return {
    "aria-keyshortcuts": "Control+C Meta+C Control+Shift+C Meta+Shift+C Control+Alt+C Meta+Alt+C",
    onkeydown: (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.code !== "KeyC" || (e.shiftKey && e.altKey)) return;
      e.preventDefault();
      if (e.altKey) {
        if (i.hasTotp) void copyTotp(ctx, i.id);
        else toast(ctx, t("nothingToCopy"));
        return;
      }
      if (e.shiftKey) {
        if (i.sub) void copy(ctx, i.sub);
        else toast(ctx, t("nothingToCopy"));
        return;
      }
      if (i.hidesPassword) return toast(ctx, t("passwordHiddenByOrg"));
      void copyOf(ctx, i.id, (item) => str(obj(item.login)?.password));
    },
  };
}

/** The status marks after a row's name (code, weak or reused, expired card, favorite), the same in every list section. */
export function rowMarks(i: VaultItem): Child[] {
  return [
    i.hasTotp && !(iconMode() && i.type === 1) ? h("span", { class: "meta" }, icon("timer", t("oneTimeCode"))) : null,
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
  const marks = [i.sub, i.hasTotp ? t("oneTimeCode") : "", warn, i.expired ? t("expired") : "", i.favorite ? t("favorite") : ""];
  return [t("showItem", name), ...marks.filter(Boolean)].join(", ");
}

export function itemRow(ctx: Ctx, i: VaultItem): HTMLElement {
  const name = i.failed ? t("decryptFailed") : i.name || t("untitled");
  return h(
    "div",
    // The row is the list item; the button inside keeps its button role (a role on it would replace that).
    { class: "row", role: "listitem" },
    h(
      "button",
      { type: "button", class: "row-main", "data-item": i.id, "aria-label": rowLabel(i, name), onclick: () => open(ctx, { kind: "item", id: i.id }), ...copyKeys(ctx, i) },
      tile(i.name, i.type, i.uris, i.brand),
      h("div", { class: "body" }, h("span", { class: "title" }, name), h("span", { class: "sub" }, i.sub || t(TYPE_LABEL[i.type] ?? "untitled"))),
      ...rowMarks(i),
    ),
    ...rowActions(ctx, i),
    // Fill sits only on the rows listed for this page (suggestionRow): repeated down the whole vault it hid which
    // rows match. Any other item still fills from its own view ("Fill this site", with the mismatch check).
  );
}

// ---------- this site ----------

async function handleFillMiss(ctx: Ctx, id: string, err: string | undefined, noMatchHost: string | undefined, page: typeof st.page): Promise<void> {
  if (noMatchHost && (await confirmFill(noMatchHost))) return fill(ctx, id, true, page);
  toast(ctx, err ?? t("fillFailed"), { error: true });
  // Show the site the browser is on now, so the next click is for the page the user sees.
  if (err) await refreshPageMatches(true).then(() => ctx.rerender());
}

export async function fill(ctx: Ctx, id: string, anyway = false, page = st.page): Promise<void> {
  // Bound to the page shown here: the worker refuses once the tab or its site changed, also after the dialog.
  const { tabId, origin, host } = page ?? {};
  if (tabId === undefined || !origin) return toast(ctx, t("fillFailed"), { error: true });
  const r = await send<FillResult>({ type: "fill", id, tabId, origin, anyway });
  if (!r.ok) {
    if (r.code === "reprompt") return open(ctx, { kind: "item", id });
    return handleFillMiss(ctx, id, r.error, undefined, page);
  }
  if (r.data.filled) return window.close();
  // A login saved for another site: fill only after the user says so, like the official client.
  await handleFillMiss(ctx, id, undefined, r.data.reason === "noMatch" && !anyway ? host : undefined, page);
}

export function confirmFill(host: string): Promise<boolean> {
  const choose = (v: string) => () => d.close(v);
  const d: HTMLDialogElement = h(
    "dialog",
    { class: "confirm", "aria-labelledby": "confirm-fill-text" },
    h("p", { id: "confirm-fill-text" }, t("fillNoMatch", host)),
    h("div", { class: "actions" }, h("button", { type: "button", class: "btn text", onclick: choose("") }, t("cancel")), h("button", { type: "button", class: "btn filled", onclick: choose("fill") }, t("fillAnyway"))),
  );
  document.body.append(d);
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => (d.remove(), resolve(d.returnValue === "fill"))));
}

export const fillButton = (ctx: Ctx, i: VaultItem) =>
  h("button", { type: "button", class: "btn small tonal", "aria-label": t("fillNamed", i.name), onclick: () => void fill(ctx, i.id) }, t("fill"));

/** Save what the user typed on the page: update the login with the same username, or create one. */
export async function saveFromPage(ctx: Ctx) {
  const page = st.page;
  if (page?.tabId === undefined || !page.origin) return toast(ctx, t("noLoginOnPage"), { error: true });
  // The page the site section shows, so the logins compared below are that site's.
  const r = await send<PageLogin | null>({ type: "readPageLogin", tabId: page.tabId, origin: page.origin });
  if (!r.ok || !r.data) return toast(ctx, r.ok ? t("noLoginOnPage") : r.error, { error: true });
  const login = r.data;
  const same = page.items.find((i) => i.type === 1 && !i.readOnly && i.sub === login.username);
  if (same) {
    const item = await send<Json>({ type: "getItem", id: same.id });
    if (item.ok) return startEdit(ctx, item.data, { data: { password: login.password } });
    if (item.code === "reprompt") return open(ctx, { kind: "item", id: same.id }); // never fall through to a duplicate
  }
  startEdit(ctx, undefined, { ...sitePrefill(new URL(login.url).origin), data: { username: login.username, password: login.password } });
}

/** A row of the site section: the body opens the item, the button fills it (cards and identities too). */
export function suggestionRow(ctx: Ctx, i: VaultItem): HTMLElement {
  const name = i.name || t("untitled");
  return h(
    "div",
    // A list item like the vault rows, so the arrow keys and Enter from the search reach the site's matches first.
    { class: "row", role: "listitem" },
    h(
      "button",
      { type: "button", class: "row-main", "data-item": i.id, "aria-label": rowLabel(i, name), onclick: () => open(ctx, { kind: "item", id: i.id }), ...copyKeys(ctx, i) },
      tile(i.name, i.type, i.uris, i.brand),
      h("div", { class: "body" }, h("span", { class: "title" }, name), i.sub ? h("span", { class: "sub" }, i.sub) : null),
      ...rowMarks(i),
    ),
    ...rowActions(ctx, i),
    fillButton(ctx, i),
  );
}

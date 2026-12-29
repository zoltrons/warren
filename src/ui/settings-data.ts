// Settings support: rows/sections, search filter, sync, export/import, and login passkeys.
import { EXPORT_FORMATS } from "../shared/constants.ts";
import { onePuxToExport } from "../shared/import-1password.ts";
import type { Imported } from "../shared/import-csv.ts";
import { foreignJsonToExport } from "../shared/import-json.ts";
import { keepassXmlToExport } from "../shared/import-keepass.ts";
import type { ExportFormat, Request, Settings } from "../shared/messages.ts";
import { type Child, errMsg, firstFile, h, inputVal, isRecord, type Props, searchBox, send, sessionNow, switchOf, t, withChevron, withReveal, wordsStartWith } from "./dom.ts";
import { icon } from "./icons.ts";
import { passkeyRegistration, signalUnknownLoginPasskey } from "./login-passkey.ts";
import { act, draft, render, stateRequest, ui } from "./popup-state.ts";
import { iconButton, resetVault } from "./vault-shared.ts";

export function row(title: string, sub?: string, trailing?: Child, extra: Props = {}, tag: "div" | "button" | "label" = "div") {
  // A row with a switch is its label: a click anywhere on it flips the switch, as in the generator.
  if (tag === "div" && trailing instanceof HTMLElement && trailing.classList.contains("switch")) tag = "label";
  return h(tag, { class: "row", ...extra }, h("div", { class: "body" }, h("span", { class: "title" }, title), sub ? h("span", { class: "sub wrap" }, sub) : null), trailing);
}

export const toggle = (label: string, checked: boolean, onchange: (box: HTMLInputElement) => void) =>
  switchOf(h("input", { type: "checkbox", checked, "aria-label": label, onchange: (e: Event) => { if (e.target instanceof HTMLInputElement) onchange(e.target); } }));

export const boolRow = (
  settings: Settings,
  key: "inlineMenu" | "inlineMenuCards" | "inlineMenuIdentities" | "showCardsOnTab" | "showIdentitiesOnTab" | "quickActionMenus" | "autoCopyTotp" | "contextMenu" | "badgeCounter" | "leakWatch" | "phishingWarnings" | "lookalikeWarnings" | "savePrompt" | "autosubmit" | "autofillOnPageLoad" | "favicons" | "lockOnSystemLock",
  titleKey: string,
  hintKey?: string,
  extra: Props = {},
) => row(t(titleKey), hintKey ? t(hintKey) : undefined, toggle(t(titleKey), settings[key], (b) => void act({ type: "setSettings", [key]: b.checked })), extra);

/** One titled block of settings; the search hides a whole block when nothing in it matches. */
export const settingsSection = (title: string, ...children: Child[]): HTMLElement =>
  h("section", { class: "settings-section", "aria-label": title }, h("h2", { class: "section-title" }, title), ...children);

export async function syncNow() {
  Object.assign(ui, { busy: true, busyLabel: t("syncing"), error: undefined, info: undefined });
  render();
  const r = await send<unknown>({ type: "sync", force: true });
  ui.busy = false;
  ui.busyLabel = undefined;
  if (!r.ok) ui.error = r.error;
  else {
    await stateRequest({ type: "getState" });
    ui.info = t("syncComplete");
    resetVault();
  }
  render();
}

// ---------- login passkeys (Vaultwarden after 1.37.5) ----------

interface LoginPasskey {
  id: string;
  name: string;
  /** 0: opens the vault, 1: could (no key set), 2: can't. */
  prfStatus: number;
  /** Authenticator backup eligibility (BE flag), known for passkeys registered from this browser. */
  backupEligible?: boolean;
}

/**
 * `canAdd`: the server logs in with passkeys (1.37.5 answers the list with an empty stub but has no login route);
 * passkeys listed without it can still be removed. `failed`: no list: no section. All of it belongs to one session
 * (dom.ts sessionNow): a lock or another account starts over and drops a late answer.
 */
const freshPk = () => ({ session: sessionNow(), list: undefined as LoginPasskey[] | undefined, canAdd: false, loading: false, failed: false, adding: false, removing: "" });
let pk = freshPk();

/** Opening Settings again retries a list or a login check that failed (a network error or a rate limit is passing). */
export function retryLoginPasskeys(): void {
  if (pk.failed || (pk.list && !pk.canAdd)) pk = freshPk();
}

type RemovePasskeyResult = { list: LoginPasskey[] | null; removed?: { rpId: string; credentialId: string } };

async function passkeyRequest(req: Request): Promise<void> {
  Object.assign(ui, { busy: true, error: undefined, info: undefined });
  render();
  const asked = pk;
  // `null`: the change went through but the list didn't come back; it loads again.
  const r = await send<LoginPasskey[] | RemovePasskeyResult | null>(req);
  Object.assign(ui, { busy: false, busyLabel: undefined });
  if (r.ok) {
    const data = r.data;
    const list = data && !Array.isArray(data) ? data.list : data;
    if (data && !Array.isArray(data) && data.removed) void signalUnknownLoginPasskey(data.removed.rpId, data.removed.credentialId);
    Object.assign(asked, { list: list ?? undefined, adding: false, removing: "" });
  } else ui.error = r.error;
  render();
}

/** Registration needs the master password, then the new passkey's PRF output for its key set. */
async function addLoginPasskey(name: string, password: string): Promise<void> {
  Object.assign(ui, { busy: true, busyLabel: t("busyVerifying"), error: undefined, info: undefined });
  render();
  const asked = sessionNow();
  try {
    const start = await send<{ options: Record<string, unknown>; token: string }>({ type: "loginPasskeyCreateStart", password });
    if (!start.ok) throw new Error(start.error);
    const created = await passkeyRegistration(start.data.options);
    // A lock (or another account) while the authenticator asked: this enrollment belonged to the session before.
    if (asked !== sessionNow()) {
      Object.assign(ui, { busy: false, busyLabel: undefined });
      return render();
    }
    await passkeyRequest({ type: "loginPasskeyAdd", token: start.data.token, name, ...created });
  } catch (e) {
    Object.assign(ui, { busy: false, busyLabel: undefined, error: errMsg(e) });
    render();
  }
}

const pkPasswordInput = () =>
  withReveal(h("input", { name: "password", type: "password", autocomplete: "current-password", required: true, "aria-label": t("masterPassword"), placeholder: t("masterPassword") }));

const formValue = (f: HTMLFormElement, name: string): string => {
  const item = f.elements.namedItem(name);
  return item instanceof HTMLInputElement ? item.value : "";
};

const pkForm = (onsubmit: (f: HTMLFormElement) => void, ...children: Child[]) =>
  h("form", { class: "row stack", onsubmit: (e: Event) => { e.preventDefault(); if (e.currentTarget instanceof HTMLFormElement) onsubmit(e.currentTarget); } }, ...children);

function addPasskeyRow(list: LoginPasskey[]): Child {
  if (pk.adding) {
    return pkForm(
      (f) => void addLoginPasskey(formValue(f, "name").trim() || "Warren", formValue(f, "password")),
      h("input", { name: "name", type: "text", maxLength: 50, autocomplete: "off", value: "Warren", "aria-label": t("name"), placeholder: t("name") }),
      pkPasswordInput(),
      h(
        "div",
        { class: "row-actions" },
        h("button", { type: "button", class: "btn text small", disabled: ui.busy, onclick: () => ((pk.adding = false), render()) }, t("cancel")),
        h("button", { type: "submit", class: "btn tonal small", disabled: ui.busy }, t("add")),
      ),
    );
  }
  return pk.canAdd && list.length < 5 ? row(t("addLoginPasskey"), undefined, icon("plus"), { type: "button", onclick: () => ((pk.adding = true), render()) }, "button") : null;
}

function loginPasskeyRow(p: LoginPasskey): HTMLElement {
  const status = t(p.prfStatus === 0 ? "loginPasskeyUnlocks" : "loginPasskeyNoUnlock");
  const sync = p.backupEligible !== undefined ? h("span", { class: "badge" }, t(p.backupEligible ? "loginPasskeySynced" : "loginPasskeyDeviceBound")) : null;
  return h(
    "div",
    { class: "row" },
    h("div", { class: "body" }, h("span", { class: "title" }, p.name), h("span", { class: "sub wrap" }, status), sync),
    iconButton("close", t("removeLoginPasskey", p.name), () => ((pk.removing = pk.removing === p.id ? "" : p.id), render())),
  );
}

export function loginPasskeySection(): Child {
  if (pk.session !== sessionNow()) pk = freshPk();
  if (!pk.list && !pk.loading && !pk.failed) {
    const asked = pk;
    asked.loading = true;
    void Promise.all([send<LoginPasskey[]>({ type: "loginPasskeys" }), send({ type: "passkeyLoginStart" })]).then(([r, login]) => {
      // Guard against non-array payloads so an unexpected answer cannot trigger an infinite render loop.
      Object.assign(asked, { loading: false, canAdd: login.ok, ...(r.ok && Array.isArray(r.data) ? { list: r.data } : { failed: true }) });
      render();
    });
  }
  if (!pk.list || (!pk.list.length && !pk.canAdd)) return null;
  return settingsSection(
    t("loginPasskeys"),
    h("p", { class: "caption" }, t("loginPasskeysHint")),
    h(
      "div",
      { class: "group" },
      ...pk.list.flatMap((p) => [
        loginPasskeyRow(p),
        pk.removing === p.id
          ? pkForm((f) => void passkeyRequest({ type: "loginPasskeyRemove", id: p.id, password: formValue(f, "password") }), pkPasswordInput(), h("div", { class: "row-actions" }, h("button", { type: "button", class: "btn text small", disabled: ui.busy, onclick: () => ((pk.removing = ""), render()) }, t("cancel")), h("button", { type: "submit", class: "btn tonal small", disabled: ui.busy }, t("delete"))))
          : null,
      ]),
      addPasskeyRow(pk.list),
    ),
  );
}

// ---------- search ----------

// Each text piece on its own, so a title and the description under it stay two words ("fields Show", not
// "fieldsShow"); a select's options all count, so "dark" finds Theme.
function elementText(el: Element): string {
  const parts: string[] = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) parts.push(walk.currentNode.nodeValue ?? "");
  return parts.join(" ");
}

/** Hides the rows of one block that don't match; false when none is left. */
function filterSection(sec: HTMLElement, q: string): boolean {
  const whole = !q || wordsStartWith(elementText(sec.querySelector(".section-title") ?? sec), q);
  let any = whole;
  for (const el of sec.querySelectorAll<HTMLElement>(".group > *, .caption, .note, .notice")) {
    const labels = [...el.querySelectorAll("[aria-label]")].map((x) => x.getAttribute("aria-label")).join(" ");
    const hit = whole || wordsStartWith(`${elementText(el)} ${labels}`, q);
    el.hidden = !hit;
    any ||= hit;
  }
  // A card whose rows all went would still draw its empty border.
  for (const group of sec.querySelectorAll<HTMLElement>(".group")) {
    group.hidden = ![...group.children].some((c) => c instanceof HTMLElement && !c.hidden);
  }
  return any;
}

/**
 * Shows the settings rows whose words start with the words of `query` (wordsStartWith; a block whose title
 * matches stays whole) and hides the blocks left empty. With no query the list of pages shows instead.
 */
export function filterSettings(page: ParentNode, query: string): void {
  const q = query.trim();
  const nav = page.querySelector<HTMLElement>(".settings-nav");
  if (nav) nav.hidden = !!q;
  let shown = 0;
  for (const sec of page.querySelectorAll<HTMLElement>(".settings-section")) {
    sec.hidden = (nav && !q) || !filterSection(sec, q);
    if (!sec.hidden) shown++;
  }
  const none = page.querySelector<HTMLElement>(".settings-none");
  if (none) none.hidden = !q || shown > 0;
}

export function settingsSearch(): HTMLElement {
  // Filtered in place: a re-render would move the caret.
  const apply = (q: string) => {
    ui.settingsQuery = q;
    input.value = q;
    const page = input.closest(".page");
    if (page) filterSettings(page, q);
  };
  const input: HTMLInputElement = h("input", {
    type: "search",
    id: "settings-search",
    autocomplete: "off",
    spellcheck: false,
    "aria-label": t("searchSettings"),
    placeholder: t("searchSettings"),
    value: ui.settingsQuery ?? "",
    oninput: (e: Event) => apply(inputVal(e)),
    // Escape clears a query first, like the vault search; with none it is left to the page.
    onkeydown: (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !input.value) return;
      e.stopPropagation();
      apply("");
    },
  });
  return searchBox(input, () => apply(""));
}

// ---------- export & import ----------

async function exportVault(password: string, format: ExportFormat, filePassword: string) {
  Object.assign(ui, { busy: true, error: undefined, info: undefined });
  render();
  const r = await send<string>({ type: "exportVault", password, format, ...(format === "encrypted" ? { filePassword } : {}) });
  ui.busy = false;
  if (r.ok) {
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const csv = format === "csv";
    const url = URL.createObjectURL(new Blob([r.data], { type: csv ? "text/csv" : "application/json" }));
    h("a", { href: url, download: `warren_export_${stamp}${format === "encrypted" ? "_encrypted" : ""}.${csv ? "csv" : "json"}` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    ui.exporting = false;
  } else ui.error = r.error;
  render();
}

const asBitwardenJson = ({ folders, items, attachmentsLeft = [] }: Imported) => ({
  text: JSON.stringify({ encrypted: false, folders, items }),
  attachmentsLeft,
});

/**
 * The file's text for the worker's importer (Bitwarden JSON or a CSV). KeePass XML and 1Password .1pux are turned
 * into an unencrypted Bitwarden JSON export here: the popup can read a ZIP, and the worker gets one format less.
 */
async function foreignToBitwardenJson(file: File): Promise<{ text: string; attachmentsLeft: string[] }> {
  if (file.name.toLowerCase().endsWith(".1pux")) return asBitwardenJson(await onePuxToExport(new Uint8Array(await file.arrayBuffer())));
  const text = await file.text();
  if (text.trimStart().startsWith("<") && text.includes("<KeePassFile")) return asBitwardenJson(keepassXmlToExport(text));
  const foreignJson = foreignJsonToExport(text);
  return foreignJson ? asBitwardenJson(foreignJson) : { text, attachmentsLeft: [] };
}

function isProtectedJson(text: string): boolean {
  if (!text.trimStart().startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && parsed.passwordProtected === true;
  } catch {
    return false; /* the worker reports what is wrong with it */
  }
}

async function importVault(file: File | undefined) {
  if (!file) return;
  Object.assign(ui, { busy: true, error: undefined, info: undefined });
  render();
  const asked = sessionNow();
  let text: string;
  let attachmentsLeft: string[];
  try {
    ({ text, attachmentsLeft } = await foreignToBitwardenJson(file));
  } catch (e) {
    Object.assign(ui, { busy: false, error: errMsg(e) });
    return render();
  }
  // A lock or another account while the file was read: the import was meant for the session before.
  if (asked !== sessionNow()) {
    ui.busy = false;
    return render();
  }
  // A password-protected export: ask for its file password first (the worker opens it).
  if (isProtectedJson(text)) {
    Object.assign(ui, { busy: false, importing: text });
    return render();
  }
  await sendImport(text, undefined, attachmentsLeft);
}

async function sendImport(text: string, password?: string, attachmentsLeft: string[] = []) {
  Object.assign(ui, { busy: true, error: undefined, info: undefined });
  render();
  const r = await send<{ imported: number; skipped: number }>({ type: "importVault", text, ...(password ? { password } : {}) });
  ui.busy = false;
  if (r.ok || !password) ui.importing = undefined;
  if (r.ok) {
    ui.info =
      t("imported", String(r.data.imported)) +
      (r.data.skipped ? ` ${t("importSkipped", String(r.data.skipped))}` : "") +
      (attachmentsLeft.length ? ` ${t("importAttachmentsLeft", attachmentsLeft.join(", "))}` : "");
    resetVault(); // the list reloads with the new items
  } else ui.error = r.error;
  render();
}

const isExportFormat = (v: string): v is ExportFormat => (EXPORT_FORMATS as readonly string[]).includes(v);

function exportHint(format: ExportFormat | undefined): string {
  if (format === "encrypted") return t("exportEncryptedHint");
  if (format === "csv") return t("exportCsvHint");
  return t("exportJsonHint");
}

function onExportFormat(e: Event) {
  const v = inputVal(e);
  if (!isExportFormat(v)) return;
  ui.exportFormat = v;
  render();
}

function exportFormRows(): Child[] {
  if (!ui.exporting) return [];
  return [
    row(
      t("exportFormat"),
      exportHint(ui.exportFormat),
      withChevron(h("select", { "aria-label": t("exportFormat"), onchange: onExportFormat }, ...EXPORT_FORMATS.map((v) => h("option", { value: v, selected: v === (ui.exportFormat ?? "json") }, t(`exportFormat_${v}`))))),
    ),
    h(
      "form",
      {
        class: "row stack",
        onsubmit: (e: Event) => {
          e.preventDefault();
          const password = draft.password;
          const filePassword = draft.filePassword;
          draft.password = draft.filePassword = "";
          void exportVault(password, ui.exportFormat ?? "json", filePassword);
        },
      },
      ui.exportFormat === "encrypted"
        ? withReveal(h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 8, "aria-label": t("filePassword"), placeholder: t("filePassword"), value: draft.filePassword, oninput: (e: Event) => (draft.filePassword = inputVal(e)) }))
        : null,
      withReveal(h("input", { type: "password", autocomplete: "current-password", required: true, "aria-label": t("masterPassword"), placeholder: t("masterPassword"), value: draft.password, oninput: (e: Event) => (draft.password = inputVal(e)) })),
      h("button", { type: "submit", class: "btn tonal small", disabled: ui.busy }, t("exportConfirm")),
    ),
  ];
}

export function exportImportRows(): Child[] {
  const importing = ui.importing;
  return [
    row(t("exportVault"), t("exportHint"), icon("download"), { type: "button", disabled: ui.busy, onclick: () => ((ui.exporting = !ui.exporting), render()) }, "button"),
    ...exportFormRows(),
    h(
      "label",
      { class: "row" },
      h("div", { class: "body" }, h("span", { class: "title" }, t("importVault")), h("span", { class: "sub wrap" }, t("importHint"))),
      h("input", { type: "file", accept: ".json,.csv,.xml,.1pux,application/json,text/csv,text/xml", class: "sr-only", "aria-label": t("importVault"), disabled: ui.busy, onchange: (e: Event) => void importVault(firstFile(e)) }),
      icon("upload"),
    ),
    importing
      ? h(
          "form",
          {
            class: "row",
            onsubmit: (e: Event) => {
              e.preventDefault();
              const password = draft.filePassword;
              draft.filePassword = "";
              void sendImport(importing, password);
            },
          },
          withReveal(h("input", { type: "password", autocomplete: "off", required: true, "data-autofocus": "1", "aria-label": t("filePassword"), placeholder: t("filePassword"), value: draft.filePassword, oninput: (e: Event) => (draft.filePassword = inputVal(e)) })),
          h("button", { type: "submit", class: "btn tonal small", disabled: ui.busy }, t("importConfirm")),
        )
      : null,
  ];
}

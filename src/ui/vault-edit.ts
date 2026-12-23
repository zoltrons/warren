// Item editor view: typed fields, custom fields, notes, owner/folder options and save flow.
import { cardBrand, luhnValid, storableBrand } from "../shared/card.ts";
import { LINKED, linkedKey } from "../shared/linked-fields.ts";
import { hasMarkup } from "../shared/markdown.ts";
import type { VaultList } from "../shared/messages.ts";
import { checkedOf, type Child, chipRow, enter, firstFile, h, inputVal, leave, type Props, rowOf, send, switchOf, t, UI_LOCALE, uiPref, withChevron, withReveal } from "./dom.ts";
import { afterConflict } from "./edit-conflict.ts";
import { type GeneratorPick, startGeneratorPick } from "./generator.ts";
import { icon, type IconName } from "./icons.ts";
import { renderMarkdown } from "./markdown.ts";
import { pwnedCount } from "./pwned.ts";
import {
  barcodeDetector,
  buildItem,
  dropTarget,
  moveButtons,
  passkeyEditor,
  pickFromPage,
  scanPageQr,
  scanQr,
  strengthMeter,
  uriEditor,
  usernameSuggestions,
} from "./vault-edit-parts.ts";
import { twoTap } from "./vault-item-parts.ts";
import { label, SCHEMA, type Spec, TYPE_LABEL } from "./vault-schema.ts";
import { type Ctx, type EditDraft, errorBox, iconButton, type Json, obj, open, progress, refreshPageMatches, sectionTitle, settingsOf, st, str, toast, topBar } from "./vault-shared.ts";
import { collectionPicker, writableOrgs } from "./vault-tools.ts";

export { newItem, type Prefill, returnFromPicker, sitePrefill, startEdit, stashEdits, uriMatchLabel } from "./vault-edit-parts.ts";

function editField(id: string, title: string, control: HTMLElement, trailing?: Child): HTMLElement {
  // A select is wrapped for its chevron: the label must point at the select itself.
  (control.querySelector("select") ?? control).id = id;
  return h("div", { class: "field" }, h("label", { for: id }, h("span", {}, title), control), trailing);
}

function editText(get: () => string, set: (v: string) => void, props: Props & { area?: boolean } = {}): HTMLInputElement | HTMLTextAreaElement {
  const { area, ...rest } = props;
  return h(area ? "textarea" : "input", { ...rest, value: get(), oninput: (e: Event) => set(inputVal(e)) });
}

function editSelect(get: () => string, set: (v: string) => void, options: [string, string][], id?: string): HTMLElement {
  return withChevron(h("select", { id, onchange: (e: Event) => set(inputVal(e)) }, ...options.map(([v, l]) => h("option", { value: v, selected: v === get() }, l))));
}

const openGenerator = (ctx: Ctx, field: GeneratorPick["field"]) => {
  startGeneratorPick(field);
  st.picking = field;
  ctx.rerender();
};

function qrScanButton(ctx: Ctx, d: EditDraft): HTMLElement {
  // The QR on the open page first (a two-step setup screen); without one there, the file picker as before.
  const pick = (e: Event) => {
    if (!(e.currentTarget instanceof HTMLLabelElement) || !e.isTrusted) return;
    const input = e.currentTarget.querySelector("input");
    e.preventDefault();
    // Bounded: the file picker opens only while the click still counts as the user's (about 5 s in Chromium).
    const late = new Promise<undefined>((done) => setTimeout(done, 2000, undefined));
    void Promise.race([scanPageQr().catch(() => undefined), late]).then((text) => {
      if (!text) return input?.click();
      d.data.totp = text;
      st.error = undefined;
      ctx.rerender();
    });
  };
  return h(
    "label",
    { class: "icon-btn", title: t("scanQrImage"), onclick: pick },
    icon("qr"),
    h("span", { class: "sr-only" }, t("scanQrImage")),
    h("input", {
      type: "file",
      accept: "image/*",
      class: "sr-only",
      onchange: (e: Event) => {
        const file = firstFile(e);
        void (file ? scanQr(file).catch(() => undefined) : Promise.resolve(undefined)).then((text) => {
          if (text?.startsWith("otpauth://")) d.data.totp = text;
          else st.error = t(text ? "qrNotAuthenticator" : "qrNotFound");
          ctx.rerender();
        });
      },
    }),
  );
}

function secretTrailing(ctx: Ctx, d: EditDraft, f: Spec, id: string, reveal: boolean): HTMLElement {
  return h(
    "span",
    { class: "trailing" },
    iconButton(reveal ? "eyeOff" : "eye", t(reveal ? "hideField" : "showField", label(f.key)), () => {
      if (reveal) st.reveal.delete(id);
      else st.reveal.add(id);
      ctx.rerender();
    }),
    d.type === 1 && f.key === "password" ? iconButton("generator", t("generatePassword"), () => openGenerator(ctx, "password")) : null,
    d.type === 1 && f.key === "totp" && barcodeDetector() ? qrScanButton(ctx, d) : null,
  );
}

function belowFieldNodes(ctx: Ctx, d: EditDraft, f: Spec, shownWarn: boolean): Child[] {
  const below: Child[] = shownWarn ? [h("p", { class: "caption warn", role: "status" }, t("invalidCardNumber"))] : [];
  if (d.type === 1 && f.key === "username" && !d.data[f.key]) {
    const known = usernameSuggestions();
    if (known.length) {
      below.push(chipRow({ role: "group", "aria-label": t("suggestions") }, ...known.map((u) => h("button", { type: "button", class: "chip", onclick: () => ((d.data.username = u), ctx.rerender()) }, u))));
    }
  }
  return below;
}

function secretSpecField(ctx: Ctx, d: EditDraft, f: Spec, opts: { id: string; cardNumber: boolean; onchange?: () => void; wrap: (el: HTMLElement) => HTMLElement }): HTMLElement {
  const get = () => d.data[f.key] ?? "";
  const set = (v: string) => (d.data[f.key] = v);
  const reveal = st.reveal.has(opts.id);
  // A multi-line secret (a private key) stays a textarea, masked by CSS: an input would drop its line breaks.
  const control = f.area
    ? editText(get, set, { area: true, autocomplete: "off", spellcheck: false, class: reveal ? "mono" : "mono masked" })
    : editText(get, set, { type: reveal ? "text" : "password", autocomplete: "new-password", spellcheck: false, class: "mono", onchange: opts.onchange, inputMode: opts.cardNumber ? "numeric" : undefined });
  const block = editField(opts.id, label(f.key), control, secretTrailing(ctx, d, f, opts.id, reveal));
  return d.type === 1 && f.key === "password" ? h("div", { class: "field-block" }, block, strengthMeter(control, get(), () => [d.name, d.data.username ?? ""])) : opts.wrap(block);
}

function specField(ctx: Ctx, d: EditDraft, f: Spec): HTMLElement {
  const get = () => d.data[f.key] ?? "";
  const set = (v: string) => (d.data[f.key] = v);
  const id = `edit-${f.key}`;
  if (f.options) return editField(id, label(f.key), editSelect(get, set, [["", "—"], ...f.options.map((o): [string, string] => [o, o])]));
  // Card number: fill in the brand once the number is entered, and warn (never block) on a typo.
  const cardNumber = d.type === 3 && f.key === "number";
  const cardWarn = () => !!get() && !luhnValid(get());
  const shownWarn = cardNumber && cardWarn();
  const onchange = cardNumber
    ? () => {
        const brand = d.data.brand ? undefined : storableBrand(cardBrand(get()));
        if (brand) d.data.brand = brand;
        if (brand || cardWarn() !== shownWarn) ctx.rerender();
      }
    : undefined;
  const below = belowFieldNodes(ctx, d, f, shownWarn);
  const wrap = (block: HTMLElement) => (below.length ? h("div", { class: "field-block" }, block, ...below) : block);
  if (f.secret) return secretSpecField(ctx, d, f, { id, cardNumber, onchange, wrap });
  const gen = d.type === 1 && f.key === "username" ? h("span", { class: "trailing" }, iconButton("generator", t("generateUsername"), () => openGenerator(ctx, "username"))) : undefined;
  return wrap(editField(id, label(f.key), editText(get, set, { autocomplete: "off", spellcheck: false, area: f.area }), gen));
}

function fieldHintText(d: EditDraft, f: EditDraft["fields"][number]): string {
  const on = (f.pageLabel || f.name).trim();
  if (!on) return t("fieldHintEmpty");
  const linked = linkedKey(d.type, f.linkedId);
  if (f.type === 3 && linked) return t("fieldHintLinked", on, label(linked));
  if (f.type === 2) return t(f.value === "true" ? "fieldHintChecked" : "fieldHintUnchecked", on);
  return t(f.type === 1 ? "fieldHintHidden" : "fieldHintText", on);
}

const cardCol = (id: string, caption: string, control: Child, grow = true) =>
  h("div", { class: `field-card-col${grow ? " grow" : ""}` }, h("label", { for: id }, caption), control);

function customValueControl(f: EditDraft["fields"][number], valueId: string, linkable: readonly { id: number; key: string }[], syncHint: () => void): HTMLElement {
  if (f.type === 3) {
    const linkedVal = () => (typeof f.linkedId === "number" || typeof f.linkedId === "string" ? String(f.linkedId) : "");
    return cardCol(valueId, t("fieldLinkedTo"), editSelect(linkedVal, (v) => ((f.linkedId = Number(v)), syncHint()), linkable.map((l): [string, string] => [String(l.id), label(l.key)]), valueId));
  }
  if (f.type === 2) {
    return cardCol(valueId, t("fieldChecked"), editSelect(() => (f.value === "true" ? "true" : "false"), (v) => ((f.value = v), syncHint()), [["false", t("no")], ["true", t("yes")]], valueId));
  }
  const input = h("input", { id: valueId, value: f.value, type: f.type === 1 ? "password" : "text", oninput: (e: Event) => (f.value = inputVal(e)) });
  return cardCol(valueId, t("fieldValue"), f.type === 1 ? withReveal(input) : input);
}

function customFieldRow(ctx: Ctx, d: EditDraft, f: EditDraft["fields"][number], i: number): HTMLElement {
  const linkable = LINKED[d.type] ?? [];
  const hint = h("p", { class: "field-card-hint" });
  const syncHint = () => (hint.textContent = fieldHintText(d, f));
  syncHint();
  const valueId = `field-value-${i}`;
  const typeId = `field-type-${i}`;
  const typeOpts: [string, string][] = [["0", t("fieldText")], ["1", t("fieldHidden")], ["2", t("fieldBoolean")]];
  if (linkable.length) typeOpts.push(["3", t("fieldLinked")]);
  return h(
    "div",
    { class: "field-card", "data-row": "field", ...dropTarget(ctx, d.fields, i) },
    h(
      "div",
      { class: "field-card-top" },
      cardCol(
        `field-name-${i}`,
        t("fieldName"),
        h("input", {
          id: `field-name-${i}`, // a re-render gives focus back by id; without one it jumps to the Name box
          class: "name",
          value: f.name,
          oninput: (e: Event) => {
            f.name = inputVal(e);
            f.pageLabel = undefined; // the user renamed it: the page's label no longer says which field this is
            syncHint();
          },
        }),
      ),
      ...moveButtons(ctx, d.fields, i),
      iconButton("trash", t("removeField"), (e) => leave(rowOf(e, ".field-card"), () => (d.fields.splice(i, 1), ctx.rerender())), { class: "icon-btn sm" }),
    ),
    h(
      "div",
      { class: "field-card-bottom" },
      customValueControl(f, valueId, linkable, syncHint),
      cardCol(
        typeId,
        t("fieldKind"),
        editSelect(() => String(f.type), (v) => {
          f.type = Number(v);
          if (f.type === 3) f.linkedId = linkable[0]?.id;
          ctx.rerender();
        }, typeOpts, typeId),
        false,
      ),
    ),
    hint,
  );
}

async function handleSaveFailure(ctx: Ctx, d: EditDraft, isNew: boolean, r: { error: string; code?: string }) {
  if (r.code === "conflict" && !isNew) {
    // The user decides: saving again replaces the other device's change (the draft takes the newer revision).
    const fresh = await send<Json>({ type: "getItem", id: str(d.base.id) });
    if (fresh.ok) d.base = afterConflict(d.base, obj(obj(JSON.parse(st.draftAtOpen))?.base) ?? {}, fresh.data);
    st.error = t("editConflict");
  } else if (r.code === "reprompt" && !isNew) {
    // Preserve the unsaved draft while asking for the master password so the user can retry saving.
    st.overlay = { kind: "reprompt", id: str(d.base.id) };
  } else {
    st.error = r.error;
  }
  ctx.rerender();
}

function maybeCheckBreachOnSave(ctx: Ctx, d: EditDraft) {
  // Opt-in: a new login password is checked once, on save, and only warns.
  const pw = d.data.password ?? "";
  if (d.type !== 1 || !pw || pw === str(obj(d.base.login)?.password) || uiPref("breachSave") !== "on") return;
  void pwnedCount(pw).then((n) => n > 0 && toast(ctx, t("pwnedFound", n.toLocaleString(UI_LOCALE)), { error: true })).catch(() => undefined);
}

async function saveEdit(ctx: Ctx, d: EditDraft, isNew: boolean) {
  if (!d.name.trim()) return ((st.error = t("nameRequired")), ctx.rerender());
  const org = isNew ? str(d.base.organizationId) : "";
  if (org && !d.collectionIds.length) return ((st.error = t("pickCollection")), ctx.rerender());
  st.busy = true;
  st.error = undefined;
  ctx.rerender();
  const r = await send<VaultList>({ type: "saveItem", item: buildItem(d), ...(org ? { collectionIds: d.collectionIds } : {}) });
  st.busy = false;
  if (!r.ok) return handleSaveFailure(ctx, d, isNew, r);
  st.list = r.data;
  st.item = undefined;
  await refreshPageMatches(); // a new login for this site joins "On this site"
  open(ctx, isNew ? { kind: "list" } : { kind: "item", id: str(d.base.id) });
  toast(ctx, t(r.data.queued ? "savedOffline" : "saved"));
  maybeCheckBreachOnSave(ctx, d);
}

const ITEM_TYPES: readonly [number, IconName][] = [
  [1, "key"], [3, "card"], [4, "user"], [2, "note"], [5, "terminal"], [6, "landmark"], [7, "idCard"], [8, "passport"],
];

function ownerSection(ctx: Ctx, d: EditDraft, isNew: boolean): Child[] {
  if (!isNew) return [];
  const orgId = str(d.base.organizationId);
  return [
    writableOrgs().length
      ? editField(
          "edit-owner",
          t("owner"),
          editSelect(() => orgId, (v) => ((d.base.organizationId = v || null), (d.collectionIds = []), ctx.rerender()), [["", t("ownerMe")], ...writableOrgs().map((o): [string, string] => [o.id, o.name])]),
        )
      : null,
    orgId ? collectionPicker(ctx, orgId, d.collectionIds) : null,
  ];
}

function typePickerRow(ctx: Ctx, d: EditDraft): HTMLElement {
  const chip = ([type, ic]: readonly [number, IconName]) =>
    h(
      "button",
      {
        type: "button",
        class: "chip",
        "aria-pressed": String(d.type === type),
        onclick: () => {
          // The site's name only fits a login: a card or a note started from a site tab starts unnamed.
          if (type !== 1 && d.name === URL.parse(d.uris[0]?.uri ?? "")?.hostname) d.name = "";
          d.type = type;
          ctx.rerender();
        },
      },
      icon(ic),
      t(TYPE_LABEL[type] ?? "untitled"),
    );
  return h("div", { class: "chips", role: "group", "aria-label": t("itemType") }, ...ITEM_TYPES.map(chip));
}

function autoPageLoadField(d: EditDraft): Child {
  if (d.type !== 1 || !settingsOf()?.autofillOnPageLoad) return null;
  const def = settingsOf()?.autofillOnPageLoadDefault === false ? t("off") : t("on");
  return editField(
    "edit-auto-pageload",
    t("autofillOnPageLoad"),
    editSelect(() => (d.autofillOnPageLoad === null ? "" : String(d.autofillOnPageLoad)), (v) => (d.autofillOnPageLoad = v === "" ? null : v === "true"), [
      ["", t("defaultLabelWithValue", def)],
      ["true", t("on")],
      ["false", t("off")],
    ]),
  );
}

function notesEditorNodes(ctx: Ctx, d: EditDraft): Child[] {
  const previewWrap = h("div", { hidden: !(st.notesPreview && hasMarkup(d.notes)) });
  const renderPreview = () => {
    const show = st.notesPreview && hasMarkup(d.notes);
    previewWrap.hidden = !show;
    if (show) previewWrap.replaceChildren(renderMarkdown(d.notes));
  };
  const toggleBtn = h(
    "button",
    {
      type: "button",
      class: "chip small",
      hidden: !hasMarkup(d.notes),
      "aria-pressed": String(st.notesPreview),
      onclick: () => ((st.notesPreview = !st.notesPreview), ctx.rerender()),
    },
    t("previewNotes"),
  );
  renderPreview();
  const onNotes = (v: string) => {
    d.notes = v;
    toggleBtn.hidden = !hasMarkup(v);
    renderPreview();
  };
  return [editField("edit-notes", t("notes"), editText(() => d.notes, onNotes, { area: true, rows: 3 })), toggleBtn, previewWrap];
}

export function editView(ctx: Ctx, isNew: boolean): HTMLElement {
  const d = st.draft;
  if (!d) return h("div", { class: "page" });
  const exit = () => open(ctx, isNew ? { kind: "list" } : { kind: "item", id: str(d.base.id) });
  // Edits are not dropped on one click: the first says so and offers Discard; a second click within 4 s leaves.
  const back = () => {
    if (JSON.stringify(st.draft) === st.draftAtOpen) return exit();
    if (!(st.confirmDelete && st.armed === "discard")) toast(ctx, t("unsavedChanges"), { info: true, action: { label: t("discard"), run: exit, shortcut: false } });
    twoTap(ctx, exit, "discard");
  };
  const visibleSpecs = (SCHEMA[d.type]?.fields ?? []).filter((f) => !(d.base.viewPassword === false && f.key === "password"));
  const fav = h("input", { type: "checkbox", checked: d.favorite, "aria-label": t("favorite"), onchange: (e: Event) => (d.favorite = checkedOf(e)) });
  return h(
    "form",
    { class: "page editor", onsubmit: (e: Event) => (e.preventDefault(), void saveEdit(ctx, d, isNew)) },
    topBar(iconButton("back", t("cancel"), back), h("h1", {}, t(isNew ? "newItem" : "editItem"))),
    isNew ? typePickerRow(ctx, d) : null,
    editField("edit-name", t("name"), editText(() => d.name, (v) => (d.name = v), { required: true, "data-autofocus": "1" })),
    // The worker keeps a hidden password and puts it back on save: there is nothing here to edit.
    ...visibleSpecs.map((f) => specField(ctx, d, f)),
    ...(d.type === 1 ? uriEditor(ctx, d) : []),
    ...passkeyEditor(ctx, d),
    autoPageLoadField(d),
    sectionTitle(t("customFields")),
    ...d.fields.map((f, i) => customFieldRow(ctx, d, f, i)),
    h(
      "div",
      { class: "add-field-row" },
      h("button", { type: "button", class: "btn text small add-field", onclick: () => (d.fields.push({ name: "", value: "", type: 0 }), ctx.rerender(), enter([...document.querySelectorAll("[data-row=field]")].at(-1))) }, icon("plus"), t("addField")),
      h("button", { type: "button", class: "btn text small add-field", onclick: () => void pickFromPage(ctx, isNew) }, icon("globe"), t("pickField")),
    ),
    ...notesEditorNodes(ctx, d),
    ...ownerSection(ctx, d, isNew),
    editField("edit-folder", t("folder"), editSelect(() => d.folderId, (v) => (d.folderId = v), [["", t("noFolder")], ...(st.list?.folders ?? []).map((f): [string, string] => [f.id, f.name])])),
    h("label", { class: "row check-card" }, h("div", { class: "body" }, h("span", { class: "title" }, t("favorite"))), switchOf(fav)),
    h("label", { class: "row check-card" }, h("div", { class: "body" }, h("span", { class: "title" }, t("repromptToggle")), h("span", { class: "sub wrap" }, t("repromptToggleHint"))), switchOf(h("input", { type: "checkbox", checked: d.reprompt, onchange: (e: Event) => (d.reprompt = checkedOf(e)) }))),
    st.busy ? progress() : null,
    h("div", { class: "editor-footer" }, errorBox(), h("button", { type: "submit", class: "btn filled wide", disabled: st.busy }, icon("check"), t("save"))),
  );
}

// Item editor support: draft init/build, field picker stash/return, URI editor, strength meter, QR scan, reorder.
import { moveTo } from "./list-order.ts";
import { URI_MATCH, URI_MATCH_ADVANCED } from "../shared/constants.ts";
import { linkedIdFor, linkedKey } from "../shared/linked-fields.ts";
import { type Child, enter, h, inPanel, inputVal, isRecord, leave, rowOf, send, t, when, withChevron } from "./dom.ts";
import { icon } from "./icons.ts";
import { SCHEMA, strength, strengthText } from "./vault-schema.ts";
import { type Ctx, type EditDraft, iconButton, type Json, obj, open, refreshPageMatches, sectionTitle, settingsOf, st, str, toast } from "./vault-shared.ts";
import { writableCollections } from "./vault-tools.ts";

export interface Prefill {
  name?: string;
  uris?: { uri: string; match: number | null }[];
  data?: Record<string, string>;
}

export const sitePrefill = (origin: string | undefined): Prefill => (origin ? { name: new URL(origin).hostname, uris: [{ uri: origin, match: null }] } : {});

/** A new item starts on the site of the active tab, read now: a side panel outlives tab switches. */
export async function newItem(ctx: Ctx) {
  await refreshPageMatches();
  startEdit(ctx, undefined, sitePrefill(st.page?.origin));
}

const hasStrings = (v: Record<string, unknown>, keys: readonly string[]) => keys.every((k) => typeof v[k] === "string");
const hasArrays = (v: Record<string, unknown>, keys: readonly string[]) => keys.every((k) => Array.isArray(v[k]));

function isEditDraft(v: unknown): v is EditDraft {
  return (
    isRecord(v) && isRecord(v.base) && isRecord(v.data) &&
    typeof v.type === "number" && typeof v.favorite === "boolean" && typeof v.reprompt === "boolean" &&
    hasStrings(v, ["name", "notes", "folderId"]) && hasArrays(v, ["uris", "fields"]) &&
    (v.collectionIds === undefined || Array.isArray(v.collectionIds))
  );
}

function parseStashedDraft(raw: string): { draft: EditDraft; isNew: boolean; atOpen?: string } | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !isEditDraft(parsed.draft) || typeof parsed.isNew !== "boolean") return undefined;
  const draft: EditDraft = { ...parsed.draft, collectionIds: Array.isArray(parsed.draft.collectionIds) ? parsed.draft.collectionIds : [] };
  return { draft, isNew: parsed.isNew, atOpen: typeof parsed.atOpen === "string" ? parsed.atOpen : undefined };
}

function appendPickedField(draft: EditDraft, f: { name: string; fieldType: string; label?: string; autofillType?: string }) {
  const toggle = f.fieldType === "checkbox" || f.fieldType === "radio";
  const linkedId = toggle ? undefined : linkedIdFor(draft.type, f.autofillType);
  let type = 0;
  if (toggle) type = 2;
  else if (linkedId !== undefined) type = 3;
  else if (f.fieldType === "password") type = 1;
  draft.fields.push({ name: f.name, value: toggle ? "true" : "", type, linkedId, pageLabel: f.label });
}

/** Back to the editor after "Pick from page", with the picked field added. */
export async function returnFromPicker(ctx: Ctx) {
  const r = await send<{ draft: string; field?: { name: string; fieldType: string; label?: string; autofillType?: string } } | { dropped: true } | null>({ type: "takeFieldPick" });
  if (!r.ok || !r.data) return;
  if ("dropped" in r.data) return toast(ctx, t("draftDropped"));
  const unpacked = parseStashedDraft(r.data.draft);
  if (!unpacked) return;
  const { draft, isNew, atOpen } = unpacked;
  if (r.data.field) appendPickedField(draft, r.data.field);
  st.draft = draft;
  open(ctx, { kind: "edit", isNew });
  // Compared with the item as it was before any edit, so leaving still asks before dropping what came back.
  if (atOpen) st.draftAtOpen = atOpen;
  if (!r.data.field) return;
  // The editor opens on its Name box, at the top: take the user to the row they just added, ready for its value.
  ctx.afterRender(() => {
    const row = [...document.querySelectorAll(".field-card")].at(-1);
    row?.querySelector<HTMLElement>(".field-card-bottom input, .field-card-bottom select")?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center" });
  });
}

const stashed = (isNew: boolean) => JSON.stringify({ draft: st.draft, isNew, atOpen: st.draftAtOpen });

/**
 * Popup only: it closes at any click outside it, so unsaved edits wait in the worker and come back at the next open
 * (returnFromPicker). Not while a save is under way: that one finishes without the popup.
 */
export function stashEdits(): void {
  const r = st.route;
  if (r.kind !== "edit" || !st.draft || st.busy || JSON.stringify(st.draft) === st.draftAtOpen) return;
  void send({ type: "stashDraft", draft: stashed(r.isNew) });
}

export async function pickFromPage(ctx: Ctx, isNew: boolean) {
  const r = await send({ type: "startFieldPicker", draft: stashed(isNew), panel: inPanel });
  if (!r.ok) {
    st.error = r.error;
    return ctx.rerender();
  }
  // The side panel stays open and hears back; a popup would close at the first click on the page anyway.
  if (!inPanel) return window.close();
  const listener = (msg: { type?: string }) => {
    if (msg.type !== "pickerDone") return;
    chrome.runtime.onMessage.removeListener(listener);
    void returnFromPicker(ctx);
  };
  chrome.runtime.onMessage.addListener(listener);
}

const jsonList = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);

const draftUris = (login: Json | undefined) =>
  jsonList(login?.uris)
    .map((u) => ({ uri: str(u.uri), match: typeof u.match === "number" ? u.match : null }))
    .filter((u) => u.uri);

const draftCollections = (base: Json): string[] => {
  if (!Array.isArray(base.collectionIds)) return [];
  const orgCols = writableCollections(str(base.organizationId));
  return base.collectionIds.filter((c): c is string => typeof c === "string" && orgCols.some((x) => x.id === c));
};

export function startEdit(ctx: Ctx, item: Json | undefined, prefill: Prefill = {}, asNew = !item) {
  const base: Json = item ? structuredClone(item) : { type: 1, favorite: false, reprompt: 0, folderId: null, organizationId: null };
  const type = Number(base.type) || 1;
  const schema = SCHEMA[type];
  const sectionObj = schema ? obj(base[schema.obj]) : undefined;
  const data = Object.fromEntries((schema?.fields ?? []).map((f) => [f.key, str(sectionObj?.[f.key])]));
  const login = obj(base.login);
  st.draft = {
    base,
    type,
    name: prefill.name ?? str(base.name),
    notes: str(base.notes),
    folderId: str(base.folderId),
    favorite: base.favorite === true,
    reprompt: Number(base.reprompt) === 1,
    collectionIds: draftCollections(base),
    data: { ...data, ...prefill.data },
    uris: prefill.uris ?? draftUris(login),
    autofillOnPageLoad: typeof login?.autofillOnPageLoad === "boolean" ? login.autofillOnPageLoad : null,
    fields: jsonList(base.fields).map((f) => ({ name: str(f.name), value: str(f.value), type: Number(f.type) || 0, linkedId: f.linkedId })),
  };
  open(ctx, { kind: "edit", isNew: asNew });
}

const TYPE_KEYS = ["login", "secureNote", "card", "identity", "sshKey", "bankAccount", "driversLicense", "passport"];

export function buildItem(d: EditDraft): Json {
  const item: Json = {
    ...d.base,
    type: d.type,
    name: d.name.trim(),
    notes: d.notes.trim() ? d.notes : null,
    folderId: d.folderId || null,
    favorite: d.favorite,
    reprompt: d.reprompt ? 1 : 0,
  };
  const schema = SCHEMA[d.type];
  for (const k of TYPE_KEYS) if (k !== schema?.obj) delete item[k];
  if (schema) {
    const typed: Json = { ...obj(d.base[schema.obj]) };
    // Only empty is none: a password of spaces is still the password.
    for (const f of schema.fields) typed[f.key] = d.data[f.key] || null;
    if (d.type === 1) {
      typed.uris = d.uris.map((u) => ({ uri: u.uri.trim(), match: u.match })).filter((u) => u.uri);
      typed.autofillOnPageLoad = d.autofillOnPageLoad;
    }
    item[schema.obj] = typed;
  } else {
    item.secureNote = obj(d.base.secureNote) ?? { type: 0 };
  }
  item.fields = d.fields
    // A new item's type may have changed under a linked field: it is gone with what it pointed at.
    .filter((f) => (f.type === 3 ? linkedKey(d.type, f.linkedId) : f.name.trim() || f.value))
    .map((f) => {
      if (f.type === 3) return { name: f.name, value: null, type: 3, linkedId: f.linkedId ?? null };
      const value = f.type === 2 ? String(f.value === "true") : f.value || null;
      return { name: f.name, value, type: f.type, linkedId: null };
    });
  return item;
}

/** Live strength readout under the password field; updated in place so the caret stays put. */
export function strengthMeter(input: HTMLInputElement | HTMLTextAreaElement, value: string, inputs: () => string[]) {
  const fill = h("i");
  const bar = h("div", { class: "meter", "aria-hidden": "true" }, fill);
  const text = h("span", { class: "meter-label" });
  const sync = (v: string) => {
    const s = strength(v, inputs());
    bar.dataset.level = String(s.level);
    text.textContent = v ? strengthText(s) : "";
    bar.hidden = !v;
  };
  sync(value);
  input.addEventListener("input", () => sync(input.value));
  return h("div", { class: "meter-wrap" }, bar, text);
}

const MATCH_KEYS: Record<number, string> = {
  [URI_MATCH.Host]: "uriMatchHost",
  [URI_MATCH.StartsWith]: "uriMatchStartsWith",
  [URI_MATCH.Exact]: "uriMatchExact",
  [URI_MATCH.RegularExpression]: "uriMatchRegex",
  [URI_MATCH.Never]: "uriMatchNever",
};

/** Labels for Bitwarden's UriMatchStrategy, as the clients name them. */
export const uriMatchLabel = (match: number): string => t(MATCH_KEYS[match] ?? "uriMatchBaseDomainShort");

/** The default's name, for the "Default (…)" option. */
export const defaultUriMatchLabel = (): string => uriMatchLabel(settingsOf()?.defaultUriMatch ?? URI_MATCH.Domain);

function uriMatchSelect(ctx: Ctx, u: EditDraft["uris"][number]): HTMLElement {
  return withChevron(
    h(
      "select",
      {
        "aria-label": t("matchDetection"),
        onchange: (e: Event) => {
          const v = inputVal(e);
          u.match = v === "" ? null : Number(v);
          ctx.rerender();
        },
      },
      h("option", { value: "", selected: u.match === null }, t("defaultLabelWithValue", defaultUriMatchLabel())),
      h("option", { value: String(URI_MATCH.Domain), selected: u.match === URI_MATCH.Domain }, t("uriMatchBaseDomainShort")),
      h("option", { value: String(URI_MATCH.Host), selected: u.match === URI_MATCH.Host }, t("uriMatchHost")),
      h("option", { value: String(URI_MATCH.Exact), selected: u.match === URI_MATCH.Exact }, t("uriMatchExact")),
      h("option", { value: String(URI_MATCH.Never), selected: u.match === URI_MATCH.Never }, t("uriMatchNever")),
      h(
        "optgroup",
        { label: t("uriMatchAdvanced") },
        h("option", { value: String(URI_MATCH.StartsWith), selected: u.match === URI_MATCH.StartsWith }, t("uriMatchStartsWith")),
        h("option", { value: String(URI_MATCH.RegularExpression), selected: u.match === URI_MATCH.RegularExpression }, t("uriMatchRegex")),
      ),
    ),
  );
}

/** The editor's website rows: URI + match detection, with Add / Remove. */
export function uriEditor(ctx: Ctx, d: EditDraft): Child[] {
  const rows = d.uris.map((u, i) => {
    const isOpen = st.uriOpen.has(i);
    return h(
      "div",
      { class: "field-card", "data-row": "uri", ...dropTarget(ctx, d.uris, i, () => st.uriOpen.clear()) },
      h(
        "div",
        { class: "field-card-top" },
        h("input", { class: "name", value: u.uri, placeholder: "https://example.com", "aria-label": t("uriLabel", String(i + 1)), autocapitalize: "off", spellcheck: false, oninput: (e: Event) => (u.uri = inputVal(e)) }),
        iconButton("tune", t("matchDetection"), () => (isOpen ? st.uriOpen.delete(i) : st.uriOpen.add(i), ctx.rerender()), { class: `icon-btn sm${isOpen ? " on" : ""}`, "aria-pressed": String(isOpen) }),
        ...moveButtons(ctx, d.uris, i, () => st.uriOpen.clear()),
        iconButton("trash", t("removeWebsite"), (e) => leave(rowOf(e, ".field-card"), () => (d.uris.splice(i, 1), st.uriOpen.clear(), ctx.rerender())), { class: "icon-btn sm" }),
      ),
      isOpen ? h("div", { class: "field-card-bottom" }, uriMatchSelect(ctx, u)) : null,
      isOpen ? h("p", { class: "field-card-hint" }, t("uriMatchHint")) : null,
      isOpen && u.match !== null && URI_MATCH_ADVANCED.includes(u.match)
        ? h("p", { class: "field-card-hint warn" }, t(u.match === URI_MATCH.RegularExpression ? "uriMatchRegExHint" : "uriMatchStartsWithHint"))
        : null,
    );
  });
  return [
    sectionTitle(t("websites")),
    ...rows,
    h("button", { type: "button", class: "btn text small add-field", onclick: () => (d.uris.push({ uri: "", match: null }), ctx.rerender(), enter([...document.querySelectorAll("[data-row=uri]")].at(-1))) }, icon("plus"), t("addWebsite")),
  ];
}

/** The usernames used most across the vault's logins (list summaries only: no secrets involved). */
export function usernameSuggestions(): string[] {
  const counts = new Map<string, number>();
  for (const i of st.list?.items ?? []) if (i.type === 1 && i.sub) counts.set(i.sub, (counts.get(i.sub) ?? 0) + 1);
  return [...counts].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([u]) => u);
}

export type Detector = new (o: { formats: string[] }) => { detect(i: ImageBitmapSource): Promise<{ rawValue: string }[]> };
/** The platform's QR reader (macOS, Android, ChromeOS builds); absent elsewhere, where the button is hidden. */
export function barcodeDetector(): Detector | undefined {
  const host: typeof globalThis & { BarcodeDetector?: Detector } = globalThis;
  return host.BarcodeDetector;
}

/**
 * The authenticator key from a QR code on the open page (a site's two-step setup screen), from a screenshot of the
 * visible tab: no saving the QR as a file first. Needs `activeTab`, granted when the toolbar button opened the popup.
 */
export async function scanPageQr(): Promise<string | undefined> {
  const Reader = barcodeDetector();
  const shot = Reader && (await chrome.tabs.captureVisibleTab({ format: "png" }).catch(() => undefined));
  if (!Reader || !shot) return undefined;
  const img = new Image();
  img.src = shot;
  await img.decode();
  return (await new Reader({ formats: ["qr_code"] }).detect(img)).map((c) => c.rawValue).find((v) => v.startsWith("otpauth://"));
}

export async function scanQr(file: File): Promise<string | undefined> {
  const Reader = barcodeDetector();
  if (!Reader) return undefined;
  return (await new Reader({ formats: ["qr_code"] }).detect(await createImageBitmap(file)))[0]?.rawValue;
}

/** The card being dragged, by the list it belongs to: a drop on a card of another list does nothing. */
let dragging: { list: unknown[]; from: number } | undefined;

/**
 * A grip to drag the card onto another card of the same list. The card is draggable only while the grip is held, so
 * text in its inputs still selects with the mouse. Move up / down stay for the keyboard.
 */
function dragGrip(list: unknown[], i: number): HTMLElement {
  const grip = h("span", { class: "drag-grip", "aria-hidden": "true", title: t("dragToReorder") }, icon("grip"));
  let held: AbortController | undefined;
  grip.addEventListener("pointerdown", () => {
    const card = grip.closest<HTMLElement>(".field-card");
    if (!card) return;
    held?.abort();
    const { signal } = (held = new AbortController());
    card.draggable = true;
    // A click with no drag ends here too: a later text drag inside the card must not move it.
    const stop = () => ((card.draggable = false), card.classList.remove("dragging"), held?.abort());
    grip.addEventListener("pointerup", stop, { signal });
    card.addEventListener("dragstart", (e) => ((dragging = { list, from: i }), e.dataTransfer?.setData("text/plain", ""), card.classList.add("dragging")), { signal });
    card.addEventListener("dragend", () => ((dragging = undefined), stop()), { signal });
  });
  return grip;
}

/** Drop handlers for the card at `list[i]`. */
export const dropTarget = (ctx: Ctx, list: unknown[], i: number, reset?: () => void) => ({
  ondragover: (e: DragEvent) => {
    if (dragging?.list !== list) return;
    e.preventDefault();
    if (e.currentTarget instanceof HTMLElement) e.currentTarget.classList.add("drop-target");
  },
  ondragleave: (e: DragEvent) => e.currentTarget instanceof HTMLElement && e.currentTarget.classList.remove("drop-target"),
  ondrop: (e: DragEvent) => {
    if (dragging?.list !== list) return;
    e.preventDefault();
    moveTo(list, dragging.from, i);
    dragging = undefined;
    reset?.();
    ctx.rerender();
  },
});

export const moveButtons = (ctx: Ctx, list: unknown[], i: number, reset?: () => void): Child[] => [
  list.length > 1 ? dragGrip(list, i) : null,
  i > 0 ? iconButton("arrowUp", t("moveUp"), () => (moveTo(list, i, i - 1), reset?.(), ctx.rerender()), { class: "icon-btn sm up" }) : null,
  i < list.length - 1 ? iconButton("arrowUp", t("moveDown"), () => (moveTo(list, i, i + 1), reset?.(), ctx.rerender()), { class: "icon-btn sm down" }) : null,
];

/**
 * The login's passkeys, each with Remove: the draft drops that one and the save takes it off the item (Cancel keeps
 * it). The popup never holds the private keys (invariant 11), so there is nothing else to clear here.
 */
export function passkeyEditor(ctx: Ctx, d: EditDraft): Child[] {
  const login = obj(d.base.login);
  const creds = Array.isArray(login?.fido2Credentials) ? login.fido2Credentials.filter(isRecord) : [];
  if (d.type !== 1 || !login || !creds.length) return [];
  const card = (cred: Json, i: number) => {
    const created = str(cred.creationDate);
    const rest = creds.filter((_, j) => j !== i);
    const remove = (e: Event) => leave(rowOf(e, ".field-card"), () => ((d.base = { ...d.base, login: { ...login, fido2Credentials: rest } }), ctx.rerender()));
    return h(
      "div",
      { class: "field-card", "data-row": "passkey" },
      h(
        "div",
        { class: "field-card-top" },
        icon("key"),
        h("span", { class: "name" }, [str(cred.rpId), str(cred.userName), created ? t("passkeyCreatedOn", when(created)) : ""].filter(Boolean).join(" · ")),
        iconButton("trash", t("removePasskey"), remove, { class: "icon-btn sm" }),
      ),
    );
  };
  return [sectionTitle(t("passkey")), ...creds.map(card)];
}

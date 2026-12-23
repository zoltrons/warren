// The rows of a grantor's item in Emergency access, read only: typed fields, websites and custom fields.
import { type Child, h, isRecord, t } from "./dom.ts";
import { icon } from "./icons.ts";
import { SCHEMA } from "./vault-schema.ts";
import { colorize, copyButton, copyOnClick, type Ctx, iconButton, type Json, str, webUrl } from "./vault-shared.ts";

const ITEM_SECTIONS = ["login", "card", "identity", "sshKey", "bankAccount", "driversLicense", "passport"];
const SECRET_KEYS = new Set(Object.values(SCHEMA).flatMap((s) => s.fields.filter((f) => f.secret).map((f) => f.key)));

function emFieldRow(ctx: Ctx, reveal: Set<string>, f: { copyId: string; label: string; value: string; secret: boolean }): HTMLElement {
  const { copyId, label, value, secret } = f;
  const shown = !secret || reveal.has(copyId);
  const valEl = h("span", { class: `value${secret ? " mono pw" : ""}` });
  if (!shown) valEl.textContent = "•".repeat(Math.min(Math.max(value.length, 8), 10));
  else if (secret) valEl.append(...colorize(value, false));
  else valEl.textContent = value;
  const toggle = () => {
    if (shown) reveal.delete(copyId);
    else reveal.add(copyId);
    ctx.rerender();
  };
  return h(
    "div",
    { class: "row field-row" },
    h("div", copyOnClick(ctx, copyId, () => value, label), h("span", { class: "label" }, label), valEl),
    h(
      "span",
      { class: "field-actions" },
      secret ? iconButton(shown ? "eyeOff" : "eye", t(shown ? "hideField" : "showField", label), toggle) : null,
      copyButton(ctx, copyId, value, t("copyField", label)),
    ),
  );
}

const recOf = (item: Json, k: string): Json => (isRecord(item[k]) ? item[k] : {});

function sectionRows(ctx: Ctx, reveal: Set<string>, item: Json): Child[] {
  const rows: Child[] = [];
  for (const k of ITEM_SECTIONS) {
    for (const [key, v] of Object.entries(recOf(item, k))) {
      // Only fields with a label: internal values (passwordRevisionDate, ...) stay out.
      const label = t(`field_${key}`);
      if (typeof v === "string" && v && label !== `field_${key}`) rows.push(emFieldRow(ctx, reveal, { copyId: `em.${key}`, label, value: v, secret: SECRET_KEYS.has(key) }));
    }
  }
  return rows;
}

function uriRows(ctx: Ctx, item: Json): Child[] {
  const uris = recOf(item, "login").uris;
  if (!Array.isArray(uris)) return [];
  const rows: Child[] = [];
  for (const [i, u] of uris.entries()) {
    if (!isRecord(u) || typeof u.uri !== "string" || !u.uri) continue;
    const uri = u.uri;
    const href = webUrl(uri);
    rows.push(
      h(
        "div",
        { class: "row" },
        icon("globe"),
        h("div", copyOnClick(ctx, `em.u.${i}`, () => uri, uri), h("span", { class: "value ellipsis" }, uri)),
        h("span", { class: "field-actions" }, href ? iconButton("external", t("openWebsite"), () => void chrome.tabs.create({ url: href })) : null, copyButton(ctx, `em.u.${i}`, uri, t("copyField", uri))),
      ),
    );
  }
  return rows;
}

function customFieldRows(ctx: Ctx, reveal: Set<string>, item: Json): Child[] {
  if (!Array.isArray(item.fields)) return [];
  const rows: Child[] = [];
  for (const [i, f] of item.fields.entries()) {
    if (isRecord(f) && typeof f.value === "string" && f.value) {
      rows.push(emFieldRow(ctx, reveal, { copyId: `em.f.${i}`, label: str(f.name) || t("untitled"), value: f.value, secret: Number(f.type) === 1 }));
    }
  }
  return rows;
}

export function itemRows(ctx: Ctx, reveal: Set<string>, item: Json): Child[] {
  return [...sectionRows(ctx, reveal, item), ...uriRows(ctx, item), ...customFieldRows(ctx, reveal, item)];
}

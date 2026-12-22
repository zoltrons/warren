// Local form-submit readers for payment cards and identities (addresses) in the content script.
// Runs only on user-initiated submit/click; validates card numbers with Luhn before reporting anything.
import { luhnValid } from "../shared/card.ts";
import { isElementVisible } from "./collector/collect-frame.ts";
import { deepFields, type Field } from "./collector/shadow-dom.ts";

export interface CapturedCard {
  cardholderName: string;
  number: string;
  expMonth: string;
  expYear: string;
  code: string;
}

export interface CapturedIdentity {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

const CC_NUM_RE = /card.?num|cc.?num|pan\b|kart.?num/i;
const CC_NAME_RE = /card.?holder|cc.?name|name.?on.?card|kart.?sahib/i;
const CC_EXP_RE = /expir|cc.?exp|son.?kull/i;
const CC_MONTH_RE = /exp.?month|cc.?exp.?month|card.?month|\bay\b/i;
const CC_YEAR_RE = /exp.?year|cc.?exp.?year|card.?year|\by[iı]l\b/i;
const CC_CSC_RE = /\b(cvv|cvc|csc|cid|security.?code|g[uü]venlik.?kodu)\b/i;

const NON_SUBMIT_RE = /show|hide|reveal|toggle|eye|cancel|back|close|forgot|reset|clear|remove|delete|g[oö]ster|gizle|iptal|geri|kapat|unuttum/i;

const acTokens = (el: Field): string[] =>
  (el.getAttribute("autocomplete") ?? "").toLowerCase().trim().split(/\s+/).filter(Boolean);

const metaOf = (el: Field): string =>
  `${el.name} ${el.id} ${el instanceof HTMLInputElement ? el.placeholder : ""} ${el.getAttribute("aria-label") ?? ""}`.toLowerCase();

const valOf = (el: Field): string => el.value.trim();

export function parseExpiry(raw: string): { month: string; year: string } {
  // <input type=month> gives YYYY-MM.
  const iso = raw.match(/^(\d{4})-(\d{2})$/);
  if (iso) return parseExpiry(`${iso[2]}/${iso[1]}`);
  const m = raw.match(/^(\d{1,2})\s*[/\-.\s]\s*(\d{2,4})$/);
  if (!m) return { month: "", year: "" };
  const mo = Number(m[1]);
  const yr = m[2] ?? "";
  if (mo < 1 || mo > 12) return { month: "", year: "" };
  return { month: String(mo), year: yr.length === 2 ? `20${yr}` : yr };
}

const NON_TEXT_INPUTS = new Set(["hidden", "checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"]);

/** Skips checkboxes, radios, buttons, file pickers, etc. whose `.value` is `"on"` or a label rather than user text. */
export const isCapturableField = (el: Field, allowPassword: boolean): boolean => {
  if (!(el instanceof HTMLInputElement)) return true;
  if (NON_TEXT_INPUTS.has(el.type)) return false;
  return allowPassword || el.type !== "password";
};

function visibleFields(form: HTMLFormElement | null | undefined, allowPassword: boolean): Field[] {
  const styles = new Map<Element, CSSStyleDeclaration>();
  return deepFields().filter((el) => isCapturableField(el, allowPassword) && isElementVisible(el, styles) && (!form || el.form === form));
}

function normalizeYear(raw: string): string {
  const d = raw.replace(/\D/g, "");
  if (d.length === 2) return `20${d}`;
  return d.length === 4 ? d : "";
}

function normalizeMonth(raw: string): string {
  const n = Number(raw.replace(/\D/g, ""));
  return n >= 1 && n <= 12 ? String(n) : "";
}

/** Reads a valid Luhn credit card from visible inputs/selects in the submitted form, or null. */
export function readSubmittedCard(form?: HTMLFormElement | null): CapturedCard | null {
  const fields = visibleFields(form, true);
  const numField = fields.find((f) => {
    if (!(f instanceof HTMLInputElement)) return false;
    const ac = acTokens(f);
    return (ac.includes("cc-number") || CC_NUM_RE.test(metaOf(f))) && luhnValid(valOf(f));
  });
  if (!numField) return null;
  const out: CapturedCard = { cardholderName: "", number: valOf(numField).replace(/[\s-]/g, ""), expMonth: "", expYear: "", code: "" };
  for (const f of fields) {
    if (f === numField) continue;
    const v = valOf(f);
    if (!v) continue;
    applyCardField(out, f, v);
  }
  return out;
}

const fieldMatches = (ac: string[], meta: string, token: string, re: RegExp) => ac.includes(token) || re.test(meta);

const CARD_SETTERS: [keyof CapturedCard, string, RegExp, (v: string) => string][] = [
  ["cardholderName", "cc-name", CC_NAME_RE, (v) => v.slice(0, 128)],
  ["code", "cc-csc", CC_CSC_RE, (v) => (/^\d{3,4}$/.test(v) ? v : "")],
  ["expMonth", "cc-exp-month", CC_MONTH_RE, normalizeMonth],
  ["expYear", "cc-exp-year", CC_YEAR_RE, normalizeYear],
];

function applyCardField(out: CapturedCard, f: Field, v: string): void {
  const ac = acTokens(f);
  const meta = metaOf(f);
  // An exact autocomplete token decides alone (cc-exp included); only a field without one goes by its name and id.
  const byToken = CARD_SETTERS.find(([, token]) => ac.includes(token));
  const hit = byToken ?? (ac.includes("cc-exp") ? undefined : CARD_SETTERS.find(([key, , re]) => !out[key] && re.test(meta)));
  if (hit) {
    if (!out[hit[0]]) out[hit[0]] = hit[3](v);
    return;
  }
  if ((!out.expMonth || !out.expYear) && fieldMatches(ac, meta, "cc-exp", CC_EXP_RE)) {
    const parsed = parseExpiry(v);
    out.expMonth ||= parsed.month;
    out.expYear ||= parsed.year;
  }
}

const ID_MAP: [keyof CapturedIdentity, string[], RegExp][] = [
  ["firstName", ["given-name"], /first.?name|given.?name|\bad[iı]n[iı]z\b/i],
  ["lastName", ["family-name"], /last.?name|family.?name|surname|soyad/i],
  ["email", ["email"], /\be-?mail\b|e-?posta/i],
  ["phone", ["tel", "tel-national"], /\b(phone|tel|mobile|telefon)\b/i],
  ["company", ["organization"], /company|organization|[sş]irket/i],
  ["address1", ["address-line1", "street-address"], /address.?1|street.?addr|adres/i],
  ["address2", ["address-line2"], /address.?2|(?<![a-z])apt|apt(?![a-z])|suite|daire/i],
  ["city", ["address-level2"], /\b(city|town|[sş]ehir|il[cç]e)\b/i],
  ["state", ["address-level1"], /\b(state|province|region|eyalet|\bil\b)\b/i],
  ["postalCode", ["postal-code"], /postal|zip.?code|posta.?kodu/i],
  ["country", ["country", "country-name"], /\b(country|[uü]lke)\b/i],
];

function applyIdentityField(out: CapturedIdentity, f: Field, v: string): void {
  // The input type counts as a token: an `<input type=email>` labelled "E-posta adresi" is no street address.
  const ac = [...acTokens(f), f instanceof HTMLInputElement ? f.type : ""];
  const meta = metaOf(f);
  if (!out.firstName && !out.lastName && ac.includes("name")) {
    const parts = v.split(/\s+/);
    out.firstName = parts[0] ?? "";
    out.lastName = parts.slice(1).join(" ");
    return;
  }
  // An exact autocomplete token decides alone; only a field without one goes by its name, id and labels.
  const hit = ID_MAP.find(([, tokens]) => tokens.some((t) => ac.includes(t))) ?? ID_MAP.find(([key, , re]) => !out[key] && re.test(meta));
  if (hit && !out[hit[0]]) out[hit[0]] = v;
}

/** Pure helper to cap and classify a single identity key/value pair (also used in tests). */
export function capIdentityPayload(id: CapturedIdentity): CapturedIdentity {
  return {
    firstName: id.firstName.slice(0, 128), lastName: id.lastName.slice(0, 128),
    email: id.email.slice(0, 200), phone: id.phone.slice(0, 64), company: id.company.slice(0, 200),
    address1: id.address1.slice(0, 200), address2: id.address2.slice(0, 200),
    city: id.city.slice(0, 128), state: id.state.slice(0, 128),
    postalCode: id.postalCode.slice(0, 32), country: id.country.slice(0, 128),
  };
}

/** Reads an address/identity form when at least 3 distinct fields (including an address or postal code) are filled. */
export function readSubmittedIdentity(form?: HTMLFormElement | null): CapturedIdentity | null {
  const fields = visibleFields(form, false);
  const out: CapturedIdentity = {
    firstName: "", lastName: "", email: "", phone: "", company: "",
    address1: "", address2: "", city: "", state: "", postalCode: "", country: "",
  };
  for (const f of fields) {
    const v = valOf(f);
    if (v && v.length <= 200) applyIdentityField(out, f, v);
  }
  const filledCount = Object.values(out).filter(Boolean).length;
  const hasAddress = Boolean(out.address1 || out.postalCode);
  return filledCount >= 3 && hasAddress ? capIdentityPayload(out) : null;
}

/** Pure button-label classifier: rejects toggles/cancel buttons, accepts submit labels. */
export const isSubmitLabel = (label: string): boolean => !NON_SUBMIT_RE.test(label) && SUBMIT_BTN_RE.test(label.toLowerCase().replace(/\u0307/g, ""));

const SUBMIT_BTN_RE = /log.?in|sign.?(in|up)|regist|create|continue|next|submit|verify|auth|save|pay|checkout|order|giri[sş]|kay[iı]t|devam|onayla|g[oö]nder|[oö]de/;

function sharesContainer(btn: Element, input: HTMLInputElement): boolean {
  if (input.form) return btn.closest("form") === input.form;
  let anc = input.parentElement;
  for (let i = 0; i < 6 && anc && anc !== document.body; i++, anc = anc.parentElement) if (anc.contains(btn)) return true;
  return false;
}

function isSpaSubmitCandidate(btn: Element, typedPass: { el: HTMLInputElement; at: number } | undefined): boolean {
  if (!typedPass || Date.now() - typedPass.at >= 60_000) return false;
  if (!typedPass.el.isConnected || !typedPass.el.value) return false;
  const label = [btn.textContent, btn.getAttribute("aria-label"), btn.getAttribute("title")].filter(Boolean).join(" ");
  return !NON_SUBMIT_RE.test(label) && sharesContainer(btn, typedPass.el);
}

const isNativeControl = (b: Element): b is HTMLButtonElement | HTMLInputElement =>
  b instanceof HTMLButtonElement || b instanceof HTMLInputElement;

/** Returns `{ form }` when a clicked element looks like a submit trigger, or undefined otherwise. */
export function clickedSubmitForm(el: Element, typedPass: { el: HTMLInputElement; at: number } | undefined): { form: HTMLFormElement | null } | undefined {
  const b = el.closest("button,input[type=submit],[role=button]");
  if (!b) return undefined;
  const ctrl = isNativeControl(b) ? b : undefined;
  const matched = ctrl?.type === "submit" || isSubmitLabel(b.textContent || ctrl?.value || "") || isSpaSubmitCandidate(b, typedPass);
  return matched ? { form: ctrl?.form ?? b.closest("form") } : undefined;
}

/** Captures a submitted card or identity payload when no login was submitted. */
export function readSubmittedForm(form?: HTMLFormElement | null): Record<string, unknown> | undefined {
  const card = readSubmittedCard(form);
  if (card) return { type: "cardSubmitted", ...card };
  const ident = readSubmittedIdentity(form);
  return ident ? { type: "identitySubmitted", ...ident } : undefined;
}

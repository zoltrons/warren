// Pure fill planning: login/form mapping, custom fields, card formats, and autosubmit ranking.
import type { ButtonDetails, CollectedPageDetails, FieldDetails, FieldKind } from "../shared/messages.ts";
import type { ExecuteFill, ValueFormat } from "./types.ts";
import { AC_TOKENS, DOC_RULES, effectiveAutocompleteToken, fieldHint, FORM_RULES, hasAutocomplete, isBlockedFormKey, isFillable, isPassword, isRealPassword, normalizeText, RE, sharesBlock } from "./clues.ts";
import { isStandaloneOtp } from "./otp.ts";
import { analyzePage, resolvePage, sameScope as sameLoginScope, type ScoredField } from "./classify.ts";
import { compileSafeRegex, type RegexBudget, type SafeRegex } from "./safe-regex.ts";

export type FillIntent =
  /** `generated`: a password just made, for the new-password boxes where the form has them. */
  | { kind: "login"; onlyEmpty?: boolean; passwordOnly?: boolean; generated?: boolean; hasTotp?: boolean; autosubmit?: boolean; customFields?: readonly string[] }
  | { kind: "form"; keys: readonly string[]; customFields?: readonly string[] };

export interface FillOp { fieldId: number; source: string; format?: ValueFormat; slice?: readonly [number, number] }
export interface FillPlan { ops: FillOp[]; submit?: ExecuteFill["submit"] }
export interface ChangePasswordPlan { formId?: number; blockPath: readonly number[]; newOps: FillOp[]; currentOps: FillOp[]; hasCurrent: boolean }
export type ChangePasswordMatch = { kind: "none" } | { kind: "ambiguous" } | { kind: "match"; plan: ChangePasswordPlan };

const RE_SUBMIT = /log.?in|log.?on|sign.?in|giri[sş]|continue|devam|submit|next/;
const RE_NEVER = /sign.?up|regist|create|forgot|reset|cancel|back|delete|remove|deactivat|close|unsubscrib|sil|kald[iı]r|google|apple|facebook|microsoft|github|sso|passkey|show|hide|kay[iı]t|unut|iptal|göster/;
const CARD_TYPES = new Set(["text", "tel", "number", "password", ""]);
const NOT_CUSTOM_TYPES = new Set(["file", "submit", "button", "reset", "image", "search"]);
const SEARCH_WORDS = new Set(["search", "query", "find", "go"]);

const belongsWith = (b: ButtonDetails, field: FieldDetails): boolean =>
  field.formId !== undefined ? b.formId === field.formId : b.formId === undefined && sharesBlock(b.blockPath, field.blockPath);

function bestSubmitButton(buttons: readonly ButtonDetails[], password: FieldDetails): ButtonDetails | undefined {
  let best: ButtonDetails | undefined;
  let top = 0;
  for (const b of buttons) {
    if (b.isHidden || !belongsWith(b, password)) continue;
    const text = normalizeText(b.text ?? "");
    if (RE_NEVER.test(text)) continue;
    const score = (b.isSubmit ? 2 : 0) + (RE_SUBMIT.test(text) ? 3 : 0);
    if (score > top) [top, best] = [score, b];
  }
  return best;
}

const refusesEnter = (buttons: readonly ButtonDetails[], password: FieldDetails): boolean =>
  buttons.some((b) => !b.isHidden && b.isSubmit === true && belongsWith(b, password) && RE_NEVER.test(normalizeText(b.text ?? "")));

/** "MM / YY", "AA / YY", "MM / JJ", "•• / ••": a two-digit year, which with its spaces is as long as "MM/YYYY". */
const TWO_DIGIT_YEAR = /(?<![\p{L}\d•])[\p{L}\d•]{2}\s*[/-]\s*[\p{L}\d•]{2}(?![\p{L}\d•])/u;

function cardExpFormat(max: number, shape: string): ValueFormat | undefined {
  if (max === 4 || shape.includes("mmyy")) return "expCompact";
  if (shape.includes("yyyy") || (max === 7 && !TWO_DIGIT_YEAR.test(shape))) return "expLong";
  return undefined;
}

const isShortYear = (max: number, shape: string): boolean => max === 2 || (shape.includes("yy") && !shape.includes("yyyy"));

function cardFormatFor(key: string, f: FieldDetails): ValueFormat | undefined {
  if (!CARD_TYPES.has(f.type)) return undefined;
  const max = f.maxLength ?? 0;
  const shape = `${f.placeholder ?? ""} ${f.title ?? ""}`.toLowerCase();
  if (key === "cc-number") return max >= 12 && max < 25 ? "digits" : undefined;
  if (key === "cc-exp") return cardExpFormat(max, shape);
  if (key === "cc-exp-year") return isShortYear(max, shape) ? "yearShort" : undefined;
  return undefined;
}

type Compare = { kind: "text"; text: string } | { kind: "csv"; list: string[] } | { kind: "regex"; re: SafeRegex | null };
type Prop = "id" | "name" | "label" | "placeholder";
const ALL_PROPS: readonly Prop[] = ["id", "name", "label", "placeholder"];

function parseCompare(raw: string): Compare {
  const lower = raw.toLowerCase();
  if (lower.startsWith("regex=")) return { kind: "regex", re: compileSafeRegex(raw.slice(6)) };
  if (lower.startsWith("csv=")) return { kind: "csv", list: normalizeText(raw.slice(4)).split(",").map((s) => s.trim()) };
  return { kind: "text", text: normalizeText(raw) };
}

const MAX_REGEX_WORK = 250_000;

function matchesCompare(cmp: Compare, raw: string | undefined, budget: RegexBudget): boolean {
  const val = raw?.trim().replaceAll(/[\r\n]/g, "") ?? "";
  if (!val) return false;
  switch (cmp.kind) {
    case "text": return normalizeText(val) === cmp.text;
    case "csv": return cmp.list.includes(normalizeText(val));
    case "regex": return cmp.re?.test(val, budget) ?? false;
  }
}

function matchesProp(f: FieldDetails, prop: Prop, cmp: Compare, budget: RegexBudget): boolean {
  switch (prop) {
    case "id": return matchesCompare(cmp, f.htmlId, budget);
    case "name": return matchesCompare(cmp, f.htmlName, budget);
    case "placeholder": return matchesCompare(cmp, f.placeholder, budget);
    case "label": return [f.labelBefore, f.labelAfter, f.label, f.labelAria].some((l) => matchesCompare(cmp, l, budget));
  }
}

function parseCustomRule(raw: string): { narrowed?: { prop: Prop; cmp: Compare }; whole: Compare } {
  const lower = raw.toLowerCase();
  const prefixes: readonly (readonly [string, Prop])[] = [["id=", "id"], ["name=", "name"], ["label=", "label"], ["placeholder=", "placeholder"]];
  const hit = prefixes.find(([p]) => lower.startsWith(p));
  return {
    ...(hit ? { narrowed: { prop: hit[1], cmp: parseCompare(raw.slice(hit[0].length)) } } : {}),
    whole: parseCompare(raw),
  };
}

const isSearchBox = (f: FieldDetails): boolean =>
  [f.type, f.htmlName, f.htmlId, f.placeholder].some((v) =>
    (v ?? "").replaceAll(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).some((w) => SEARCH_WORDS.has(w)),
  );

function matchCustomFields(page: CollectedPageDetails, names: readonly string[]): [number, number][] {
  const rules = names.map((n) => (n.trim() ? parseCustomRule(n.trim()) : undefined));
  if (rules.every((r) => r === undefined)) return [];
  const budget: RegexBudget = { remaining: MAX_REGEX_WORK };
  const out: [number, number][] = [];
  for (const f of page.fields) {
    if (!isFillable(f) || NOT_CUSTOM_TYPES.has(f.type) || isSearchBox(f)) continue;
    const idx = rules.findIndex((r) =>
      r !== undefined && ((r.narrowed !== undefined && matchesProp(f, r.narrowed.prop, r.narrowed.cmp, budget)) || ALL_PROPS.some((p) => matchesProp(f, p, r.whole, budget))),
    );
    if (idx >= 0) out.push([f.fieldId, idx]);
  }
  return out;
}

function loginSubmit(page: CollectedPageDetails, pass: ScoredField | undefined, enabled: boolean): ExecuteFill["submit"] {
  if (!pass || !enabled) return undefined;
  const peers = page.fields.filter((f) => !f.isHidden && sameLoginScope(f, pass.details) && isRealPassword(f));
  if (peers.length !== 1) return undefined;
  const btn = bestSubmitButton(page.buttons, pass.details);
  if (btn) return { kind: "click", fieldId: btn.fieldId, passwordFieldId: pass.details.fieldId };
  if (!page.buttonsTruncated && !refusesEnter(page.buttons, pass.details)) return { kind: "enter", fieldId: pass.details.fieldId };
  return undefined;
}

function buildLoginOps(
  state: ReturnType<typeof resolvePage>,
  pass: ScoredField | undefined,
  onlyEmpty: boolean,
): FillOp[] {
  const ops: FillOp[] = [];
  const user = state.choice.username !== undefined ? state.fields[state.choice.username] : undefined;
  if (user && !(onlyEmpty && hasAutocomplete(user.details, "new-password"))) ops.push({ fieldId: user.details.fieldId, source: "username" });
  if (pass) {
    ops.push({ fieldId: pass.details.fieldId, source: "password" });
    const confirm = !onlyEmpty && state.choice.confirm !== undefined ? state.fields[state.choice.confirm] : undefined;
    if (confirm) ops.push({ fieldId: confirm.details.fieldId, source: "password" });
  }
  return ops;
}

const skipPageLoad = (state: ReturnType<typeof resolvePage>, pass: ScoredField | undefined): boolean =>
  !pass || pass.kind === "new" || state.forms.get(pass.details.formId) === "Registration";

function planCode(otp: ScoredField, available = false): FillPlan | undefined {
  const cells = otp.segments ?? [otp.details];
  return available ? { ops: cells.map(({ fieldId }) => ({ fieldId, source: "totp" })) } : undefined;
}

function collectNewPasswords(fields: ScoredField[], ids: Set<number>): void {
  for (const f of fields) {
    if (f.kind === "new" || hasAutocomplete(f.details, "new-password")) ids.add(f.details.fieldId);
  }
}

function planLogin(
  page: CollectedPageDetails,
  intent: Extract<FillIntent, { kind: "login" }>,
  newPasswords: Set<number>,
): FillPlan | undefined {
  const onlyEmpty = Boolean(intent.onlyEmpty);
  const state = resolvePage(page, { onlyEmpty, passwordOnly: Boolean(intent.passwordOnly), generated: Boolean(intent.generated) });
  if (!onlyEmpty) {
    const otp = state.fields.find((f) => f.details.isActive && isFillable(f.details) && isStandaloneOtp(state, f));
    if (otp) return planCode(otp, intent.hasTotp);
  }
  if (onlyEmpty) collectNewPasswords(state.fields, newPasswords);
  const pass = state.choice.password !== undefined ? state.fields[state.choice.password] : undefined;
  if (onlyEmpty && skipPageLoad(state, pass)) return { ops: [] };
  const ops = buildLoginOps(state, pass, onlyEmpty);
  if (onlyEmpty || skipPageLoad(state, pass)) return { ops };
  const submit = loginSubmit(page, pass, Boolean(intent.autosubmit));
  return submit ? { ops, submit } : { ops };
}

function hintedKey(hint: string, keys: Set<string>): string | undefined {
  // A second line the item does not have stays empty: the rules after it would type the whole address again.
  const key = (
    FORM_RULES.find(([t, re]) => (keys.has(t) || t === "address-line2") && re.test(hint) && !isBlockedFormKey(t, hint)) ??
    DOC_RULES.find(([t, re]) => keys.has(t) && re.test(hint))
  )?.[0];
  return key && keys.has(key) ? key : undefined;
}

function formKey(f: FieldDetails, keys: Set<string>): string | undefined {
  const ac = effectiveAutocompleteToken(f) ?? "";
  if (f.type === "email" || f.inputMode === "email" || ac === "email") return keys.has("email") ? "email" : undefined;
  if (AC_TOKENS.has(ac)) return keys.has(ac) ? ac : undefined;
  return hintedKey(fieldHint(f), keys);
}

const isCardSegment = (f: FieldDetails | undefined, anchor?: FieldDetails): f is FieldDetails =>
  f !== undefined && CARD_TYPES.has(f.type) && (f.maxLength ?? 0) >= 3 && (f.maxLength ?? 0) <= 6 && (!anchor || sameLoginScope(f, anchor));

function cardSegmentAt(ops: readonly FillOp[], i: number, byId: ReadonlyMap<number, FieldDetails>, anchor?: FieldDetails): FieldDetails | undefined {
  const op = ops[i];
  if (op?.source !== "cc-number") return undefined;
  const f = byId.get(op.fieldId);
  return isCardSegment(f, anchor) ? f : undefined;
}

function sliceCardRun(ops: FillOp[], start: number, end: number, byId: ReadonlyMap<number, FieldDetails>): void {
  const total = ops.slice(start, end).reduce((n, o) => n + (byId.get(o.fieldId)?.maxLength ?? 0), 0);
  if (end - start < 3 || end - start > 4 || total < 15 || total > 19) return;
  for (let j = start, offset = 0; j < end; j++) {
    const op = ops[j];
    const len = op ? (byId.get(op.fieldId)?.maxLength ?? 0) : 0;
    if (!op) continue;
    [op.slice, offset] = [[offset, offset + len], offset + len];
    delete op.format;
  }
}

/** Four 4-digit boxes (or Amex 4-6-5) in one scope share a single card number by digit slices. */
function applySplitCardNumber(ops: FillOp[], byId: ReadonlyMap<number, FieldDetails>): void {
  for (let i = 0; i < ops.length; ) {
    const first = cardSegmentAt(ops, i, byId);
    if (!first) { i++; continue; }
    let end = i + 1;
    while (end < ops.length && cardSegmentAt(ops, end, byId, first)) end++;
    sliceCardRun(ops, i, end, byId);
    i = end;
  }
}

const isCombinedExp = (f: FieldDetails): boolean =>
  effectiveAutocompleteToken(f) === "cc-exp" || RE.combinedExp.test(fieldHint(f));

const splitExpField = (op: FillOp | undefined, byId: ReadonlyMap<number, FieldDetails>): FieldDetails | undefined => {
  const f = op?.source === "cc-exp" ? byId.get(op.fieldId) : undefined;
  return f && !isCombinedExp(f) ? f : undefined;
};

const isSplitExpiryPair = (a: FillOp | undefined, b: FillOp | undefined, byId: ReadonlyMap<number, FieldDetails>, order: ReadonlyMap<number, number>): [FieldDetails, FieldDetails] | undefined => {
  const [fa, fb] = [splitExpField(a, byId), splitExpField(b, byId)];
  if (!fa || !fb || !sameLoginScope(fa, fb)) return undefined;
  return (order.get(fb.fieldId) ?? -1) === (order.get(fa.fieldId) ?? -2) + 1 ? [fa, fb] : undefined;
};

/** Two adjacent expiry boxes in one scope without explicit `autocomplete="cc-exp"` or `MM/YY` are month then year. */
function applySplitCardExpiry(ops: FillOp[], byId: ReadonlyMap<number, FieldDetails>, order: ReadonlyMap<number, number>, keys: Set<string>): void {
  if (!keys.has("cc-exp-month") || !keys.has("cc-exp-year")) return;
  for (let i = 0; i + 1 < ops.length; i++) {
    const [a, b] = [ops[i], ops[i + 1]];
    const pair = isSplitExpiryPair(a, b, byId, order);
    if (!pair || !a || !b) continue;
    [a.source, b.source] = ["cc-exp-month", "cc-exp-year"];
    delete a.format;
    const yf = cardFormatFor("cc-exp-year", pair[1]);
    if (yf) b.format = yf; else delete b.format;
    i++;
  }
}

const isBareDatePart = (key: string, f: FieldDetails): boolean =>
  (key === "cc-exp-month" || key === "cc-exp-year") && !effectiveAutocompleteToken(f)?.startsWith("cc-") && !/exp|card|kart|skt|son.?kullanma/.test(fieldHint(f));

const startsUsBirthday = (f: FieldDetails, next: FieldDetails | undefined, key: string, keySet: Set<string>): boolean =>
  key === "cc-exp-month" && isBareDatePart(key, f) && next !== undefined && sameLoginScope(f, next) && !formKey(next, keySet) && RE.dayField.test(fieldHint(next));

function toFormOp(f: FieldDetails, rawKey: string, keySet: Set<string>): FillOp | undefined {
  let key = rawKey;
  if (f.type === "textarea" && key !== "doc-ssh-public") {
    if (!key.startsWith("street-address") && !key.startsWith("address-line")) return undefined;
    if (keySet.has("street-address")) key = "street-address";
  }
  // A one-line box drops line breaks: "12 Main St" and "Apt 4" would run together.
  const format = key === "street-address" && f.type !== "textarea" ? "oneLine" : cardFormatFor(key, f);
  return format ? { fieldId: f.fieldId, source: key, format } : { fieldId: f.fieldId, source: key };
}

function planForm(page: CollectedPageDetails, keys: readonly string[]): FillPlan {
  const keySet = new Set(keys);
  const ops: FillOp[] = [];
  const fillable = page.fields.filter(isFillable);
  let birthdayRun: FieldDetails | undefined;
  for (let i = 0; i < fillable.length; i++) {
    const f = fillable[i];
    if (!f) continue;
    const key = formKey(f, keySet);
    if (!key) { birthdayRun = RE.dayField.test(fieldHint(f)) ? f : undefined; continue; }
    if ((birthdayRun && sameLoginScope(f, birthdayRun) && isBareDatePart(key, f)) || startsUsBirthday(f, fillable[i + 1], key, keySet)) {
      birthdayRun = f;
      continue;
    }
    birthdayRun = undefined;
    const op = toFormOp(f, key, keySet);
    if (op) ops.push(op);
  }
  const byId = new Map(fillable.map((f) => [f.fieldId, f]));
  const order = new Map(fillable.map((f, idx) => [f.fieldId, idx]));
  applySplitCardNumber(ops, byId);
  applySplitCardExpiry(ops, byId, order, keySet);
  return { ops };
}

export interface InlineTarget { frameId: number; fieldId: number; formId?: number; kind: FieldKind; signup: boolean; autofillType?: string }

/** The menu analyzed one form. Revalidate its anchor before planning against a fresh collection. */
export function inlineScope(page: CollectedPageDetails, target: InlineTarget): CollectedPageDetails | undefined {
  const active = page.fields.find((f) => f.isActive);
  if (!active || !isFillable(active) || active.fieldId !== target.fieldId || active.formId !== target.formId) return undefined;
  const peers = page.fields.filter((f) => f === active || sameLoginScope(f, active));
  const useFormless = active.formId === undefined && peers.length === 1;
  const fields = useFormless ? page.fields.filter((f) => f.formId === undefined) : peers;
  const buttons = useFormless ? page.buttons.filter((b) => b.formId === undefined) : page.buttons.filter((b) => belongsWith(b, active));
  const scoped = { ...page, fields, buttons, forms: page.forms.filter((f) => f.formId === active.formId) };
  const field = analyzePage(scoped).fields.find((f) => f.fieldId === active.fieldId);
  if (field?.menu !== target.kind || Boolean(field.signup) !== target.signup) return undefined;
  if ((field.designation.autofillType === "OneTimeCode") !== (target.autofillType === "OneTimeCode")) return undefined;
  return scoped;
}

function loginAnchor(page: CollectedPageDetails, plan: FillPlan): FieldDetails | undefined {
  const op = plan.ops.find((o) => o.source === "password") ?? plan.ops[0];
  return op && page.fields.find((f) => f.fieldId === op.fieldId);
}

export function planFill(page: CollectedPageDetails, intent: FillIntent): FillPlan {
  const newPasswords = new Set<number>();
  const plan = intent.kind === "login" ? planLogin(page, intent, newPasswords) : planForm(page, intent.keys);
  if (!plan) return { ops: [] };
  if (plan.ops.some((op) => op.source === "totp")) return plan;
  const pageLoad = intent.kind === "login" && Boolean(intent.onlyEmpty);
  const onlyWithLogin = intent.kind === "login" && (pageLoad || intent.passwordOnly);
  if (onlyWithLogin && plan.ops.length === 0) return plan;
  const loginField = intent.kind === "login" ? loginAnchor(page, plan) : undefined;
  const custom = matchCustomFields(page, intent.customFields ?? []).filter(([id]) => {
    if (!loginField) return true;
    const f = page.fields.find((x) => x.fieldId === id);
    return f !== undefined && sameLoginScope(f, loginField) && !newPasswords.has(id);
  });
  const customIds = new Set(custom.map(([id]) => id));
  const customOps: FillOp[] = custom.map(([fieldId, i]) => ({ fieldId, source: `custom:${i}` }));
  return { ...plan, ops: [...customOps, ...plan.ops.filter((o) => !customIds.has(o.fieldId))] };
}

const ACCOUNT_INPUT_TYPES = new Set(["text", "email", "tel", ""]);

function addBlockField(
  byBlock: Map<number, FieldDetails[]>,
  groups: { formId?: number; fields: FieldDetails[] }[],
  f: FieldDetails,
): void {
  const list = f.blockPath.map((id) => byBlock.get(id)).find(Boolean) ?? [];
  if (!list.length) groups.push({ fields: list });
  list.push(f);
  for (const id of f.blockPath) if (!byBlock.has(id)) byBlock.set(id, list);
}

function changeGroups(fields: readonly FieldDetails[]): { formId?: number; fields: FieldDetails[] }[] {
  const byForm = new Map<number, FieldDetails[]>();
  const byBlock = new Map<number, FieldDetails[]>();
  const groups: { formId?: number; fields: FieldDetails[] }[] = [];
  const flat: FieldDetails[] = [];
  for (const f of fields) {
    if (f.formId !== undefined) {
      const list = byForm.get(f.formId) ?? [];
      if (!list.length) {
        byForm.set(f.formId, list);
        groups.push({ formId: f.formId, fields: list });
      }
      list.push(f);
    } else if (!f.blockPath.length) {
      flat.push(f);
    } else {
      addBlockField(byBlock, groups, f);
    }
  }
  if (flat.length) groups.push({ fields: flat });
  return groups;
}

function isAccountBox(f: FieldDetails): boolean {
  const ac = effectiveAutocompleteToken(f);
  if (ac === "username" || ac === "email" || f.type === "email" || f.inputMode === "email") return true;
  return ACCOUNT_INPUT_TYPES.has(f.type) && !isPassword(f) && RE.user.test(fieldHint(f));
}

function looksLikeSignup(
  page: CollectedPageDetails,
  formId: number | undefined,
  anchor: FieldDetails,
  fillable: readonly FieldDetails[],
): boolean {
  if (fillable.some(isAccountBox)) return true;
  const formText = formId !== undefined ? (page.forms.find((x) => x.formId === formId)?.text ?? "") : "";
  const buttonText = page.buttons.filter((b) => !b.isHidden && belongsWith(b, anchor)).map((b) => b.text ?? "").join(" ");
  const text = normalizeText(`${formText} ${buttonText}`);
  return (RE.signupAttrs.test(text) || RE.signupText.test(text)) && !RE.resetText.test(text);
}

function changeNewFields(fillable: readonly FieldDetails[]): FieldDetails[] | "ambiguous" {
  const explicit = fillable.filter((f) => effectiveAutocompleteToken(f) === "new-password");
  if (!explicit.length) return [];
  if (explicit.length > 2) return "ambiguous";
  if (explicit.length === 2) return explicit;
  const first = explicit[0];
  const start = first ? fillable.indexOf(first) + 1 : fillable.length;
  const confirm = fillable.slice(start).filter((f) =>
    isRealPassword(f) && effectiveAutocompleteToken(f) !== "current-password" && RE.confirm.test(fieldHint(f)),
  );
  if (confirm.length > 1) return "ambiguous";
  return confirm[0] ? [...explicit, confirm[0]] : explicit;
}

function planChangeGroup(
  page: CollectedPageDetails,
  group: { formId?: number; fields: FieldDetails[] },
): ChangePasswordPlan | "ambiguous" | undefined {
  const fillable = group.fields.filter(isFillable);
  const newFields = changeNewFields(fillable);
  if (newFields === "ambiguous") return "ambiguous";
  const anchor = newFields[0];
  if (!anchor) return undefined;
  const currentFields = fillable.filter((f) => effectiveAutocompleteToken(f) === "current-password");
  if (currentFields.length > 1) return "ambiguous";
  if (!currentFields.length && looksLikeSignup(page, group.formId, anchor, fillable)) return undefined;
  return {
    ...(group.formId !== undefined ? { formId: group.formId } : {}),
    blockPath: anchor.blockPath,
    newOps: newFields.map((f) => ({ fieldId: f.fieldId, source: "new-password" })),
    currentOps: currentFields.map((f) => ({ fieldId: f.fieldId, source: "current-password" })),
    hasCurrent: currentFields.length === 1,
  };
}

/** Picks one unambiguous change-password form in a frame, keeping new, confirm and current fields in that form. */
export function planChangePassword(page: CollectedPageDetails): ChangePasswordMatch {
  const candidates: ChangePasswordPlan[] = [];
  for (const group of changeGroups(page.fields)) {
    const hit = planChangeGroup(page, group);
    if (hit === "ambiguous") return { kind: "ambiguous" };
    if (hit) candidates.push(hit);
  }
  if (!candidates.length) return { kind: "none" };
  const [only] = candidates;
  if (candidates.length === 1 && only) return { kind: "match", plan: only };
  const withCurrent = candidates.filter((c) => c.hasCurrent);
  const [best] = withCurrent;
  return withCurrent.length === 1 && best ? { kind: "match", plan: best } : { kind: "ambiguous" };
}

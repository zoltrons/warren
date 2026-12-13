// The bridge to the autofill engine (src/autofill/classify.ts + plan.ts) and to the page.
// The engine decides, from what the frame reports, which field takes which value; it only ever sees names, never values.
import { type AnalyzedField, analyzePage } from "../autofill/classify.ts";
import { type InlineTarget, inlineScope, type FillIntent, type FillPlan, planFill } from "../autofill/plan.ts";
import type { ExecuteFill, FillResult, PageLogin } from "../autofill/types.ts";
import type { PageApi } from "../autofill/page.ts";
import { asObject } from "../shared/validate.ts";
import { coreCall } from "./core.ts";
import { assertEpoch } from "./lock.ts";
import { type CollectedPageDetails, type FieldKind, parsePageDetails } from "../shared/messages.ts";
import type { PasswordConstraints } from "../shared/password-rules.ts";
import { type TextRules, textRules } from "../shared/password-text.ts";

/** What the focused field of `details` is. Anything the engine cannot make sense of gets no menu. */
export async function analyzeFocus(
  details: CollectedPageDetails,
): Promise<{ kind?: FieldKind; signup: boolean; autofillType?: string; password?: PasswordConstraints }> {
  const active = details.fields.find((f) => f.isActive);
  if (active === undefined) return { signup: false };
  const result = analyzePage(details);
  const field = result.fields.find((f) => f.fieldId === active.fieldId);
  return {
    kind: field?.menu,
    signup: !!field?.signup,
    autofillType: field?.designation.autofillType,
    password: passwordConstraints(details, result.fields, active.formId, active.blockPath),
  };
}

type PageField = CollectedPageDetails["fields"][number];

// Length limits validation libraries keep in data attributes, the same on every site: jQuery Validate
// (`data-rule-minlength`) and ASP.NET's unobtrusive validation (`data-val-length-min`, `data-val-minlength-min`).
const DATA_MIN = ["ruleMinlength", "valLengthMin", "valMinlengthMin"];
const DATA_MAX = ["ruleMaxlength", "valLengthMax", "valMaxlengthMax"];

const dataLimit = (f: PageField, keys: readonly string[]): number | undefined => {
  const raw = keys.map((k) => f.dataAttributes[k]).find((v) => v !== undefined && /^\s*\d{1,3}\s*$/.test(v));
  return raw === undefined ? undefined : Number(raw);
};

/** A box a password is typed in; not a one-time code or a card code drawn as one. */
const isPasswordBox = (f: PageField, ty: string | undefined): boolean =>
  (f.type === "password" || f.isMasked === true || ty === "NewPassword") && ty !== "OneTimeCode" && ty !== "CcCsc";

/**
 * What a page states about its passwords in words: the boxes' own labels, hints and validation messages, then their
 * form's text. The form's text may be about another field ("the username is letters and digits only"), so only the
 * boxes' own words may switch special characters off.
 */
function wordRules(details: CollectedPageDetails, fields: readonly PageField[], formId: number | undefined): TextRules {
  const own = fields.flatMap((f) => [f.placeholder, f.title, f.label, f.labelAria, f.labelData, f.labelBefore, f.labelAfter, ...Object.values(f.dataAttributes)])
    .filter((s): s is string => Boolean(s));
  const form = formId !== undefined ? details.forms.find((x) => x.formId === formId)?.text : undefined;
  const all = textRules(form ? [...own, form] : own);
  if (all.special !== "refused") return all;
  const { special: _refused, ...rest } = all;
  const fromOwn = textRules(own).special;
  return fromOwn ? { ...rest, special: fromOwn } : rest;
}

/**
 * What the password fields of the focused field's form (or formless block) accept: what "Use a strong password"
 * generates for. Limits come from every password box of a form that asks for a new one: a sign-up's first box often
 * reads as the current password (no "new" in its name) and holds the only minlength/maxlength. Not from a one-time
 * code or PIN box drawn as a password field, which would cap the length.
 */
function passwordConstraints(
  details: CollectedPageDetails,
  analyzed: AnalyzedField[],
  formId: number | undefined,
  blockPath: number[] = [],
): PasswordConstraints | undefined {
  const types = new Map(analyzed.map((f) => [f.fieldId, f.designation.autofillType]));
  const sameScope = (f: PageField) =>
    formId !== undefined
      ? f.formId === formId
      : f.formId === undefined && (!blockPath.length || f.blockPath.some((id) => blockPath.includes(id)));
  const scoped = details.fields.filter((f) => sameScope(f) && !f.isHidden);
  const fields = scoped.filter((f) => isPasswordBox(f, types.get(f.fieldId)));
  const isNew = (f: PageField) => types.get(f.fieldId) === "NewPassword";
  // A box not read as new sizes the password only with room for one: a PIN drawn as a password field would cap it.
  const sized = fields.some(isNew) ? fields.filter((f) => isNew(f) || Math.min(f.maxLength ?? Infinity, dataLimit(f, DATA_MAX) ?? Infinity) >= 8) : [];
  // A field carrying passwordrules is a new password by definition, whatever the classifier made of it.
  const rules = scoped.find((f) => f.passwordRules?.trim())?.passwordRules;
  const text = sized.length ? wordRules(details, sized, formId) : {};
  const out: PasswordConstraints = { ...(rules ? { rules } : {}), ...lengthLimits(sized), ...(Object.keys(text).length ? { text } : {}) };
  return Object.keys(out).length ? out : undefined;
}

/** The tightest minlength/maxlength of `fields`, from their attributes or a validation library's data attributes. */
function lengthLimits(fields: readonly PageField[]): { minLength?: number; maxLength?: number } {
  const minLength = Math.max(0, ...fields.map((f) => Math.max(f.minLength ?? 0, dataLimit(f, DATA_MIN) ?? 0)));
  const maxLength = Math.min(Infinity, ...fields.map((f) => Math.min(f.maxLength ?? Infinity, dataLimit(f, DATA_MAX) ?? Infinity)));
  return { ...(minLength ? { minLength } : {}), ...(maxLength < Infinity ? { maxLength } : {}) };
}

export type FillRequest = (
  | { mode: "login"; origin: string; username: string; password: string; totp?: string; onlyEmpty?: boolean; passwordOnly?: boolean; autosubmit?: boolean }
  | { mode: "otp"; origin: string; totp: string }
  | { mode: "form"; origin: string; values: Record<string, string> }
) & {
  inline?: InlineTarget;
  customFields?: { name: string; value: string }[];
  /** lockEpoch() from before the values were read: a lock since then stops them before any frame gets one. */
  epoch: number;
};

export const customFieldsOf = (id: string) => coreCall<{ name: string; value: string }[]>({ op: "customFieldValues", id });

type Target = { frameIds: number[] } | { allFrames: true } | { documentIds: string[] };

const callInPage = (name: keyof PageApi, arg: unknown): { value: unknown } | "missing" => {
  const g: { warren?: Partial<Record<keyof PageApi, (a: unknown) => unknown>>; Object: typeof Object } = globalThis;
  const fn = g.warren?.[name];
  return fn ? { value: fn(arg) } : "missing";
};

/**
 * A page whose main thread never yields never answers `chrome.scripting` or `tabs.sendMessage`. Give up on it, or
 * it holds up the worker's queue (unlock, sync, saves) for every other tab.
 */
export function pageDeadline<T>(p: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("The page did not answer")), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Calls page.js in the target frames. A page opened before the extension was installed or updated does
 * not have it yet: it gets injected there, and the frames are asked again. `guard` runs right before each call
 * goes out (the retry too) and throws to call it off.
 */
export async function pageCall(
  target: { tabId: number } & Target,
  name: keyof PageApi,
  arg: unknown,
  guard?: () => void,
): Promise<{ frameId: number; documentId: string; result: unknown }[]> {
  const call = () => (guard?.(), pageDeadline(chrome.scripting.executeScript({ target, func: callInPage, args: [name, arg ?? null] })));
  let res = await call();
  if (res.some((r) => r.result === "missing")) {
    await pageDeadline(chrome.scripting.executeScript({ target, files: ["page.js"] }));
    res = await call();
  }
  return res.flatMap((r) => (r.result && r.result !== "missing" ? [{ frameId: r.frameId, documentId: r.documentId, result: r.result.value }] : []));
}

const isResult = (v: unknown): v is FillResult => typeof asObject(v)?.filled === "boolean";

/** Validates a structured-cloned PageLogin returned from `page.js` (`readLogin` / `readFocusedLogin`). */
export function parsePageLogin(v: unknown): PageLogin | null {
  const o = asObject(v);
  if (!o || typeof o.url !== "string" || typeof o.username !== "string" || typeof o.password !== "string") return null;
  const usernames = Array.isArray(o.usernames) ? o.usernames.filter((u): u is string => typeof u === "string") : undefined;
  const accountBox = typeof o.accountBox === "boolean" ? o.accountBox : undefined;
  return {
    url: o.url,
    username: o.username,
    password: o.password,
    ...(usernames ? { usernames } : {}),
    ...(accountBox !== undefined ? { accountBox } : {}),
  };
}

function valueOf(req: FillRequest, source: string): string {
  if (source.startsWith("custom:")) return req.customFields?.[Number(source.slice(7))]?.value ?? "";
  if (req.mode === "form") return req.values[source] ?? "";
  if (source === "totp") return req.totp ?? "";
  if (req.mode === "otp") return "";
  if (source === "username") return req.username;
  return source === "password" ? req.password : "";
}

function intentOf(req: FillRequest): FillIntent {
  if (req.mode === "otp") return { kind: "login", hasTotp: true };
  const customFields = (req.customFields ?? []).map((f) => (f.value ? f.name : ""));
  if (req.mode === "form") return { kind: "form", keys: Object.keys(req.values).filter((k) => req.values[k]), customFields };
  const { onlyEmpty = false, passwordOnly = false, autosubmit = false } = req;
  return { kind: "login", onlyEmpty, passwordOnly, hasTotp: !!req.totp, autosubmit, customFields };
}

/**
 * Writes `value` into the field that has focus in one frame and nothing else (the inline menu's "New e-mail alias").
 * The collected page says which field is active; a password box is refused. `epoch`: lockEpoch() from before the value existed.
 */
/** Makes the field the user right-clicked in that frame the one fillActiveField writes; false when there is none. */
export async function focusClickedField(tabId: number, frameId: number): Promise<boolean> {
  return (await chrome.tabs.sendMessage(tabId, { type: "focusClickedField" }, { frameId }).catch(() => false)) === true;
}

export async function fillActiveField(tabId: number, frameId: number, req: { origin: string; value: string; epoch: number; password?: boolean; inline?: InlineTarget }): Promise<FillResult> {
  const [collected] = await pageCall({ tabId, frameIds: [frameId] }, "collect", { origin: req.origin, mode: "FullPage" });
  if (!collected) return { filled: false };
  if (isResult(collected.result)) return collected.result;
  const page = parsePageDetails(collected.result);
  const active = (req.inline ? inlineScope(page, req.inline) : page)?.fields.find((f) => f.isActive && (req.password === true || f.type !== "password"));
  if (!active) return { filled: false, reason: "noFields" };
  const guard = () => assertEpoch(req.epoch);
  const execute: ExecuteFill = { origin: req.origin, ops: [{ fieldId: active.fieldId, value: req.value }], onlyEmpty: false };
  const [res] = await pageCall({ tabId, documentIds: [collected.documentId] }, "execute", execute, guard).catch(() => (guard(), []));
  return isResult(res?.result) ? res.result : { filled: false };
}

type FramePlan =
  | { frameId: number; documentId: string; ok: false; result: FillResult }
  | { frameId: number; documentId: string; ok: true; plan: FillPlan };

export async function fillInFrames(tabId: number, target: Target, req: FillRequest): Promise<{ frameId: number; result: FillResult }[]> {
  const collected = await pageCall({ tabId, ...target }, "collect", { origin: req.origin, mode: "FullPage" });
  const plans: FramePlan[] = collected.map(({ frameId, documentId, result }) => {
    if (isResult(result)) return { frameId, documentId, ok: false, result };
    try {
      const page = parsePageDetails(result);
      const scoped = req.inline?.frameId === frameId ? inlineScope(page, req.inline) : page;
      const plan = scoped ? planFill(scoped, intentOf(req)) : { ops: [] };
      return plan.ops.length
        ? { frameId, documentId, ok: true, plan }
        : { frameId, documentId, ok: false, result: { filled: false, reason: "noFields" } };
    } catch (e) {
      console.warn("autofill plan", e);
      return { frameId, documentId, ok: false, result: { filled: false, reason: "error" } };
    }
  });
  // A split checkout needs its sibling frames, but never after the original field disappeared.
  if (req.inline && !plans.some((p) => p.frameId === req.inline?.frameId && p.ok)) return [];
  // A submit nobody looked at goes to one form at most.
  const planned = plans.filter((p) => p.ok).length;
  return Promise.all(
    plans.map(async (entry) => {
      if (!entry.ok) return { frameId: entry.frameId, result: entry.result };
      const { frameId, documentId, plan: p } = entry;
      const splitTotp = p.ops.length > 1 && p.ops.every((op) => op.source === "totp") ? valueOf(req, "totp") : "";
      const execute: ExecuteFill = {
        origin: req.origin,
        ops: p.ops.flatMap((op, index) => {
          const value = valueOf(req, op.source);
          if (op.source === "totp" && p.ops.length > 1) {
            return value.length === p.ops.length ? [{ fieldId: op.fieldId, value: value.charAt(index) }] : [];
          }
          return value ? [{ fieldId: op.fieldId, value, format: op.format }] : [];
        }),
        ...(splitTotp.length === p.ops.length ? { pasteCode: splitTotp } : {}),
        onlyEmpty: req.mode === "login" && req.onlyEmpty,
        submit: planned === 1 ? p.submit : undefined,
      };
      if (!execute.ops.length) return { frameId, result: { filled: false, reason: "noFields" } as const };
      // The document that passed the origin check, not the frame: a frame that navigated since never gets the values.
      // A lock while the page was collected or the plan made stops them here: the guard's error passes the catch.
      const guard = () => assertEpoch(req.epoch);
      const [res] = await pageCall({ tabId, documentIds: [documentId] }, "execute", execute, guard).catch(() => (guard(), []));
      return { frameId, result: isResult(res?.result) ? res.result : { filled: false } };
    }),
  );
}

// The bridge to the autofill engine (src/autofill/classify.ts + plan.ts) and to the page.
// The engine decides, from what the frame reports, which field takes which value; it only ever sees names, never values.
import { type AnalyzedField, analyzePage } from "../autofill/classify.ts";
import { hasAutocomplete } from "../autofill/clues.ts";
import { type ChangePasswordPlan, type FillIntent, type FillOp, type FillPlan, type InlineTarget, inlineScope, planChangePassword, planFill } from "../autofill/plan.ts";
import { isPaymentOrigin } from "../autofill/payment-frames.ts";
import type { ExecuteFill, FillResult, PageLogin } from "../autofill/types.ts";
import type { PageApi } from "../autofill/page.ts";
import { asObject } from "../shared/validate.ts";
import { coreCall } from "./core.ts";
import { assertEpoch } from "./lock.ts";
import { publicSuffixes } from "./passkey-rp.ts";
import type { Psl } from "../autofill/match.ts";
import { type CollectedPageDetails, type FieldKind, parsePageDetails } from "../shared/messages.ts";
import { suspiciousFormAction } from "../shared/lookalike.ts";
import type { PasswordConstraints } from "../shared/password-rules.ts";
import { type TextRules, textRules } from "../shared/password-text.ts";

async function focusActionWarning(details: CollectedPageDetails, formId: number | undefined, menu: FieldKind | undefined, pageUrl: string | undefined): Promise<string | undefined> {
  if (menu !== "login" || !pageUrl || formId === undefined) return undefined;
  const form = details.forms.find((x) => x.formId === formId);
  if (!form?.targets?.length && !form?.action?.trim()) return undefined;
  return foreignTarget(pageUrl, form, await publicSuffixes().catch(() => undefined));
}

/** What the focused field of `details` is. Anything the engine cannot make sense of gets no menu. */
export async function analyzeFocus(
  details: CollectedPageDetails,
  pageUrl?: string,
): Promise<{ kind?: FieldKind; signup: boolean; autofillType?: string; password?: PasswordConstraints; suspiciousAction?: string }> {
  const active = details.fields.find((f) => f.isActive);
  if (active === undefined) return { signup: false };
  const result = analyzePage(details);
  const field = result.fields.find((f) => f.fieldId === active.fieldId);
  const suspiciousAction = await focusActionWarning(details, active.formId, field?.menu, pageUrl);
  return {
    kind: field?.menu,
    signup: !!field?.signup,
    autofillType: field?.designation.autofillType,
    password: passwordConstraints(details, result.fields, active.formId, active.blockPath),
    ...(suspiciousAction ? { suspiciousAction } : {}),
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
 * What the password fields of the focused field's form (or formless block) accept: what the inline
 * generator panel generates for. Limits come from every password box of a form that asks for a new one: a sign-up's first box often
 * reads as the current password (no "new" in its name) and holds the only minlength/maxlength. Not from a one-time
 * code or PIN box drawn as a password field, which would cap the length.
 */
function passwordConstraints(
  details: CollectedPageDetails,
  analyzed: AnalyzedField[],
  formId: number | undefined,
  blockPath: readonly number[] = [],
): PasswordConstraints | undefined {
  const types = new Map(analyzed.map((f) => [f.fieldId, f.designation.autofillType]));
  const sameScope = (f: PageField) =>
    formId !== undefined
      ? f.formId === formId
      : f.formId === undefined && (!blockPath.length || f.blockPath.some((id) => blockPath.includes(id)));
  const scoped = details.fields.filter((f) => sameScope(f) && !f.isHidden);
  const fields = scoped.filter((f) => isPasswordBox(f, types.get(f.fieldId)));
  const isNew = (f: PageField) => types.get(f.fieldId) === "NewPassword";
  // A box not read as new sizes the password only with room for one: a PIN drawn as a password field would cap it,
  // and an explicit current-password box may reflect a legacy length limit.
  const sized = fields.some(isNew)
    ? fields.filter((f) => isNew(f) || (!hasAutocomplete(f, "current-password") && Math.min(f.maxLength ?? Infinity, dataLimit(f, DATA_MAX) ?? Infinity) >= 8))
    : [];
  // A field carrying passwordrules is a new password by definition, whatever the classifier made of it.
  const rules = sized.find((f) => f.passwordRules?.trim())?.passwordRules ?? scoped.find((f) => f.passwordRules?.trim())?.passwordRules;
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
  | { mode: "login"; origin: string; username: string; password: string; totp?: string; onlyEmpty?: boolean; passwordOnly?: boolean; generated?: boolean; autosubmit?: boolean }
  | { mode: "otp"; origin: string; totp: string }
  | { mode: "form"; origin: string; topOrigin?: string; values: Record<string, string>; crossOriginCard?: boolean }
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

function intentOf(req: FillRequest, crossOrigin = false): FillIntent {
  if (req.mode === "otp") return { kind: "login", hasTotp: true };
  if (req.mode === "form") {
    const keys = Object.keys(req.values).filter((k) => req.values[k] && (!crossOrigin || k.startsWith("cc-")));
    const customFields = crossOrigin ? [] : (req.customFields ?? []).map((f) => (f.value ? f.name : ""));
    return { kind: "form", keys, customFields };
  }
  const customFields = (req.customFields ?? []).map((f) => (f.value ? f.name : ""));
  const { onlyEmpty = false, passwordOnly = false, generated = false, autosubmit = false } = req;
  return { kind: "login", onlyEmpty, passwordOnly, generated, hasTotp: !!req.totp, autosubmit, customFields };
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
  | { frameId: number; documentId: string; frameOrigin: string; ok: false; result: FillResult }
  | { frameId: number; documentId: string; frameOrigin: string; ok: true; plan: FillPlan };

/** A card broadcast to the tab's frames: the origin whose frames get the whole fill; any other gets cc-* fields only. */
const broadcastOrigin = (req: FillRequest): string | undefined =>
  req.mode === "form" && req.crossOriginCard === true ? (req.topOrigin ?? req.origin) : undefined;

/** The tab's own origin, the frame the user picked in (`picked`), or a known payment provider's frame. */
const safeCardOrigin = (origin: string, topOrigin: string, picked: string): boolean =>
  origin === topOrigin || origin === picked || isPaymentOrigin(origin);

/** The first host a form can submit to that is another site's, or this one's in clear text. */
const foreignTarget = (pageUrl: string, form: CollectedPageDetails["forms"][number], psl: Psl | undefined): string | undefined =>
  (form.targets ?? [form.action]).map((t) => suspiciousFormAction(pageUrl, t, psl)).find(Boolean);

/** The login plan writes into a form that submits to another site, or into one the frame did not report (MAX_FORMS). */
function submitsElsewhere(page: CollectedPageDetails, plan: FillPlan, origin: string, psl: Psl | undefined): boolean {
  const fieldForm = new Map(page.fields.map((f) => [f.fieldId, f.formId]));
  const formIds = new Set(plan.ops.map((op) => fieldForm.get(op.fieldId)).filter((id): id is number => id !== undefined));
  return [...formIds].some((id) => {
    const form = page.forms.find((f) => f.formId === id);
    return !form || Boolean(foreignTarget(origin, form, psl));
  });
}

/** Undefined: a page-load fill, which nobody asked for, into a form that submits elsewhere. One the user asked for is written, but sending it stays their click. */
function safePlan(page: CollectedPageDetails, plan: FillPlan, req: FillRequest, psl: Psl | undefined): FillPlan | undefined {
  if (req.mode !== "login" || !(req.onlyEmpty || plan.submit) || !submitsElsewhere(page, plan, req.origin, psl)) return plan;
  return req.onlyEmpty ? undefined : { ops: plan.ops };
}

function planFrame(
  entry: { frameId: number; documentId: string; frameOrigin: string; result: unknown },
  req: FillRequest,
  psl: Psl | undefined,
): FramePlan {
  const { frameId, documentId, frameOrigin, result } = entry;
  if (isResult(result)) return { frameId, documentId, frameOrigin, ok: false, result };
  try {
    const page = parsePageDetails(result);
    const scoped = req.inline?.frameId === frameId ? inlineScope(page, req.inline) : page;
    // Only a card broadcast is limited in frames off the tab's origin; an identity keeps its own frame's fill.
    const top = broadcastOrigin(req);
    const plan = safePlan(page, scoped ? planFill(scoped, intentOf(req, top !== undefined && frameOrigin !== top)) : { ops: [] }, req, psl);
    if (!plan) return { frameId, documentId, frameOrigin, ok: false, result: { filled: false, reason: "origin" } };
    return plan.ops.length
      ? { frameId, documentId, frameOrigin, ok: true, plan }
      : { frameId, documentId, frameOrigin, ok: false, result: { filled: false, reason: "noFields" } };
  } catch (e) {
    console.warn("autofill plan", e);
    return { frameId, documentId, frameOrigin, ok: false, result: { filled: false, reason: "error" } };
  }
}

async function collectTargetFrames(
  tabId: number,
  target: Target,
  req: FillRequest,
): Promise<{ frameId: number; documentId: string; frameOrigin: string; result: unknown }[]> {
  if (req.mode !== "form" || !req.crossOriginCard || !("allFrames" in target)) {
    const rows = await pageCall({ tabId, ...target }, "collect", { origin: req.origin, mode: "FullPage" });
    return rows.map((r) => ({ ...r, frameOrigin: req.origin }));
  }
  const origins = await pageCall({ tabId, allFrames: true }, "frameOrigin", undefined);
  const topOrigin = req.topOrigin ?? req.origin;
  // Abort if the tab's top frame navigated to another site while values were being read (Invariant 3).
  if (origins.find((o) => o.frameId === 0)?.result !== topOrigin) return [];
  const eligible = origins.flatMap((o) =>
    typeof o.result === "string" && safeCardOrigin(o.result, topOrigin, req.origin) ? [{ frameId: o.frameId, documentId: o.documentId, frameOrigin: o.result }] : [],
  );
  const perFrame = await Promise.all(
    eligible.map(async (f) => {
      const [row] = await pageCall({ tabId, documentIds: [f.documentId] }, "collect", { origin: f.frameOrigin, mode: "FullPage" }).catch(() => []);
      return row ? { ...row, frameOrigin: f.frameOrigin } : undefined;
    }),
  );
  return perFrame.filter((x): x is NonNullable<typeof x> => x !== undefined);
}

export async function fillInFrames(tabId: number, target: Target, req: FillRequest): Promise<{ frameId: number; result: FillResult }[]> {
  const [collected, psl] = await Promise.all([
    collectTargetFrames(tabId, target, req),
    req.mode === "login" && (req.onlyEmpty || req.autosubmit) ? publicSuffixes().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const plans: FramePlan[] = collected.map((entry) => planFrame(entry, req, psl));
  // A split checkout needs its sibling frames, but never after the original field disappeared.
  if (req.inline && !plans.some((p) => p.frameId === req.inline?.frameId && p.ok)) return [];
  // A submit nobody looked at goes to one form at most.
  const planned = plans.filter((p) => p.ok).length;
  return Promise.all(
    plans.map(async (entry) => {
      if (!entry.ok) return { frameId: entry.frameId, result: entry.result };
      const { frameId, documentId, frameOrigin, plan: p } = entry;
      const splitTotp = p.ops.length > 1 && p.ops.every((op) => op.source === "totp") ? valueOf(req, "totp") : "";
      const execute: ExecuteFill = {
        origin: frameOrigin,
        ops: p.ops.flatMap((op, index) => {
          const value = valueOf(req, op.source);
          if (op.source === "totp" && p.ops.length > 1) {
            return value.length === p.ops.length ? [{ fieldId: op.fieldId, value: value.charAt(index) }] : [];
          }
          if (op.slice) {
            const chunk = value.replace(/\D/g, "").slice(op.slice[0], op.slice[1]);
            return chunk ? [{ fieldId: op.fieldId, value: chunk }] : [];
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

export interface ChangePasswordTarget {
  frameId: number;
  documentId: string;
  origin: string;
  newOps: FillOp[];
  currentOps: FillOp[];
  constraints?: PasswordConstraints;
}

interface FrameChangeCandidate {
  frameId: number;
  documentId: string;
  page: CollectedPageDetails;
  plan: ChangePasswordPlan;
}

function matchChangeFrame(entry: { frameId: number; documentId: string; result: unknown }): FrameChangeCandidate | "ambiguous" | undefined {
  if (isResult(entry.result)) return undefined;
  try {
    const page = parsePageDetails(entry.result);
    const match = planChangePassword(page);
    if (match.kind === "ambiguous") return "ambiguous";
    return match.kind === "match" ? { frameId: entry.frameId, documentId: entry.documentId, page, plan: match.plan } : undefined;
  } catch (e) {
    console.warn("change-password plan", e);
    return undefined;
  }
}

/**
 * Finds the single unambiguous change-password form across the tab's same-origin frames, rejecting forms that submit
 * to another site or downgrade https to http, and returning that form's password constraints.
 */
export async function findChangePasswordTarget(tabId: number, origin: string): Promise<ChangePasswordTarget | undefined> {
  const [collected, psl] = await Promise.all([
    pageCall({ tabId, allFrames: true }, "collect", { origin, mode: "FullPage" }),
    publicSuffixes().catch(() => undefined),
  ]);
  const matches: FrameChangeCandidate[] = [];
  for (const entry of collected) {
    const hit = matchChangeFrame(entry);
    if (hit === "ambiguous") return undefined;
    if (hit) matches.push(hit);
  }
  const [hit] = matches;
  if (matches.length !== 1 || !hit) return undefined;
  const ops = [...hit.plan.newOps, ...hit.plan.currentOps];
  if (submitsElsewhere(hit.page, { ops }, origin, psl)) return undefined;
  const constraints = passwordConstraints(hit.page, analyzePage(hit.page).fields, hit.plan.formId, hit.plan.blockPath);
  return {
    frameId: hit.frameId, documentId: hit.documentId, origin,
    newOps: hit.plan.newOps, currentOps: hit.plan.currentOps,
    ...(constraints ? { constraints } : {}),
  };
}

export async function executeChangeOps(
  tabId: number,
  req: { documentId: string; origin: string; ops: readonly FillOp[]; value: string; epoch: number; allEmpty?: boolean },
): Promise<FillResult> {
  if (!req.ops.length || !req.value) return { filled: false, reason: "noFields" };
  const execute: ExecuteFill = {
    origin: req.origin,
    ops: req.ops.map((op) => ({ fieldId: op.fieldId, value: req.value, ...(op.format ? { format: op.format } : {}) })),
    onlyEmpty: true,
    ...(req.allEmpty ? { allEmpty: true } : {}),
  };
  const guard = () => assertEpoch(req.epoch);
  const [res] = await pageCall({ tabId, documentIds: [req.documentId] }, "execute", execute, guard).catch(() => (guard(), []));
  return isResult(res?.result) ? res.result : { filled: false };
}

/** Reads the form's explicit username/email value (visible or hidden) for a targeted field, for account matching. */
export async function readChangeFormUsername(tabId: number, documentId: string, fieldId: number): Promise<string> {
  const [res] = await pageCall({ tabId, documentIds: [documentId] }, "readFormUsername", fieldId).catch(() => []);
  return typeof res?.result === "string" ? res.result : "";
}

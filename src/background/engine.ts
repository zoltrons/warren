// The bridge to the autofill engine (src/autofill/classify.ts + plan.ts) and to the page.
// The engine decides, from what the frame reports, which field takes which value; it only ever sees names, never values.
import { type AnalyzedField, analyzePage } from "../autofill/classify.ts";
import { type FillIntent, type FillPlan, planFill } from "../autofill/plan.ts";
import type { ExecuteFill, FillResult, PageLogin } from "../autofill/types.ts";
import type { PageApi } from "../autofill/page.ts";
import { asObject } from "../shared/validate.ts";
import { coreCall } from "./core.ts";
import { assertEpoch } from "./lock.ts";
import { type CollectedPageDetails, type FieldKind, parsePageDetails } from "../shared/messages.ts";
import type { PasswordConstraints } from "../shared/password-rules.ts";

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

/**
 * What the new-password fields of the focused field's form (or formless block) accept: what "Use a strong password"
 * generates for. Only those fields: a PIN or a one-digit code box drawn as a password field would otherwise cap the length.
 */
function passwordConstraints(
  details: CollectedPageDetails,
  analyzed: AnalyzedField[],
  formId: number | undefined,
  blockPath: number[] = [],
): PasswordConstraints | undefined {
  const isNew = new Set(analyzed.filter((f) => f.designation.autofillType === "NewPassword").map((f) => f.fieldId));
  const sameScope = (f: CollectedPageDetails["fields"][number]) =>
    formId !== undefined
      ? f.formId === formId
      : f.formId === undefined && (!blockPath.length || f.blockPath.some((id) => blockPath.includes(id)));
  const fields = details.fields.filter((f) => (f.type === "password" || f.isMasked || isNew.has(f.fieldId)) && sameScope(f) && !f.isHidden);
  const sized = fields.filter((f) => isNew.has(f.fieldId));
  // A field carrying passwordrules is a new password by definition, whatever the classifier made of it.
  const rules = [...sized, ...fields].find((f) => f.passwordRules?.trim())?.passwordRules;
  const minLength = Math.max(0, ...sized.map((f) => f.minLength ?? 0)) || undefined;
  const maxLength = Math.min(Infinity, ...sized.map((f) => f.maxLength ?? Infinity));
  if (!rules && !minLength && maxLength === Infinity) return undefined;
  return { ...(rules ? { rules } : {}), ...(minLength ? { minLength } : {}), ...(maxLength < Infinity ? { maxLength } : {}) };
}

export type FillRequest = (
  | { mode: "login"; origin: string; username: string; password: string; totp?: string; onlyEmpty?: boolean; passwordOnly?: boolean; autosubmit?: boolean }
  | { mode: "form"; origin: string; values: Record<string, string> }
) & {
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
  if (source === "username") return req.username;
  if (source === "password") return req.password;
  return source === "totp" ? (req.totp ?? "") : "";
}

function intentOf(req: FillRequest): FillIntent {
  const customFields = (req.customFields ?? []).map((f) => (f.value ? f.name : ""));
  if (req.mode === "form") return { kind: "form", keys: Object.keys(req.values).filter((k) => req.values[k]), customFields };
  const { onlyEmpty = false, passwordOnly = false, autosubmit = false } = req;
  return { kind: "login", onlyEmpty, passwordOnly, hasTotp: !!req.totp, autosubmit, customFields };
}

/**
 * Writes `value` into the field that has focus in one frame and nothing else (the inline menu's "New e-mail alias").
 * The collected page says which field is active; a password box is refused. `epoch`: lockEpoch() from before the value existed.
 */
export async function fillActiveField(tabId: number, frameId: number, req: { origin: string; value: string; epoch: number }): Promise<FillResult> {
  const [collected] = await pageCall({ tabId, frameIds: [frameId] }, "collect", { origin: req.origin, mode: "FullPage" });
  if (!collected) return { filled: false };
  if (isResult(collected.result)) return collected.result;
  const active = parsePageDetails(collected.result).fields.find((f) => f.isActive && f.type !== "password");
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
      const plan = planFill(parsePageDetails(result), intentOf(req));
      return plan.ops.length
        ? { frameId, documentId, ok: true, plan }
        : { frameId, documentId, ok: false, result: { filled: false, reason: "noFields" } };
    } catch (e) {
      console.warn("autofill plan", e);
      return { frameId, documentId, ok: false, result: { filled: false, reason: "error" } };
    }
  });
  // A submit nobody looked at goes to one form at most.
  const planned = plans.filter((p) => p.ok).length;
  return Promise.all(
    plans.map(async (entry) => {
      if (!entry.ok) return { frameId: entry.frameId, result: entry.result };
      const { frameId, documentId, plan: p } = entry;
      const execute: ExecuteFill = {
        origin: req.origin,
        ops: p.ops.flatMap((op) => {
          const value = valueOf(req, op.source);
          return value ? [{ fieldId: op.fieldId, value, format: op.format }] : [];
        }),
        onlyEmpty: req.mode === "login" && req.onlyEmpty,
        submit: planned === 1 ? p.submit : undefined,
      };
      // The document that passed the origin check, not the frame: a frame that navigated since never gets the values.
      // A lock while the page was collected or the plan made stops them here: the guard's error passes the catch.
      const guard = () => assertEpoch(req.epoch);
      const [res] = await pageCall({ tabId, documentIds: [documentId] }, "execute", execute, guard).catch(() => (guard(), []));
      return { frameId, result: isResult(res?.result) ? res.result : { filled: false } };
    }),
  );
}

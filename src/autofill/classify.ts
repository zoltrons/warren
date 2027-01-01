// Pure DOM field classification and form designation. Runs in the service worker (no keys, no field values).
import type { CollectedPageDetails, FieldDetails, FieldKind } from "../shared/messages.ts";
import {
  AC_TOKENS, type AutofillType, codeText, displayText, effectiveAutocompleteToken, fieldHint,
  FORM_RULES, hasAutocomplete, hasWeakWord, isAvoided, isBlockedFormKey, isFillable, isLoneCode, isPassword, isRealPassword, isTextPassword,
  normalizeText, RE, sharesBlock, TEXTLIKE, W, WEAK_USER,
} from "./clues.ts";
import { hasSignInButton, signupTexts } from "./form-buttons.ts";
import { isStandaloneOtp, splitCodes } from "./otp.ts";

export type { AutofillType };
export type FormDesignation = "None" | "Login" | "Registration" | "ChangePassword" | "Payment" | "SshKey" | "ChangeEmail" | "Newsletter";
export type LoginKind = "none" | "user" | "text" | "pass" | "new";

const NON_IDENTITY_AC = new Set(["", "off", "on", "current-password", "new-password", "one-time-code", "language", "bday", "sex", "url", "photo", "impp"]);
const ACCOUNT_TYPES = new Set<AutofillType>(["None", "Username", "Email", "Tel", "TelNational", "Nickname"]);
const TEXTISH = new Set(["text", "email", "tel", "number", "url", ""]);
const MENU_TYPES = new Set(["text", "email", "tel", "", "search", "number", "url"]);

function declaredType(f: FieldDetails, h: string): AutofillType {
  const token = effectiveAutocompleteToken(f);
  const fromAc = token !== undefined ? AC_TOKENS.get(token) : undefined;
  if (fromAc !== undefined) return fromAc;
  if (RE.captcha.test(h)) return "None";
  if (RE.standaloneOtp.test(h)) return "OneTimeCode";
  if (f.type === "email" || f.inputMode === "email") return "Email";
  const matched = FORM_RULES.find(([t, re]) => re.test(h) && !isBlockedFormKey(t, h));
  return matched ? (AC_TOKENS.get(matched[0]) ?? "None") : "None";
}

function userTextWeight(f: FieldDetails, code: string): number {
  if (RE.user.test(displayText(f))) return W.userDisplay;
  if (RE.user.test(code)) return W.userCode;
  if (hasWeakWord(f, WEAK_USER)) return W.userWeak;
  return 0;
}

function classifyPassword(f: FieldDetails, h: string): { kind: LoginKind; weight: number; ty: AutofillType } {
  const current = hasAutocomplete(f, "current-password");
  const fresh = hasAutocomplete(f, "new-password") || (!current && RE.fresh.test(h));
  const weight = (fresh ? 0 : W.passNotNew) + (current ? W.acCurrentPass : 0) + (RE.pass.test(h) ? W.passNamed : 0);
  return fresh ? { kind: "new", weight, ty: "NewPassword" } : { kind: "pass", weight, ty: "CurrentPassword" };
}

const nonAccount = (f: FieldDetails, ty: AutofillType, w: number) => !ACCOUNT_TYPES.has(ty) && (AC_TOKENS.has(effectiveAutocompleteToken(f) ?? "") || !w);

function classifyNonPassword(f: FieldDetails, h: string, code: string): { kind: LoginKind; weight: number; ty: AutofillType } {
  const [ty, uw] = [declaredType(f, h), userTextWeight(f, code)];
  if (!TEXTISH.has(f.type) || nonAccount(f, ty, uw)) return { kind: "none", weight: 0, ty };
  const weight = (hasAutocomplete(f, "username") ? W.acUsername : 0) + (hasAutocomplete(f, "email") ? W.acEmail : 0) +
    (ty === "Email" ? W.typeEmail : 0) + uw + (f.type === "tel" ? W.typeTel : 0);
  return weight >= 1 ? { kind: "user", weight, ty: ty === "None" || !ACCOUNT_TYPES.has(ty) ? "Username" : ty } : { kind: "text", weight: 0, ty };
}

function classifyField(f: FieldDetails): { kind: LoginKind; weight: number; ty: AutofillType } {
  const h = fieldHint(f);
  const code = codeText(f);
  if (hasAutocomplete(f, "one-time-code")) return { kind: "none", weight: 0, ty: "OneTimeCode" };
  if (hasAutocomplete(f, "cc-csc")) return { kind: "none", weight: 0, ty: declaredType(f, h) };
  if (isRealPassword(f)) return classifyPassword(f, h);
  if (isPassword(f)) {
    const otp = !RE.menuCard.test(code) && (f.maxLength === 1 || RE.passOtp.test(code));
    return { kind: "none", weight: 0, ty: otp ? "OneTimeCode" : declaredType(f, h) };
  }
  return classifyNonPassword(f, h, code);
}

function scopeFields(page: CollectedPageDetails, formId: number | undefined, block: readonly number[]): FieldDetails[] {
  return page.fields.filter((f) => {
    if (formId !== undefined) return f.formId === formId;
    return block.length > 0 ? f.formId === undefined && sharesBlock(f.blockPath, block) : true;
  });
}

function isSignupIn(page: CollectedPageDetails, formId: number | undefined, block: readonly number[]): boolean {
  const passwords = scopeFields(page, formId, block).filter(isRealPassword);
  if (passwords.length === 0 || passwords.some((p) => hasAutocomplete(p, "current-password"))) return false;
  // Login forms carry `new-password` to keep browsers out, a hidden second box or a "Sign up" button: their button outranks those.
  if (passwords.filter((p) => !p.isHidden).length < 2 && hasSignInButton(page, formId, block)) return false;
  if (passwords.length > 1 || passwords.some((p) => hasAutocomplete(p, "new-password"))) return true;
  const parts = signupTexts(page, formId, block);
  return parts !== undefined && RE.signupAttrs.test(normalizeText(parts.join(" ")));
}

function designateNonLogin(page: CollectedPageDetails, formId: number | undefined, members: readonly FieldDetails[]): FormDesignation {
  if (members.some((f) => hasAutocomplete(f, "cc-number") || hasAutocomplete(f, "cc-csc") || (RE.menuCard.test(fieldHint(f)) && !RE.giftCard.test(fieldHint(f))))) return "Payment";
  const form = formId !== undefined ? page.forms.find((f) => f.formId === formId) : undefined;
  const formText = form ? normalizeText(`${form.action ?? ""} ${form.text ?? ""}`) : "";
  if (members.some((f) => RE.sshKey.test(fieldHint(f)))) return "SshKey";
  if (RE.changeEmail.test(formText)) return "ChangeEmail";
  if (RE.newsletter.test(formText) || members.some((f) => RE.newsletter.test(fieldHint(f)))) return "Newsletter";
  return "None";
}

function designateForm(page: CollectedPageDetails, formId: number | undefined, block: readonly number[]): FormDesignation {
  const members = scopeFields(page, formId, block);
  const passwords = members.filter(isRealPassword);
  const current = passwords.some((p) => hasAutocomplete(p, "current-password"));
  const fresh = passwords.some((p) => hasAutocomplete(p, "new-password"));
  if (current && (fresh || passwords.length > 1)) return "ChangePassword";
  if (isSignupIn(page, formId, block)) return "Registration";
  if (passwords.length > 0) return "Login";
  return designateNonLogin(page, formId, members);
}

export interface ScoredField {
  details: FieldDetails;
  segments?: readonly FieldDetails[];
  kind: LoginKind;
  weight: number;
  neighbourBonus: number;
  ty: AutofillType;
  avoid: boolean;
  connected: boolean;
  correctOff: boolean;
}

export interface ResolvedPage {
  page: CollectedPageDetails;
  fields: ScoredField[];
  forms: Map<number | undefined, FormDesignation>;
  choice: { password?: number; username?: number; confirm?: number };
}

const sameFormless = (f: FieldDetails, a: FieldDetails) => a.formId === undefined && (sharesBlock(f.blockPath, a.blockPath) || (f.blockPath.length === 0 && a.blockPath.length === 0));
export const sameScope = (f: FieldDetails, a: FieldDetails) => f === a || (f.formId !== undefined ? f.formId === a.formId : sameFormless(f, a));

const isPassKind = (k: LoginKind): boolean => k === "pass" || k === "new";
const isUserCandidate = (k: LoginKind): boolean => k === "user" || k === "text";

/**
 * Where a generated password goes on a change-password form: the new box and its repeat, in page order, never the box of
 * the password in use. Undefined on any other form: "Password" beside "Confirm password" is a sign-up's first box.
 */
function newBoxes(fields: readonly ScoredField[]): number[] | undefined {
  const boxes = fields.flatMap((f, at) => (isPassKind(f.kind) ? [{ f, at, hint: fieldHint(f.details) }] : []));
  const inUse = boxes.filter(({ f, hint }) => hasAutocomplete(f.details, "current-password") || (!hasAutocomplete(f.details, "new-password") && RE.currentPass.test(hint)));
  const rest = boxes.filter((b) => !inUse.includes(b));
  const fresh = rest.filter(({ f }) => f.kind === "new");
  // No word on the first box: two new ones after it, or the user in a new one, say it is the password in use.
  const asksNew = fresh.length > 1 || fresh.some(({ f, hint }) => f.details.isActive && !RE.confirm.test(hint));
  const first = asksNew ? rest.findIndex(({ f }) => f.kind === "new") : 0;
  if (!first && !(inUse.length && (fresh.length || rest.length > 1))) return undefined;
  return rest.slice(first, first + 2).map((b) => b.at);
}

function pickPassword(fields: readonly ScoredField[], page: CollectedPageDetails): number | undefined {
  let bestIdx: number | undefined;
  let bestScore = -Infinity;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f || !isPassKind(f.kind)) continue;
    let score = f.weight;
    if (f.details.formId !== undefined) {
      score += W.formHasPass;
      const form = page.forms.find((x) => x.formId === f.details.formId);
      if (RE.signupText.test(normalizeText(form?.text ?? ""))) score -= W.signupPenalty;
    }
    if (fields.slice(0, i).some((u) => isUserCandidate(u.kind) && sameScope(u.details, f.details))) score += W.userBeforePass;
    if (score > bestScore) [bestScore, bestIdx] = [score, i];
  }
  return bestIdx;
}

function pickUsername(fields: readonly ScoredField[], passIdx: number | undefined, allow: (f: ScoredField) => boolean): number | undefined {
  let bestIdx: number | undefined;
  let bestW = -Infinity;
  let bestBefore = false;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f || !isUserCandidate(f.kind) || !allow(f)) continue;
    const w = f.weight + f.neighbourBonus;
    const before = passIdx !== undefined && i < passIdx;
    if (bestIdx === undefined || w > bestW || (w === bestW && (before || !bestBefore))) [bestIdx, bestW, bestBefore] = [i, w, before];
  }
  return bestIdx;
}

type BlockGroup = { order: number; list: FieldDetails[] };

function earliestGroup(path: readonly number[], byBlock: ReadonlyMap<number, BlockGroup>): BlockGroup | undefined {
  let best: BlockGroup | undefined;
  for (const id of path) {
    const g = byBlock.get(id);
    if (g && (!best || g.order < best.order)) best = g;
  }
  return best;
}

function fieldGroups(page: CollectedPageDetails): { formId?: number; list: FieldDetails[] }[] {
  const groups: { formId?: number; list: FieldDetails[] }[] = [];
  const byForm = new Map<number, FieldDetails[]>();
  const byBlock = new Map<number, BlockGroup>();
  let nextOrder = 0;
  for (const f of page.fields) {
    if (f.formId !== undefined) {
      const list = byForm.get(f.formId) ?? [];
      if (!list.length) byForm.set(f.formId, list);
      list.push(f);
      continue;
    }
    const existing = earliestGroup(f.blockPath, byBlock);
    const group = existing ?? { order: nextOrder++, list: [] };
    if (!existing) groups.push(group);
    group.list.push(f);
    for (const id of f.blockPath) if (!byBlock.has(id)) byBlock.set(id, group);
  }
  for (const { formId } of page.forms) {
    const list = byForm.get(formId);
    if (list?.length) groups.push({ formId, list });
  }
  return groups;
}

const hasAdjacentPass = (list: readonly FieldDetails[], i: number): boolean =>
  [list[i - 1], list[i + 1]].some((n) => n !== undefined && isPassword(n));

const shouldOverrideOff = (f: FieldDetails, scored: ScoredField, list: readonly FieldDetails[], i: number, loginForm: boolean): boolean =>
  loginForm || isPassword(f) || hasAdjacentPass(list, i) || (scored.ty === "OneTimeCode" && list.length === 1);

function markAutocompleteOff(groups: ReturnType<typeof fieldGroups>, forms: ReadonlyMap<number | undefined, FormDesignation>, fields: ScoredField[]): void {
  const byId = new Map(fields.map((f) => [f.details.fieldId, f]));
  for (const { formId, list } of groups) {
    const desig = forms.get(formId) ?? "None";
    const loginForm = desig === "Login" || desig === "ChangePassword";
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      const scored = f ? byId.get(f.fieldId) : undefined;
      if (f && scored && hasAutocomplete(f, "off") && shouldOverrideOff(f, scored, list, i, loginForm)) scored.correctOff = true;
    }
  }
}

const activeWeightBoost = (d: FieldDetails, active: FieldDetails | undefined, kind: LoginKind, baseWeight: number): number => {
  if (!active) return 0;
  const formBonus = baseWeight > 0 && active.formId !== undefined && active.formId === d.formId ? W.activeForm : 0;
  return formBonus + (sameScope(d, active) && isPassKind(kind) ? W.preferActive : 0);
};

function scoreOneField(d: FieldDetails, active: FieldDetails | undefined, nextIsPass: boolean): ScoredField {
  const c = classifyField(d);
  const kind = c.kind === "text" && (d.type === "number" || d.type === "url") && !nextIsPass ? "none" : c.kind;
  const neighbourBonus = nextIsPass && isUserCandidate(kind) ? W.neighbour : 0;
  const weight = c.weight + activeWeightBoost(d, active, kind, c.weight);
  return { details: d, kind, weight, neighbourBonus, ty: c.ty, avoid: false, connected: false, correctOff: false };
}

function scoreFields(page: CollectedPageDetails, active: FieldDetails | undefined, groups: ReturnType<typeof fieldGroups>): ScoredField[] {
  const visible = page.fields.filter((f) => !f.isHidden);
  const segments = splitCodes(groups);
  let visIdx = 0;
  return page.fields.map((d) => {
    let nextIsPass = false;
    if (!d.isHidden) {
      const next = visible.slice(visIdx + 1).find((o) => TEXTLIKE.has(o.type));
      nextIsPass = next !== undefined && isRealPassword(next);
      visIdx++;
    }
    const scored = scoreOneField(d, active, nextIsPass);
    scored.segments = segments.get(d);
    if (scored.segments || (scored.ty === "None" && isLoneCode(d, visible))) scored.ty = "OneTimeCode";
    return scored;
  });
}

function applyHiddenAndAvoid(fields: ScoredField[]): void {
  const hiddenPassForms = new Set(fields.filter((f) => isPassword(f.details) && f.details.isHidden && f.details.formId !== undefined).map((f) => f.details.formId));
  const connectedForms = new Set<number | undefined>();
  for (const f of fields) {
    if (!f.details.isHidden && f.kind === "user" && hiddenPassForms.has(f.details.formId)) {
      f.connected = true;
      connectedForms.add(f.details.formId);
    }
  }
  for (const f of fields) {
    if (f.details.isHidden) f.connected = connectedForms.has(f.details.formId);
    const avoided = f.ty === "OneTimeCode" || (isPassKind(f.kind) ? RE.honeypot.test(fieldHint(f.details)) : isAvoided(f.details));
    f.avoid = Boolean(f.details.isHidden) || avoided;
    if (!isFillable(f.details) || f.avoid) [f.kind, f.weight] = ["none", 0];
  }
}

function pickConfirm(fields: readonly ScoredField[], password: number | undefined, passField: ScoredField | undefined): number | undefined {
  if (password === undefined || !passField) return undefined;
  const next = fields.findIndex((f, i) => i > password && isPassKind(f.kind) && sameScope(f.details, passField.details));
  const nextField = next >= 0 ? fields[next] : undefined;
  if (!nextField || hasAutocomplete(passField.details, "current-password")) return undefined;
  const bothNew = passField.kind === "new" && nextField.kind === "new";
  return bothNew || RE.confirm.test(fieldHint(nextField.details)) ? next : undefined;
}

function normalizeChosenUser(fields: ScoredField[], username: number | undefined): void {
  const userField = username !== undefined ? fields[username] : undefined;
  if (!userField) return;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f && i !== username && f.ty === "Username" && f.details.formId === userField.details.formId) f.ty = "None";
  }
  if (userField.ty === "None") userField.ty = "Username";
}

interface LoginIntent { onlyEmpty: boolean; passwordOnly: boolean; generated?: boolean }

const soloInBlock = (fields: readonly ScoredField[], d: FieldDetails): boolean =>
  fields.every((f) => f.details === d || !isFillable(f.details) || !sameScope(f.details, d));

const formlessUser = (fields: readonly ScoredField[], page: CollectedPageDetails, pw: number): number | undefined => {
  const pass = fields[pw];
  if (!pass || !soloInBlock(fields, pass.details)) return undefined;
  const idx = fields.slice(0, pw).findLastIndex((f) => isFillable(f.details));
  const u = idx >= 0 ? fields[idx] : undefined;
  if (!u || u.details.formId !== undefined || u.kind !== "user") return undefined;
  return soloInBlock(fields, u.details) && designateForm(page, undefined, u.details.blockPath) === "None" ? idx : undefined;
};

const textPassword = (fields: readonly ScoredField[], userIdx: number): number | undefined => {
  const user = fields[userIdx];
  if (!user) return undefined;
  const idx = fields.findIndex((f, i) => i > userIdx && f.kind === "text" && sameScope(f.details, user.details) && isTextPassword(f.details));
  return idx >= 0 ? idx : undefined;
};

const userForPass = (fields: readonly ScoredField[], page: CollectedPageDetails, pw: number, passField: ScoredField): number | undefined =>
  pickUsername(fields, pw, (u) => sameScope(u.details, passField.details)) ?? (passField.details.formId === undefined ? formlessUser(fields, page, pw) : undefined);

function chooseLogin(fields: ScoredField[], page: CollectedPageDetails, intent: LoginIntent): ResolvedPage["choice"] {
  const made = intent.generated ? newBoxes(fields) : undefined;
  let password = made ? made[0] : pickPassword(fields, page);
  const passField = password !== undefined ? fields[password] : undefined;
  let username: number | undefined;
  if (passField && password !== undefined) username = userForPass(fields, page, password, passField);
  else if (!intent.onlyEmpty && !intent.passwordOnly) {
    username = pickUsername(fields, undefined, (u) => u.kind === "user");
    if (username !== undefined && !intent.generated) password = textPassword(fields, username);
  }
  const confirm = made ? made[1] : pickConfirm(fields, password, passField);
  normalizeChosenUser(fields, username);
  return { password, username, confirm };
}

export function resolvePage(page: CollectedPageDetails, intent: LoginIntent): ResolvedPage {
  const forms = new Map<number | undefined, FormDesignation>([[undefined, designateForm(page, undefined, [])]]);
  for (const form of page.forms) forms.set(form.formId, designateForm(page, form.formId, []));
  const active = intent.onlyEmpty ? undefined : page.fields.find((f) => f.isActive);
  const groups = fieldGroups(page);
  const fields = scoreFields(page, active, groups);
  applyHiddenAndAvoid(fields);
  const choice = chooseLogin(fields, page, intent);
  markAutocompleteOff(groups, forms, fields);
  return { page, fields, forms, choice };
}

function isLoginFirstStep(state: ResolvedPage, f: ScoredField): boolean {
  const d = f.details;
  if (!(d.type === "email" || hasAutocomplete(d, "email") || RE.menuLogin.test(fieldHint(d))) || isAvoided(d)) return false;
  if (d.formId === undefined && d.blockPath.length === 0) return false;
  const blockSet = d.formId === undefined ? new Set(d.blockPath) : undefined;
  const inGroup = (x: { formId?: number; blockPath: readonly number[] }) =>
    d.formId !== undefined ? x.formId === d.formId : x.formId === undefined && blockSet !== undefined && x.blockPath.some((id) => blockSet.has(id));
  const hasLoginBtn = state.page.buttons.some((b) => {
    if (b.isHidden || !inGroup(b)) return false;
    const text = normalizeText(b.text ?? "");
    // A combined "Sign up or sign in" step accepts an existing account too.
    return RE.loginStep.test(text) && (!RE.signupAttrs.test(text) || /sign.?in|log.?in|giri[sş]|oturum aç/.test(text));
  });
  if (!hasLoginBtn) return false;
  if (state.page.fields.filter((o) => inGroup(o) && isFillable(o) && TEXTLIKE.has(o.type)).length !== 1) return false;
  return (d.formId !== undefined ? state.forms.get(d.formId) : designateForm(state.page, undefined, d.blockPath)) === "None";
}

const isIdentityAc = (ac: string, hasPass: boolean): boolean =>
  !ac.startsWith("cc-") && !NON_IDENTITY_AC.has(ac) && AC_TOKENS.has(ac) && !(ac === "email" && hasPass);

const isExplicitLoginMenu = (state: ResolvedPage, f: ScoredField, hasPass: boolean, ac: string): boolean =>
  ac === "username" || hasAutocomplete(f.details, "webauthn") || (!hasPass && isLoginFirstStep(state, f));

function textMenuKind(state: ResolvedPage, f: ScoredField, hasPass: boolean, ac: string, h: string): FieldKind | undefined {
  const d = f.details;
  if (!MENU_TYPES.has(d.type)) return undefined;
  if (isExplicitLoginMenu(state, f, hasPass, ac)) return "login";
  if (isIdentityAc(ac, hasPass)) return "identity";
  if (d.type === "search" || isAvoided(d)) return undefined;
  if (!hasPass) return RE.menuDocument.test(h) ? "document" : looseLoginMenu(f);
  return d.type === "email" || f.ty === "Username" || RE.menuLogin.test(h) ? "login" : looseLoginMenu(f);
}

/** A box the page switched autocomplete off on that still reads as an account box. */
const looseLoginMenu = (f: ScoredField): FieldKind | undefined => (f.correctOff && f.kind !== "none" ? "login" : undefined);

const isCardMenu = (state: ResolvedPage, f: ScoredField, ac: string, h: string, realPass: boolean): boolean =>
  !RE.giftCard.test(h) && (ac.startsWith("cc-") || (f.ty === "CcCsc" && state.forms.get(f.details.formId) === "Payment") || RE.menuCard.test(realPass ? codeText(f.details) : h));

function menuKindOf(state: ResolvedPage, f: ScoredField, anyPassword: boolean, formPasswords: ReadonlySet<number>): FieldKind | undefined {
  const d = f.details;
  if (d.isDisabled || d.isReadOnly) return undefined;
  const h = fieldHint(d);
  const ac = effectiveAutocompleteToken(d) ?? "";
  const realPass = isRealPassword(d);
  if (isCardMenu(state, f, ac, h, realPass)) return "card";
  if (f.ty === "OneTimeCode") return isStandaloneOtp(state, f) ? "login" : undefined;
  if (realPass) return "login";
  const hasPass = d.formId !== undefined ? formPasswords.has(d.formId) : anyPassword;
  return textMenuKind(state, f, hasPass, ac, h);
}

export interface AnalyzedField {
  fieldId: number;
  designation: { autofillType: AutofillType };
  avoid: boolean;
  correctAutocompleteOff?: true;
  requiresInteractionForMenu?: true;
  connected?: true;
  menu?: FieldKind;
  signup?: true;
  webauthn?: true;
}

export interface AnalyzedFrameResult {
  forms: { formId?: number; designation: FormDesignation }[];
  fields: AnalyzedField[];
}

export function analyzePage(page: CollectedPageDetails): AnalyzedFrameResult {
  const state = resolvePage(page, { onlyEmpty: false, passwordOnly: false });
  const formPasswords = new Set<number>();
  let anyPassword = false;
  for (const f of state.fields) {
    if (f.ty === "CurrentPassword" || f.ty === "NewPassword") {
      anyPassword = true;
      if (f.details.formId !== undefined) formPasswords.add(f.details.formId);
    }
  }
  const signupCache = new Map<number, boolean>();
  const isFieldSignup = (d: FieldDetails): boolean => {
    if (d.formId === undefined) return isSignupIn(page, undefined, d.blockPath);
    const hit = signupCache.get(d.formId) ?? isSignupIn(page, d.formId, []);
    signupCache.set(d.formId, hit);
    return hit;
  };
  const forms = [...state.forms.entries()].map(([formId, designation]) => (formId === undefined ? { designation } : { formId, designation }));
  const fields: AnalyzedField[] = state.fields.map((f) => {
    const menu = menuKindOf(state, f, anyPassword, formPasswords);
    const signup = menu === "login" && f.ty !== "OneTimeCode" && isFieldSignup(f.details);
    return {
      fieldId: f.details.fieldId,
      designation: { autofillType: f.ty },
      avoid: f.avoid,
      ...(f.correctOff ? { correctAutocompleteOff: true as const, requiresInteractionForMenu: true as const } : {}),
      ...(f.connected ? { connected: true as const } : {}),
      ...(menu !== undefined ? { menu } : {}),
      ...(signup ? { signup: true as const } : {}),
      ...(hasAutocomplete(f.details, "webauthn") ? { webauthn: true as const } : {}),
    };
  });
  return { forms, fields };
}

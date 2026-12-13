import type { FieldDetails } from "../shared/messages.ts";
import type { ResolvedPage, ScoredField } from "./classify.ts";
import { effectiveAutocompleteToken, fieldHint, hasAutocomplete, isFillable, OTP_TYPES, RE, TEXTLIKE, weakCodeText } from "./clues.ts";

const cellLengthOk = (max: number | undefined, allowMulti: boolean): boolean =>
  max === 1 || (allowMulti && (max === undefined || (max >= 4 && max <= 8)));

function codeCell(d: FieldDetails, allowMulti = false): boolean {
  const ac = effectiveAutocompleteToken(d);
  return cellLengthOk(d.maxLength, allowMulti) && OTP_TYPES.has(d.type) && isFillable(d) &&
    (!ac || ac === "one-time-code" || ac === "off" || ac === "on") &&
    !/captcha|cvv|cvc|card|postal|zip|coupon|promo|honeypot/.test(`${fieldHint(d)} ${weakCodeText(d)}`);
}

function codeGroup(group: FieldDetails[]): boolean {
  const first = group[0];
  if (!first || group.length < 4 || group.length > 8 || !group.every((d, i) => codeCell(d, i === 0))) return false;
  if (first.formId === undefined && !first.blockPath.some((id) => group.every((d) => d.blockPath.includes(id)))) return false;
  return group.some((d) => hasAutocomplete(d, "one-time-code") || RE.standaloneOtp.test(`${fieldHint(d)} ${weakCodeText(d)}`)) ||
    group.every((d) => d.inputMode === "numeric" || d.type === "tel" || d.type === "number");
}

export function splitCodes(groups: { list: FieldDetails[] }[]): Map<FieldDetails, FieldDetails[]> {
  const result = new Map<FieldDetails, FieldDetails[]>();
  for (const { list } of groups) {
    const group = list.filter((d) => (TEXTLIKE.has(d.type) || d.type === "number") && (!d.isHidden || d.maxLength === 1));
    if (!codeGroup(group)) continue;
    for (const d of group) result.set(d, group);
  }
  return result;
}

export function isStandaloneOtp(state: ResolvedPage, f: ScoredField): boolean {
  if (f.details.maxLength === 1 && !f.segments) return false;
  if (f.ty !== "OneTimeCode" || !OTP_TYPES.has(f.details.type)) return false;
  return !state.fields.some((o) =>
    (o.ty === "CurrentPassword" || o.ty === "NewPassword") && !o.details.isHidden &&
    (f.details.formId === undefined || o.details.formId === f.details.formId),
  );
}

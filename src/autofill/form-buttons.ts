// What a form's buttons say about it: signing in, signing up, or neither.
import type { CollectedPageDetails } from "../shared/messages.ts";
import { normalizeText, RE, sharesBlock } from "./clues.ts";

const signsUp = (text: string) => RE.signupAttrs.test(text) || RE.resetText.test(text);
const signsIn = (text: string) => RE.loginOnly.test(text) && !signsUp(text);

function hasLoginButton(texts: readonly string[]): boolean {
  return texts.some((raw) => {
    const n = normalizeText(raw);
    return RE.loginStep.test(n) && !RE.signupAttrs.test(n);
  });
}

export function signupTexts(page: CollectedPageDetails, formId: number | undefined, block: readonly number[]): string[] | undefined {
  if (formId !== undefined) {
    const form = page.forms.find((f) => f.formId === formId);
    const parts = form ? [form.htmlId ?? "", form.htmlName ?? "", form.action ?? ""] : [];
    const hasSubmit = page.buttons.some((b) => !b.isHidden && b.isSubmit === true && b.formId === formId);
    const btns = page.buttons.filter((b) => !b.isHidden && b.formId === formId && (!hasSubmit || b.isSubmit === true)).map((b) => b.text ?? "");
    if (hasSubmit || !hasLoginButton(btns)) parts.push(...btns);
    return parts;
  }
  if (block.length === 0) return undefined;
  const btns = page.buttons.filter((b) => !b.isHidden && b.formId === undefined && sharesBlock(b.blockPath, block)).map((b) => b.text ?? "");
  return hasLoginButton(btns) ? [] : btns;
}

/**
 * The scope's own button signs in: in a form the first submit button that names a step (the one Enter presses), else
 * every button that names one. "Sign in with Google" stands on both kinds of form, so it does not count.
 */
export function hasSignInButton(page: CollectedPageDetails, formId: number | undefined, block: readonly number[]): boolean {
  const own = page.buttons.filter((b) => !b.isHidden && b.formId === formId && (formId !== undefined || sharesBlock(b.blockPath, block)));
  const submits = formId !== undefined ? own.filter((b) => b.isSubmit === true) : [];
  const steps = (submits.length ? submits : own).map((b) => normalizeText(b.text ?? ""))
    .filter((text) => !RE.federated.test(text) && (RE.loginStep.test(text) || signsIn(text) || signsUp(text)));
  return steps.length > 0 && (submits.length ? steps.slice(0, 1) : steps).every(signsIn);
}

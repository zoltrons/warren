// Client-side and post-submit rejection signals for password forms (native validity, ARIA invalid states,
// mismatched confirmation fields, and visible rejection errors associated with the submitted form).
import { isElementVisible } from "./collector/collect-frame.ts";
import { deepFields } from "./collector/shadow-dom.ts";
import { extractAriaLabel, extractExplicitLabels } from "./collector/tree-walker.ts";

const WATCH_MS = 3000;
const MAX_ERR_TEXT = 300;
const CONFIRM_RE = /confirm|repeat|retype|again|verify|tekrar|wiederhol|confirmer|confirmar|повтор/i;
/** Unmistakable password rejection wording (never static requirement hints like "must match" or "cannot be the same"). */
const REJECT_RE = /\b(incorrect|wrong|invalid|mismatch|passwords?\s+(?:do\s+not|don't|doesn't)\s+match|too\s+short|too\s+weak|too\s+common|already\s+been\s+used|was\s+previously\s+used|failed\s+to\s+(?:change|update|save)|could\s+not\s+(?:change|update|save)|unable\s+to\s+(?:change|update|save)|password\s+(?:rejected|not\s+accepted|error|expired))\b|hatal[iı]|yanl[iı][sş]|e[sş]le[sş]miyor|[cç]ok k[iı]sa|[cç]ok zay[iı]f|ge[cç]ersiz/i;
const ALERT_SEL = "[role=alert],[aria-live=assertive]";

const acTokens = (i: HTMLInputElement) => i.autocomplete.toLowerCase().split(/\s+/);
const hasAc = (i: HTMLInputElement, tok: string) => acTokens(i).includes(tok);
const isPassInput = (i: HTMLInputElement) => i.type === "password" || hasAc(i, "current-password") || hasAc(i, "new-password");

/** Pure text classifier for visible password-rejection errors (also unit-tested). */
export const isRejectionMessage = (text: string): boolean => REJECT_RE.test(text);

function isVisibleEl(el: Element): boolean {
  if (!(el instanceof HTMLElement) || el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  return typeof el.checkVisibility === "function" ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true;
}

function hasVisibleAriaError(el: HTMLInputElement): boolean {
  const raw = el.getAttribute("aria-errormessage");
  if (!raw?.trim()) return false;
  const root = el.getRootNode();
  if (!(root instanceof Document || root instanceof ShadowRoot)) return false;
  return raw.trim().split(/\s+/).some((id) => {
    const target = root.getElementById(id);
    return target !== null && isVisibleEl(target) && Boolean(target.textContent.trim());
  });
}

function visiblePasswords(form?: HTMLFormElement | null): HTMLInputElement[] {
  const styles = new Map<Element, CSSStyleDeclaration>();
  const targetForm = form ?? null;
  return deepFields().filter(
    (el): el is HTMLInputElement => el instanceof HTMLInputElement && isPassInput(el) && isElementVisible(el, styles) && el.form === targetForm,
  );
}

function hasFieldInvalidState(passwords: readonly HTMLInputElement[], checkNative: boolean): boolean {
  return passwords.some((p) =>
    p.getAttribute("aria-invalid") === "true" ||
    p.validity.customError ||
    (checkNative && !p.validity.valid) ||
    hasVisibleAriaError(p),
  );
}

function isConfirmBox(el: HTMLInputElement): boolean {
  if (hasAc(el, "new-password")) return true;
  if (hasAc(el, "current-password")) return false;
  return CONFIRM_RE.test([el.name, el.id, el.placeholder, extractAriaLabel(el), extractExplicitLabels(el)].join(" "));
}

function hasMismatchedConfirm(passwords: readonly HTMLInputElement[]): boolean {
  const firstIdx = passwords.findIndex((p) => hasAc(p, "new-password"));
  if (firstIdx < 0) return false;
  const first = passwords[firstIdx];
  const second = passwords.slice(firstIdx + 1).find((p) => isConfirmBox(p));
  return Boolean(first?.value && second?.value && first.value !== second.value);
}

/** True when a form or its password boxes already report a validation failure or mismatched confirmation. */
export function isLoginRejected(form?: HTMLFormElement | null): boolean {
  const checkNative = !form?.noValidate;
  if (form && checkNative && !form.checkValidity()) return true;
  const passwords = visiblePasswords(form);
  if (!passwords.length) return false;
  return hasFieldInvalidState(passwords, checkNative) || hasMismatchedConfirm(passwords);
}

function hasVisibleAlertRejection(root: Element): boolean {
  for (const el of root.querySelectorAll(ALERT_SEL)) {
    const text = el.textContent.trim();
    if (text.length <= MAX_ERR_TEXT && isVisibleEl(el) && isRejectionMessage(text)) return true;
  }
  return false;
}

function mutatedElements(r: MutationRecord, root: Element): Element[] {
  if (r.type !== "childList") {
    const el = r.target instanceof Element ? r.target : r.target.parentElement;
    return el ? [el] : [];
  }
  const out: Element[] = [];
  for (const n of r.addedNodes) {
    const el = n instanceof Element ? n : n.parentElement;
    if (el && el !== root) out.push(el);
  }
  return out;
}

function mutationShowsRejection(records: readonly MutationRecord[], root: Element): boolean {
  for (const r of records) {
    for (const el of mutatedElements(r, root)) {
      const text = el.textContent.trim();
      if (el !== root && text.length <= MAX_ERR_TEXT && isVisibleEl(el) && isRejectionMessage(text)) return true;
    }
  }
  return false;
}

function watchRootOf(form?: HTMLFormElement | null): Element | null {
  if (form) return form;
  const pass = visiblePasswords(null)[0];
  let cur: Element | null = pass?.parentElement ?? null;
  for (let i = 0; i < 3 && cur?.parentElement && cur.parentElement !== document.body; i++) cur = cur.parentElement;
  return cur;
}

/**
 * Watches the submitted form briefly after a non-navigating submit for synchronous JS validation or async
 * rejection responses (aria-invalid, custom validity, visible alerts/errors), calling `onRejected` once.
 */
export function watchRejection(form: HTMLFormElement | null | undefined, onRejected: () => void): () => void {
  const root = watchRootOf(form);
  if (!root) return () => undefined;
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tick: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearTimeout(tick);
    observer.disconnect();
  };
  const reject = () => {
    if (done) return;
    stop();
    onRejected();
  };
  const checkNow = () => {
    if (done) return;
    if (!root.isConnected) return stop();
    if (isLoginRejected(form) || hasVisibleAlertRejection(root)) reject();
  };
  const observer = new MutationObserver((records) => {
    if (done) return;
    if (!root.isConnected) return stop();
    if (isLoginRejected(form) || hasVisibleAlertRejection(root) || mutationShowsRejection(records, root)) reject();
  });
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-invalid", "aria-errormessage", "hidden", "style", "class", "aria-hidden"] });
  tick = setTimeout(checkNow, 0);
  timer = setTimeout(stop, WATCH_MS);
  return stop;
}

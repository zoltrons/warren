// The part of autofill that touches the page, in the content scripts' isolated world: `page.js` runs before
// `content.js` in every frame, and the service worker injects it into a frame that does not have it yet.
// Deciding what a field is happens outside, in the autofill engine; see background/engine.ts.
import type { CollectedPageDetails } from "../shared/messages.ts";
import { type CollectMode, collectFrame, isElementVisible, isMaskedInput } from "./collector/collect-frame.ts";
import { blockPath, deepFields, idOf } from "./collector/shadow-dom.ts";
import { extractAriaLabel, extractExplicitLabels } from "./collector/tree-walker.ts";
import { executeFill } from "./executor/fill.ts";
import { isLoginRejected, watchRejection } from "./submit-reject.ts";
import { MAX_PAGE_STRING, MAX_USERNAME_CHOICES } from "../shared/page-limits.ts";
import type { FillResult, PageLogin } from "./types.ts";

const TEXTISH = ["text", "email", "tel", "number", "url", ""];
const OTP_HINT = /one.?time|(?:^|[^a-z])otp(?:$|[^a-z]|code)|totp|2fa|mfa|verification.?code|confirmation.?code|security.?code|captcha/;

/** A card security code, by its own name or id: a masked CVV is no password, and the card reader must see the form. */
const CSC_HINT = /(?:^|[^a-z])(?:cvv|cvc|csc|cvn)\d?(?:$|[^a-z])/;
const ACCOUNT_HINT = /user|e-?mail|login|account|identifier|phone|kullan|hesap/;
const PASS_HINT = /passw|passwd|password|pwd|parola|[sş]ifre|passwort|kennwort|mot.?de.?passe|contrase[nñ]a|senha|\bpass\b/;
const norm = (s: string) => s.toLowerCase().replace(/\u0307/g, "");
const autocompletes = (i: HTMLInputElement, token: string) => i.autocomplete.toLowerCase().split(/\s+/).includes(token);
/** A password box, including one revealed by a "show password" toggle (`type=text` + password autocomplete) or `-webkit-text-security`. */
const passwordField = (i: HTMLInputElement, styles?: Map<Element, CSSStyleDeclaration>) => {
  if (autocompletes(i, "one-time-code") || autocompletes(i, "cc-csc") || CSC_HINT.test(`${i.name} ${i.id}`.toLowerCase())) return false;
  if (autocompletes(i, "current-password") || autocompletes(i, "new-password")) return true;
  if (i.maxLength === 1) return false;
  return i.type === "password" || (isMaskedInput(i, styles) && PASS_HINT.test(norm([i.name, i.id, i.placeholder, extractAriaLabel(i), extractExplicitLabels(i)].join(" "))));
};
/** A box that names itself an account: an e-mail, a username, a login. */
const accountField = (i: HTMLInputElement) =>
  i.type === "email" || autocompletes(i, "username") || autocompletes(i, "email") || ACCOUNT_HINT.test(norm([i.name, i.id, extractAriaLabel(i)].join(" ")));

/** Last field recognized by the inline menu. */
let focused: Element | undefined;

const hint = (i: HTMLInputElement) => [i.name, i.id, i.placeholder, extractAriaLabel(i), extractExplicitLabels(i)].join(" ").toLowerCase();
const oneTimeCode = (i: HTMLInputElement) => autocompletes(i, "one-time-code");
// A masked one-time code is no password: saving it would overwrite the real one. Its own name or id only, not a
// label: "Password (not your 2FA code)" is a password.
const otpBox = (i: HTMLInputElement) => oneTimeCode(i) || OTP_HINT.test(`${i.name} ${i.id}`.toLowerCase());

const sameScopeInput = (i: HTMLInputElement, form: HTMLFormElement | null, path: Set<number>): boolean =>
  i.form === form && (form !== null || blockPath(i).some((id) => path.has(id)));

/** Explicit `autocomplete="username"` (or `"email"`) input in the same form/block, including hidden ones. */
function explicitAccountValue(all: readonly HTMLInputElement[], form: HTMLFormElement | null, path: Set<number>, styles: Map<Element, CSSStyleDeclaration>): string {
  const candidates = all.filter((i) => sameScopeInput(i, form, path) && !passwordField(i, styles) && !isMaskedInput(i, styles) && i.value.trim());
  const pick = candidates.find((i) => autocompletes(i, "username")) ?? candidates.find((i) => autocompletes(i, "email"));
  return pick ? pick.value.trim().slice(0, MAX_PAGE_STRING) : "";
}

/** Reads the form's explicit username/email value (visible or hidden) for a targeted field id, without exposing any values to `collect`. */
function readFormUsername(fieldId: number): string {
  const styles = new Map<Element, CSSStyleDeclaration>();
  const all = deepFields().filter((el): el is HTMLInputElement => el instanceof HTMLInputElement);
  const anchor = all.find((el) => idOf(el) === fieldId);
  if (!anchor) return "";
  return explicitAccountValue(all, anchor.form, new Set(blockPath(anchor)), styles);
}

/**
 * A login the user typed. This runs on submit, when the page is about to navigate and there is no time to
 * ask anything outside the frame, so it decides locally.
 */
function readLogin(form?: HTMLFormElement | null): PageLogin | null {
  // Read-only fields count: sites show the account name in one and only let the password be typed.
  // `form`: the one submitted; a filled but unsent form next to it (a password change) is not read.
  const styles = new Map<Element, CSSStyleDeclaration>();
  const allInputs = deepFields().filter((el): el is HTMLInputElement => el instanceof HTMLInputElement && (!form || el.form === form));
  const inputs = allInputs.filter((el) => isElementVisible(el, styles));
  const isPass = (i: HTMLInputElement) => passwordField(i, styles) && !otpBox(i) && i.maxLength !== 1;
  const filled = inputs.filter((i) => isPass(i) && i.value);
  const editable = filled.filter((i) => !i.readOnly);
  const passwords = editable.length ? editable : filled;
  // On change-password forms (current / new / repeat) take the new password.
  const pass = passwords.find((i) => autocompletes(i, "new-password")) ?? passwords.at(-1);
  if (!pass) return null;
  // Exclude password inputs (even revealed `type=text` ones) and any CSS-masked inputs from username candidates.
  const path = new Set(blockPath(pass));
  const nearby = inputs.filter((i) => sameScopeInput(i, pass.form, path));
  const texts = nearby.filter((i) => TEXTISH.includes(i.type) && !isPass(i) && !isMaskedInput(i, styles) && i.value.trim() && !oneTimeCode(i) && !OTP_HINT.test(hint(i)));
  const at = inputs.indexOf(pass);
  // A form is the boundary again; outside one, the fields before the password. A sign-up asks for more than the
  // account (name, phone, invite code): the field that says it is the account wins, else the nearest one; a form
  // that asks for the e-mail after the password still names it.
  const near = texts.filter((i) => inputs.indexOf(i) < at);
  const user = near.findLast((i) => autocompletes(i, "username")) ?? near.findLast(accountField) ?? texts.find((i) => inputs.indexOf(i) > at && accountField(i)) ?? near.at(-1);
  // Outside a form, only a box before the password: a newsletter e-mail in the footer is no sign-up's account.
  const accountBox = nearby.some((i) => TEXTISH.includes(i.type) && !isPass(i) && !isMaskedInput(i, styles) && accountField(i) && (pass.form ? i.form === pass.form : inputs.indexOf(i) < at));
  // Change-password and re-auth forms often carry a hidden `<input autocomplete="username">` for password managers.
  const username = user?.value.trim() || (!accountBox ? explicitAccountValue(allInputs, pass.form, path, styles) : "");
  // Outside a form any box on the page is in `texts` (a search, a newsletter): only the ones that name an account.
  const others = [...texts.filter(accountField), ...(pass.form ? texts : [])].map((i) => i.value.trim()).filter((v) => v !== username && v.length <= MAX_PAGE_STRING);
  return { url: location.href, username, password: pass.value, usernames: [...new Set(others)].slice(0, MAX_USERNAME_CHOICES), accountBox };
}


/**
 * The account name on the first page of a two-step sign-in: a visible filled email / username box, and no password
 * field visible at all (a page with one is a normal login or sign-up, which readLogin handles).
 */
function readIdentifier(form?: HTMLFormElement | null): PageLogin | null {
  const styles = new Map<Element, CSSStyleDeclaration>();
  const inputs = deepFields().filter((el): el is HTMLInputElement => el instanceof HTMLInputElement && isElementVisible(el, styles) && (!form || el.form === form));
  if (inputs.some((i) => passwordField(i, styles))) return null;
  const user = inputs.filter((i) => TEXTISH.includes(i.type) && i.value.trim() && accountField(i) && !otpBox(i) && i.maxLength !== 1);
  const [only] = user;
  // One account box only: a form with several (a search, a contact form) says nothing about a sign-in.
  return user.length === 1 && only ? { url: location.href, username: only.value.trim(), password: "" } : null;
}

export const api = {
  /**
   * Refuses a frame on another origin before it reads a single field. A sandboxed document (`sandbox` on its iframe or
   * in its CSP) still has the site's address, but its real origin, `self.origin`, is "null".
   */
  collect(req: { origin: string; mode: CollectMode }): CollectedPageDetails | FillResult {
    if (location.origin !== req.origin || self.origin !== req.origin) return { filled: false, reason: "origin" };
    return collectFrame(focused?.isConnected ? focused : undefined, req.mode);
  },
  /** The frame's own origin (isolated world), used to scope cross-origin HTTPS payment iframes on explicit card fills. */
  frameOrigin: () => (self.origin === location.origin ? location.origin : "null"),
  /** What a focused field looks like to the engine. Only the content script calls this. */
  collectActive: (el: Element) => collectFrame(el, "ActiveFieldOnly"),
  setFocused(el: Element) {
    focused = el;
  },
  execute: executeFill,
  readLogin,
  readFormUsername,
  isLoginRejected,
  watchRejection,
  /** The login of the form the inline menu was opened in (setFocused): another form on the page is not read. */
  readFocusedLogin: () => readLogin(focused instanceof HTMLInputElement && focused.isConnected ? focused.form : undefined),
  readIdentifier,
  isPasswordField: (el: Element) => el instanceof HTMLInputElement && passwordField(el),
  hasPasswordField: () => {
    const styles = new Map<Element, CSSStyleDeclaration>();
    return deepFields().some((el) => el instanceof HTMLInputElement && passwordField(el, styles) && isElementVisible(el, styles));
  },
};

export type PageApi = typeof api;

if (Reflect.get(globalThis, "warren") === undefined) Reflect.set(globalThis, "warren", api);

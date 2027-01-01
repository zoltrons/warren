// Unit and randomized safety-invariant tests for the pure-TS autofill engine (safe-regex, classify, plan).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ButtonDetails, CollectedPageDetails, FieldDetails } from "../shared/messages.ts";
import { analyzePage } from "./classify.ts";
import { inlineScope, planChangePassword, planFill } from "./plan.ts";
import { compileSafeRegex } from "./safe-regex.ts";

const field = (fieldId: number, type: string, htmlName: string, extra: Partial<FieldDetails> = {}): FieldDetails => ({
  fieldId,
  formId: 1,
  type,
  htmlName,
  dataAttributes: {},
  blockPath: [1],
  ...extra,
});

const button = (fieldId: number, text: string, isSubmit: boolean, extra: Partial<ButtonDetails> = {}): ButtonDetails => ({
  fieldId,
  formId: 1,
  text,
  isSubmit,
  blockPath: [1],
  ...extra,
});

const page = (fields: FieldDetails[], buttons: ButtonDetails[] = [], buttonsTruncated = false): CollectedPageDetails => ({
  origin: "https://example.test",
  forms: [{ formId: 1 }],
  fields,
  buttons,
  buttonsTruncated,
});

test("safe-regex handles standard regex features and repeated calls on the same instance", () => {
  const re = compileSafeRegex("^(?:user|acct)_\\d{2,4}\\b");
  assert.ok(re);
  assert.equal(re.test("USER_42"), true);
  assert.equal(re.test("acct_1234-extra"), true);
  assert.equal(re.test("acct_12345"), false);
  assert.equal(re.test("x_user_42"), false);

  const cls = compileSafeRegex("(?i)^[a-z][^0-9_]+$");
  assert.ok(cls);
  assert.equal(cls.test("Pin-Code"), true);
  assert.equal(cls.test("a1"), false);

  const turkish = compileSafeRegex("^İsim$");
  assert.ok(turkish);
  assert.equal(turkish.test("İsim"), true);
  assert.equal(turkish.test("isim"), true);
  assert.equal(compileSafeRegex("^isim$")?.test("İsim"), true);
  assert.equal(compileSafeRegex("[İa]")?.test("İ"), true);
});

test("safe-regex rejects unsupported or malformed syntax and finishes ReDoS patterns in linear time", () => {
  assert.equal(compileSafeRegex("(unclosed"), null);
  assert.equal(compileSafeRegex("[unclosed"), null);
  assert.equal(compileSafeRegex("(?=lookahead)a"), null);
  assert.equal(compileSafeRegex("(a)\\1"), null);
  assert.equal(compileSafeRegex("a{999}"), null);
  assert.equal(compileSafeRegex("(a{20}){20}"), null);

  // Nested repeats of nothing add no state, and must not add work either.
  const began = performance.now();
  assert.equal(compileSafeRegex(`${"(".repeat(12)}x{0}${"){32}".repeat(12)}a`)?.test("a"), true);
  assert.ok(performance.now() - began < 500);

  const hostile = compileSafeRegex("(a+)+$");
  assert.ok(hostile);
  const start = performance.now();
  assert.equal(hostile.test(`${"a".repeat(300)}!`), false);
  assert.equal(hostile.test("a".repeat(300)), true);
  assert.ok(performance.now() - start < 2000, "linear-time matcher should finish well under 2 s");
});

test("custom fields support prefixes, csv, regex, replacement priority, and page-load scope limits", () => {
  const p = page([
    field(1, "text", "username"),
    field(2, "password", "password"),
    field(3, "text", "member_code", { htmlId: "mc-1", placeholder: "Member #" }),
    field(4, "text", "search_query", { placeholder: "Search" }),
  ]);
  const plan = planFill(p, {
    kind: "login",
    customFields: ["id=regex=^mc-\\d+$", "name=csv=foo,username", "search_query"],
  });
  assert.deepEqual(
    plan.ops.map((o) => [o.fieldId, o.source]),
    [[1, "custom:1"], [3, "custom:0"], [2, "password"]],
  );

  // Page-load fill skips new-password fields even when custom field name matches.
  const changeForm = page([
    field(1, "text", "username"),
    field(2, "password", "current", { autocompleteType: "current-password" }),
    field(3, "password", "secret", { autocompleteType: "new-password" }),
  ]);
  const loadOps = planFill(changeForm, { kind: "login", onlyEmpty: true, customFields: ["secret"] }).ops;
  assert.equal(loadOps.some((o) => o.fieldId === 3), false);

  // Hostile regex custom field never hangs the planner.
  const evil = page([field(1, "text", `${"a".repeat(250)}!`)]);
  const t0 = performance.now();
  assert.deepEqual(planFill(evil, { kind: "form", keys: [], customFields: ["regex=(a+)+$"] }).ops, []);
  assert.ok(performance.now() - t0 < 2000);
});

test("card formats and textarea address rules match field constraints", () => {
  const p = page([
    field(1, "text", "cardnumber", { autocompleteType: "cc-number", maxLength: 16 }),
    field(2, "text", "exp", { autocompleteType: "cc-exp", maxLength: 4 }),
    field(3, "text", "exp2", { autocompleteType: "cc-exp", placeholder: "MM/YYYY" }),
    field(4, "text", "year", { autocompleteType: "cc-exp-year", maxLength: 2 }),
    field(5, "textarea", "address1", { autocompleteType: "address-line1" }),
    field(6, "textarea", "email", { autocompleteType: "email" }),
  ]);
  const plan = planFill(p, {
    kind: "form",
    keys: ["cc-number", "cc-exp", "cc-exp-year", "street-address", "address-line1", "email"],
  });
  assert.deepEqual(plan.ops, [
    { fieldId: 1, source: "cc-number", format: "digits" },
    { fieldId: 2, source: "cc-exp", format: "expCompact" },
    { fieldId: 3, source: "cc-exp", format: "expLong" },
    { fieldId: 4, source: "cc-exp-year", format: "yearShort" },
    { fieldId: 5, source: "street-address" },
  ]);
});

test("a second address line gets the second line, or nothing, never the whole address again", () => {
  const p = page([
    field(1, "text", "address1", { label: "Address 1" }),
    field(2, "text", "address2", { label: "Address 2 (optional)" }),
    field(3, "text", "f3", { label: "Adres 2" }),
    field(4, "text", "f4", { label: "Address (max 25 characters)" }),
    field(5, "textarea", "f5", { label: "Address" }),
  ]);
  const sources = (keys: string[]) => Object.fromEntries(planFill(p, { kind: "form", keys }).ops.map((o) => [o.fieldId, o.format ? `${o.source} ${o.format}` : o.source]));
  const one = ["address-line1", "street-address"];
  assert.deepEqual(sources(one), { 1: "address-line1", 4: "street-address oneLine", 5: "street-address" });
  const mail = page([field(1, "text", "f1", { label: "E-mail address 2" })]);
  assert.equal(planFill(mail, { kind: "form", keys: ["email", ...one] }).ops[0]?.source, "email");
  assert.deepEqual(sources([...one, "address-line2"]), { 1: "address-line1", 2: "address-line2", 3: "address-line2", 4: "street-address oneLine", 5: "street-address" });
});

test("a card's expiry follows the year the box shows, not only its length", () => {
  const formatOf = (placeholder: string, maxLength?: number) =>
    planFill(page([field(1, "tel", "exp", { autocompleteType: "cc-exp", placeholder, maxLength })]), { kind: "form", keys: ["cc-exp"] }).ops[0]?.format;
  for (const short of ["MM / YY", "AA / YY", "MM / JJ", "•• / ••", "12 / 28"]) assert.equal(formatOf(short, 7), undefined, short);
  for (const long of ["MM/YYYY", "MM/JJJJ", "12/2028", ""]) assert.equal(formatOf(long, 7), "expLong", long);
  assert.equal(formatOf("MM / YYYY", 9), "expLong");
});

test("autosubmit picks login buttons, refuses destructive submits, and respects truncation", () => {
  const loginFields = [field(1, "text", "username"), field(2, "password", "password")];
  const preferred = planFill(
    page(loginFields, [button(10, "Show password", false), button(11, "", true), button(12, "Sign in", true)]),
    { kind: "login", autosubmit: true },
  );
  assert.deepEqual(preferred.submit, { kind: "click", fieldId: 12, passwordFieldId: 2 });

  const destructive = planFill(
    page(loginFields, [button(10, "Delete account", true)]),
    { kind: "login", autosubmit: true },
  );
  assert.equal(destructive.submit, undefined);

  const forgotLink = planFill(
    page(loginFields, [button(10, "Forgot password?", false)]),
    { kind: "login", autosubmit: true },
  );
  assert.deepEqual(forgotLink.submit, { kind: "enter", fieldId: 2 });

  const truncated = planFill(page(loginFields, [], true), { kind: "login", autosubmit: true });
  assert.equal(truncated.submit, undefined);

  const pageLoad = planFill(
    page(loginFields, [button(12, "Sign in", true)]),
    { kind: "login", onlyEmpty: true, autosubmit: true },
  );
  assert.equal(pageLoad.submit, undefined);
});

// Deterministic PRNG for property-style safety invariant checks across random DOM shapes.
function makeRng(seed: number) {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 0x1_0000_0000);
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)] as T;
  const bool = () => next() < 0.5;
  return { next, pick, bool };
}

function randomPage(rng: ReturnType<typeof makeRng>): CollectedPageDetails {
  const types = ["text", "email", "password", "tel", "number", "search", "hidden", "checkbox"] as const;
  const names = ["username", "email", "password", "new_password", "otp", "totp", "cvv", "search", "custom_note", ""] as const;
  const acs = [undefined, "username", "email", "current-password", "new-password", "one-time-code", "cc-csc", "off"] as const;
  const maxLens = [undefined, 1, 6, 32] as const;
  const btnTexts = ["Sign in", "Log in", "Delete account", "Sign in with Google", "Cancel", ""] as const;
  const nFields = Math.floor(rng.next() * 10);
  const nBtns = Math.floor(rng.next() * 4);
  const fields: FieldDetails[] = Array.from({ length: nFields }, (_, i) => {
    const formId = rng.pick([undefined, 1, 2, 3]);
    return {
      fieldId: i + 1,
      ...(formId !== undefined ? { formId } : {}),
      type: rng.pick(types),
      htmlName: rng.pick(names),
      autocompleteType: rng.pick(acs),
      maxLength: rng.pick(maxLens),
      isHidden: rng.bool(),
      isReadOnly: rng.bool(),
      isDisabled: rng.bool(),
      isActive: rng.bool(),
      dataAttributes: {},
      blockPath: [formId ?? 99],
    };
  });
  const buttons: ButtonDetails[] = Array.from({ length: nBtns }, (_, i) => {
    const formId = rng.pick([undefined, 1, 2, 3]);
    return {
      fieldId: 100 + i,
      ...(formId !== undefined ? { formId } : {}),
      text: rng.pick(btnTexts),
      isSubmit: rng.bool(),
      isHidden: rng.bool(),
      blockPath: [formId ?? 99],
    };
  });
  return {
    origin: "https://example.test",
    forms: [{ formId: 1 }, { formId: 2 }, { formId: 3 }],
    fields,
    buttons,
    buttonsTruncated: rng.bool(),
  };
}

function checkPlanInvariants(p: CollectedPageDetails, onlyEmpty: boolean, passwordOnly: boolean, hasTotp: boolean, autosubmit: boolean): void {
  const plan = planFill(p, { kind: "login", onlyEmpty, passwordOnly, hasTotp, autosubmit, customFields: ["custom_note"] });
  const byId = new Map(p.fields.map((f) => [f.fieldId, f]));
  const seen = new Set<number>();
  for (const op of plan.ops) {
    assert.equal(seen.has(op.fieldId), false, `duplicate op for field ${op.fieldId}`);
    seen.add(op.fieldId);
    const f = byId.get(op.fieldId);
    assert.ok(f, "op targets existing field");
    assert.equal(Boolean(f.isHidden || f.isReadOnly || f.isDisabled), false, "never fills non-fillable field");
    if (f.autocompleteType === "one-time-code" || f.autocompleteType === "cc-csc") {
      assert.notEqual(op.source, "password", "never fills password into OTP or CVV");
    }
    if (f.maxLength === 1 && f.autocompleteType !== "current-password" && f.autocompleteType !== "new-password") {
      assert.notEqual(op.source, "password", "never fills password into 1-char segmented box");
    }
    if (onlyEmpty) assert.notEqual(f.autocompleteType, "new-password", "page load never fills new-password");
  }
  if (passwordOnly && plan.ops.some((o) => o.source === "username")) {
    assert.ok(plan.ops.some((o) => o.source === "password" || o.source.startsWith("custom:")));
  }
  if (onlyEmpty) assert.equal(plan.submit, undefined, "page load never emits submit");
  if (p.buttonsTruncated) assert.notEqual(plan.submit?.kind, "enter", "truncated buttons never emit enter");
  if (plan.submit?.kind === "click") {
    const btn = p.buttons.find((b) => b.fieldId === plan.submit?.fieldId);
    assert.ok(btn && !btn.isHidden, "click submit targets visible button");
  }
}

test("fill plans preserve all safety invariants across 256 generated DOMs", () => {
  const rng = makeRng(0x5eed1234);
  for (let i = 0; i < 256; i++) {
    checkPlanInvariants(randomPage(rng), rng.bool(), rng.bool(), rng.bool(), rng.bool());
  }
});

test("analyzePage classifies menu kinds, autocomplete=off, login first step, and masked CVV", () => {
  // Menu kinds + autocomplete=off override in login form.
  const loginRes = analyzePage(page([
    field(1, "text", "username", { autocompleteType: "off" }),
    field(2, "password", "password", { autocompleteType: "off" }),
    field(3, "text", "cardnumber", { autocompleteType: "cc-number" }),
    field(4, "text", "postal", { autocompleteType: "postal-code" }),
    field(5, "search", "q"),
  ]));
  assert.equal(loginRes.fields.find((f) => f.fieldId === 1)?.correctAutocompleteOff, true);
  assert.equal(loginRes.fields.find((f) => f.fieldId === 1)?.menu, "login");
  assert.equal(loginRes.fields.find((f) => f.fieldId === 2)?.menu, "login");
  assert.equal(loginRes.fields.find((f) => f.fieldId === 3)?.menu, "card");
  assert.equal(loginRes.fields.find((f) => f.fieldId === 4)?.menu, "identity");
  assert.equal(loginRes.fields.find((f) => f.fieldId === 5)?.menu, undefined);

  // Lone email box with Continue button is a login first step.
  const step1 = analyzePage(page([field(1, "email", "email")], [button(10, "Continue", true)]));
  assert.equal(step1.fields[0]?.menu, "login");

  // Masked CVV by placeholder designates Payment, not Login.
  const payment = analyzePage(page([field(1, "text", "code", { isMasked: true, placeholder: "CVV" })]));
  assert.equal(payment.forms.find((f) => f.formId === 1)?.designation, "Payment");
  assert.equal(payment.fields[0]?.menu, "card");

  // Instagram 2FA: a lone box labelled only "Code" is a standalone OTP; next to another text field it is not.
  const lone = analyzePage(page([field(1, "text", "", { htmlId: "_r_13_", label: "Code", autocompleteType: "off" })]));
  assert.equal(lone.fields[0]?.designation.autofillType, "OneTimeCode");
  assert.equal(lone.fields[0]?.menu, "login");
  const loneNumber = analyzePage(page([field(1, "number", "", { label: "Code" })]));
  assert.equal(loneNumber.fields[0]?.designation.autofillType, "OneTimeCode");
  const paired = analyzePage(page([field(1, "text", "", { label: "Code" }), field(2, "text", "", { label: "Name" })]));
  assert.notEqual(paired.fields[0]?.designation.autofillType, "OneTimeCode");
});

test("combined sign-in accepts an account, and email inputs never fall back to a person's name", () => {
  const email = field(1, "text", "name", { inputMode: "email", autocompleteType: "email", isActive: true });
  for (const label of ["Sign up or sign in", "Giriş yap veya kayıt ol"]) {
    const p = page([email], [button(2, label, true)]);
    assert.equal(analyzePage(p).fields[0]?.menu, "login");
    assert.deepEqual(planFill(p, { kind: "login" }).ops, [{ fieldId: 1, source: "username" }]);
    assert.deepEqual(planFill(p, { kind: "form", keys: ["name"] }).ops, []);
  }
  const signup = page([email], [button(2, "Sign up", true)]);
  assert.equal(analyzePage(signup).fields[0]?.menu, "identity");
  assert.deepEqual(planFill(signup, { kind: "form", keys: ["name", "email"] }).ops, [{ fieldId: 1, source: "email" }]);
});

test("a login form with a sign-up's marks is still a login; a sign-up with a login's marks is still a sign-up", () => {
  const user = field(1, "email", "email");
  const pass = (extra: Partial<FieldDetails> = {}) => field(2, "password", "password", { isActive: true, ...extra });
  const fresh = pass({ autocompleteType: "new-password" });
  const second = field(3, "password", "password2", { isHidden: true });
  const isSignup = (p: CollectedPageDetails) => analyzePage(p).fields.find((f) => f.fieldId === 2)?.signup === true;
  const logins: CollectedPageDetails[] = [
    page([user, fresh], [button(9, "Log in", true)]),
    page([user, fresh], [button(9, "Giriş Yap", true)]),
    page([user, pass(), second], [button(9, "Sign in", true)]),
    page([user, pass()], [button(9, "Log in", true), button(10, "Sign up", true)]),
    page([user, pass()], [button(8, "Show", true), button(9, "Log in", true), button(10, "Create account", true)]),
    { ...page([user, pass()], [button(9, "Log in", true)]), forms: [{ formId: 1, action: "/register-or-login" }] },
    { ...page([{ ...user, formId: undefined }, { ...fresh, formId: undefined }], [button(9, "Log in", false, { formId: undefined })]), forms: [] },
  ];
  logins.forEach((p, i) => assert.equal(isSignup(p), false, `login ${i}`));
  assert.deepEqual(planFill(logins[0]!, { kind: "login" }).ops, [{ fieldId: 1, source: "username" }, { fieldId: 2, source: "password" }]);
  const signups: CollectedPageDetails[] = [
    page([user, fresh], [button(9, "Continue", true)]),
    page([user, fresh], [button(9, "Go", true)]),
    page([user, fresh], [button(9, "Create account", true), button(10, "Sign in", true)]),
    page([user, fresh], [button(8, "Sign in with Google", true), button(9, "Continue", true)]),
    page([user, fresh], [button(9, "Reset password and sign in", true)]),
    page([user, fresh], [button(9, "Continue", true), button(10, "Sign in", false)]),
    page([user, fresh], [button(9, "Continue", true), button(10, "Sign in", true)]),
    page([user, pass(), { ...second, isHidden: false }], [button(9, "Sign in", true)]),
    page([user, pass()], [button(9, "Kayıt ol", true)]),
  ];
  signups.forEach((p, i) => assert.equal(isSignup(p), true, `sign-up ${i}`));
});

test("only a complete, focused code group takes a TOTP and nothing else", () => {
  const cells = Array.from({ length: 6 }, (_, i) => field(i, "text", "digit", {
    inputMode: "numeric", maxLength: 1, isActive: i === 3,
  }));
  const p = page(cells);
  const intent = { kind: "login", hasTotp: true, autosubmit: true, customFields: ["digit"] } as const;
  assert.ok(analyzePage(p).fields.every((f) => f.menu === "login" && !f.signup));
  assert.deepEqual(planFill(p, intent), { ops: cells.map(({ fieldId }) => ({ fieldId, source: "totp" })) });
  assert.deepEqual(planFill(p, { kind: "login", hasTotp: true, onlyEmpty: true }).ops, []);
  assert.deepEqual(planFill(p, { kind: "login", customFields: ["digit"] }).ops, []);
  for (const bad of [{ isHidden: true }, { isDisabled: true }, { autocompleteType: "cc-csc" }, { htmlId: "captcha" }]) {
    const mixed = page(cells.map((d, i) => i === 1 ? { ...d, ...bad } : d));
    assert.ok(!analyzePage(mixed).fields.some((f) => f.designation.autofillType === "OneTimeCode"));
  }
});

test("numeric MFA challenge can advertise its purpose through a data attribute", () => {
  const code = field(1, "text", "", { formId: undefined, inputMode: "numeric", dataAttributes: { testid: "mfa-code-input" } });
  assert.equal(analyzePage(page([code])).fields[0]?.designation.autofillType, "OneTimeCode");
});

test("paste-friendly and masked split OTPs never receive a login password", () => {
  const pasteFirst = Array.from({ length: 6 }, (_, i) => field(i, "text", "digit", {
    inputMode: "numeric", maxLength: i === 0 ? 6 : 1, isActive: i === 0,
  }));
  assert.deepEqual(planFill(page(pasteFirst), { kind: "login", hasTotp: true }).ops, pasteFirst.map(({ fieldId }) => ({ fieldId, source: "totp" })));
  const masked = Array.from({ length: 6 }, (_, i) => field(i, "password", "pin", {
    inputMode: "numeric", maxLength: 1, isActive: i === 2,
  }));
  assert.ok(analyzePage(page(masked)).fields.every((f) => f.designation.autofillType === "OneTimeCode"));
  assert.deepEqual(planFill(page(masked), { kind: "login" }).ops, []);
  assert.deepEqual(planFill(page(masked), { kind: "login", hasTotp: true }).ops, masked.map(({ fieldId }) => ({ fieldId, source: "totp" })));
});

test("form-less login directly under body still pairs and validates in inlineScope", () => {
  const p: CollectedPageDetails = {
    origin: "https://example.test",
    forms: [],
    fields: [
      field(1, "email", "email", { formId: undefined, blockPath: [], autocompleteType: "email", isActive: true }),
      field(2, "password", "password", { formId: undefined, blockPath: [] }),
    ],
    buttons: [],
  };
  assert.equal(analyzePage(p).fields[0]?.menu, "login");
  const scoped = inlineScope(p, { frameId: 0, fieldId: 1, kind: "login", signup: false });
  assert.ok(scoped);
  assert.deepEqual(planFill(scoped, { kind: "login" }).ops, [
    { fieldId: 1, source: "username" }, { fieldId: 2, source: "password" },
  ]);
});

test("an inline pick stays on its original field and form, including custom fields", () => {
  const p = page([
    field(1, "text", "username", { isActive: true, autocompleteType: "username" }),
    field(2, "text", "member"),
    field(3, "text", "member", { formId: 2 }),
    field(4, "password", "password", { formId: 2 }),
  ]);
  p.forms.push({ formId: 2 });
  const target = { frameId: 0, fieldId: 1, formId: 1, kind: "login", signup: false } as const;
  const scoped = inlineScope(p, target);
  assert.ok(scoped);
  assert.deepEqual(planFill(scoped, { kind: "login", customFields: ["member"] }).ops, [
    { fieldId: 2, source: "custom:0" }, { fieldId: 1, source: "username" },
  ]);
  for (const changed of [{ fieldId: 8 }, { formId: 2 }, { kind: "card" }, { autofillType: "OneTimeCode" }] as const) {
    assert.equal(inlineScope(p, { ...target, ...changed }), undefined);
  }
  assert.equal(inlineScope(page(p.fields.slice(1)), target), undefined);
});

test("a manual fill confines custom fields to the chosen login and skips personal data as usernames", () => {
  const p = page([
    field(1, "text", "name", { autocompleteType: "given-name" }),
    field(2, "text", "address", { autocompleteType: "street-address" }),
    field(3, "password", "password"),
    field(4, "text", "token", { formId: 2 }),
  ]);
  assert.deepEqual(planFill(p, { kind: "login", customFields: ["token"] }).ops, [{ fieldId: 3, source: "password" }]);
  const identity = page([field(1, "text", "full-name", { autocompleteType: "family-name" })]);
  assert.deepEqual(planFill(identity, { kind: "form", keys: ["name"] }).ops, []);
  const userName = page([field(1, "text", "login", { placeholder: "User name" }), field(2, "password", "password")]);
  assert.deepEqual(planFill(userName, { kind: "login" }).ops, [{ fieldId: 1, source: "username" }, { fieldId: 2, source: "password" }]);
});

test("autosubmit stays off for sign-up and password changes", () => {
  const current = field(1, "password", "current", { autocompleteType: "current-password" });
  const fresh = field(2, "password", "confirm", { autocompleteType: "new-password" });
  const intent = { kind: "login", autosubmit: true } as const;
  assert.equal(planFill(page([fresh]), intent).submit, undefined);
  const change = planFill(page([current, fresh], [button(9, "Continue", true)]), intent);
  assert.deepEqual(change, { ops: [{ fieldId: 1, source: "password" }] });
});

test("classify and plan handle active form, numeric username, hidden password, and Turkish buttons", () => {
  // Active form wins on user fill, ignored on page load.
  const twoForms: CollectedPageDetails = {
    origin: "https://example.test",
    forms: [{ formId: 1 }, { formId: 2 }],
    fields: [
      field(1, "text", "user", { formId: 1, blockPath: [1] }),
      field(2, "password", "pass", { formId: 1, blockPath: [1] }),
      field(3, "text", "user2", { formId: 2, blockPath: [2] }),
      field(4, "password", "pass2", { formId: 2, blockPath: [2], isActive: true }),
    ],
    buttons: [],
  };
  assert.equal(planFill(twoForms, { kind: "login" }).ops.some((o) => o.fieldId === 4), true);
  assert.equal(planFill(twoForms, { kind: "login", onlyEmpty: true }).ops.some((o) => o.fieldId === 2), true);

  // Numeric input is chosen as username only right before password.
  const numLogin = planFill(page([field(1, "number", "acct"), field(2, "password", "pass")]), { kind: "login" });
  assert.deepEqual(numLogin.ops.map((o) => [o.fieldId, o.source]), [[1, "username"], [2, "password"]]);
  const numAlone = planFill(page([field(1, "number", "qty")]), { kind: "login" });
  assert.deepEqual(numAlone.ops, []);

  // Hidden password connects the username in a two-step form without filling the hidden box.
  const twoStep = page([field(1, "text", "username"), field(2, "password", "password", { isHidden: true })]);
  assert.equal(analyzePage(twoStep).fields.find((f) => f.fieldId === 1)?.connected, true);
  assert.deepEqual(planFill(twoStep, { kind: "login" }).ops.map((o) => o.fieldId), [1]);
  assert.deepEqual(planFill(twoStep, { kind: "login", onlyEmpty: true }).ops, []);

  // Turkish uppercase submit and destructive buttons.
  const trFields = [field(1, "text", "email"), field(2, "password", "parola")];
  assert.deepEqual(
    planFill(page(trFields, [button(10, "GİRİŞ YAP", true)]), { kind: "login", autosubmit: true }).submit,
    { kind: "click", fieldId: 10, passwordFieldId: 2 },
  );
  assert.equal(
    planFill(page(trFields, [button(10, "HESABI SİL", true)]), { kind: "login", autosubmit: true }).submit,
    undefined,
  );
});

test("worst-case regex custom fields and 256 formless fields stay bounded in time", () => {
  const bigFields = Array.from({ length: 256 }, (_, i) =>
    field(i + 1, "text", "b".repeat(300), {
      htmlId: "a".repeat(300),
      placeholder: "c".repeat(300),
      label: "d".repeat(300),
      labelAria: "e".repeat(300),
      labelBefore: "f".repeat(300),
      labelAfter: "g".repeat(300),
    }),
  );
  const rules = Array.from({ length: 50 }, () => `regex=${"(a|b|c|d)*".repeat(4)}`);
  const t0 = performance.now();
  planFill(page(bigFields), { kind: "form", keys: [], customFields: rules });
  assert.ok(performance.now() - t0 < 2000, "custom field regex budget must prevent SW stalls");

  const formless: CollectedPageDetails = {
    origin: "https://example.test",
    forms: [],
    fields: Array.from({ length: 256 }, (_, i) => ({
      fieldId: i + 1,
      type: "email",
      htmlName: "email",
      dataAttributes: {},
      blockPath: Array.from({ length: 32 }, (_, j) => i * 32 + j + 1),
    })),
    buttons: [],
  };
  const t1 = performance.now();
  analyzePage(formless);
  assert.ok(performance.now() - t1 < 2000, "256 formless fields analyzePage must stay fast");
});

test("a guided password change fills boxes by their autocomplete token: new and confirm, then the current one", () => {
  const p = page([
    field(1, "text", "user", { autocompleteType: "username" }),
    field(2, "password", "old", { autocompleteType: "current-password" }),
    field(3, "password", "new", { autocompleteType: "new-password" }),
    field(4, "password", "again", { autocompleteType: "new-password" }),
    field(5, "password", "unmarked"),
  ]);
  assert.deepEqual(planFill(p, { kind: "form", keys: ["new-password"] }).ops, [{ fieldId: 3, source: "new-password" }, { fieldId: 4, source: "new-password" }]);
  assert.deepEqual(planFill(p, { kind: "form", keys: ["current-password"] }).ops, [{ fieldId: 2, source: "current-password" }]);
  const cp = planChangePassword(p);
  assert.equal(cp.kind, "match");
  assert.deepEqual(cp.plan.newOps, [{ fieldId: 3, source: "new-password" }, { fieldId: 4, source: "new-password" }]);
  assert.deepEqual(cp.plan.currentOps, [{ fieldId: 2, source: "current-password" }]);
});

test("planChangePassword restricts filling to one unambiguous change form and skips login, signup, and ambiguous forms", () => {
  const multi: CollectedPageDetails = {
    origin: "https://site.test",
    forms: [{ formId: 1, action: "/login" }, { formId: 2, action: "/password" }, { formId: 3, action: "/signup" }],
    fields: [
      field(1, "text", "u", { formId: 1, autocompleteType: "username" }),
      field(2, "password", "p", { formId: 1, autocompleteType: "current-password" }),
      field(3, "password", "cur", { formId: 2, autocompleteType: "current-password" }),
      field(4, "password", "new", { formId: 2, autocompleteType: "new-password" }),
      field(5, "password", "confirm_password", { formId: 2 }),
      field(6, "email", "email", { formId: 3, autocompleteType: "email" }),
      field(7, "password", "reg_pw", { formId: 3, autocompleteType: "new-password" }),
    ],
    buttons: [button(8, "Sign up", true, 3)],
  };
  const hit = planChangePassword(multi);
  assert.equal(hit.kind, "match");
  assert.equal(hit.plan.formId, 2);
  assert.deepEqual(hit.plan.newOps, [{ fieldId: 4, source: "new-password" }, { fieldId: 5, source: "new-password" }]);
  assert.deepEqual(hit.plan.currentOps, [{ fieldId: 3, source: "current-password" }]);

  // Re-authenticated change form (no current-password, hidden username): accepted.
  const reauthed = page([
    field(1, "text", "user", { autocompleteType: "username", isHidden: true }),
    field(2, "password", "new", { autocompleteType: "new-password" }),
    field(3, "password", "rep", { autocompleteType: "new-password" }),
  ], [button(4, "Save password", true)]);
  const reauthHit = planChangePassword(reauthed);
  assert.equal(reauthHit.kind, "match");
  assert.deepEqual(reauthHit.plan.newOps.map((o) => o.fieldId), [2, 3]);
  assert.deepEqual(reauthHit.plan.currentOps, []);

  // Signup form alone (fillable email or signup button, no current-password): skipped.
  const signup = page([
    field(1, "email", "email", { autocompleteType: "email" }),
    field(2, "password", "pw", { autocompleteType: "new-password" }),
    field(3, "password", "rep", { autocompleteType: "new-password" }),
  ], [button(4, "Create account", true)]);
  assert.deepEqual(planChangePassword(signup), { kind: "none" });
  const signupWords = page([
    field(1, "password", "pw", { autocompleteType: "new-password" }),
  ], [button(2, "Create account", true)]);
  assert.deepEqual(planChangePassword(signupWords), { kind: "none" });

  // Two change-password forms in one frame: ambiguous.
  const twoChanges: CollectedPageDetails = {
    origin: "https://site.test",
    forms: [{ formId: 1 }, { formId: 2 }],
    fields: [
      field(1, "password", "c1", { formId: 1, autocompleteType: "current-password" }),
      field(2, "password", "n1", { formId: 1, autocompleteType: "new-password" }),
      field(3, "password", "c2", { formId: 2, autocompleteType: "current-password" }),
      field(4, "password", "n2", { formId: 2, autocompleteType: "new-password" }),
    ],
    buttons: [],
  };
  assert.deepEqual(planChangePassword(twoChanges), { kind: "ambiguous" });

  // Two new-password-only forms: ambiguous.
  const twoNewOnly: CollectedPageDetails = {
    origin: "https://site.test",
    forms: [{ formId: 1 }, { formId: 2 }],
    fields: [
      field(1, "password", "n1", { formId: 1, autocompleteType: "new-password" }),
      field(2, "password", "n2", { formId: 2, autocompleteType: "new-password" }),
    ],
    buttons: [],
  };
  assert.deepEqual(planChangePassword(twoNewOnly), { kind: "ambiguous" });

  // Three new-password boxes or two current-password boxes in one form: ambiguous.
  assert.deepEqual(planChangePassword(page([
    field(1, "password", "n1", { autocompleteType: "new-password" }),
    field(2, "password", "n2", { autocompleteType: "new-password" }),
    field(3, "password", "n3", { autocompleteType: "new-password" }),
  ])), { kind: "ambiguous" });
  assert.deepEqual(planChangePassword(page([
    field(1, "password", "c1", { autocompleteType: "current-password" }),
    field(2, "password", "c2", { autocompleteType: "current-password" }),
    field(3, "password", "n1", { autocompleteType: "new-password" }),
  ])), { kind: "ambiguous" });

  // Formless blocks keep current-password inside the change block only.
  const formless: CollectedPageDetails = {
    origin: "https://site.test",
    forms: [],
    fields: [
      field(1, "password", "other", { formId: undefined, blockPath: [10], autocompleteType: "current-password" }),
      field(2, "password", "cur", { formId: undefined, blockPath: [20], autocompleteType: "current-password" }),
      field(3, "password", "next", { formId: undefined, blockPath: [20], autocompleteType: "new-password" }),
    ],
    buttons: [],
  };
  const formlessHit = planChangePassword(formless);
  assert.equal(formlessHit.kind, "match");
  assert.deepEqual(formlessHit.plan.newOps.map((o) => o.fieldId), [3]);
  assert.deepEqual(formlessHit.plan.currentOps.map((o) => o.fieldId), [2]);
});

test("a generated password goes to the new boxes of a change form, wherever the user is; never to the one in use", () => {
  const pw = (id: number, name: string, ac?: string) => field(id, "password", name, ac ? { autocompleteType: ac } : {});
  const filled = (fields: FieldDetails[], active: number) =>
    planFill(page(fields.map((f) => ({ ...f, isActive: f.fieldId === active })), [button(9, "Save", true)]), { kind: "login", passwordOnly: true, generated: true }).ops.map((o) => o.fieldId);
  const forms: [FieldDetails[], number[]][] = [
    [[pw(1, "a", "current-password"), pw(2, "b", "new-password"), pw(3, "c", "new-password")], [2, 3]],
    [[pw(1, "current_password"), pw(2, "new_password"), pw(3, "confirm_password")], [2, 3]],
    [[pw(1, "password"), pw(2, "new_password"), pw(3, "confirm_password")], [2, 3]],
    [[pw(1, "confirm_current_password"), pw(2, "new_password"), pw(3, "repeat_password")], [2, 3]],
    [[pw(1, "eski_sifre"), pw(2, "yeni_sifre")], [2]],
    [[pw(1, "cur", "current-password"), pw(2, "new", "new-password"), pw(3, "rep")], [2, 3]],
    [[pw(1, "a", "current-password"), pw(2, "password"), pw(3, "password2")], [2, 3]],
    [[pw(1, "old_password"), pw(2, "password"), pw(3, "confirm_password")], [2, 3]],
    [[pw(1, "a", "new-password"), pw(2, "b", "new-password"), pw(3, "current_password")], [1, 2]],
    // Sign-ups, whose first box does not say "new", and a login form: as before.
    [[pw(1, "password"), pw(2, "confirm_password")], [1, 2]],
    [[pw(1, "a", "new-password"), pw(2, "b", "new-password")], [1, 2]],
    [[pw(1, "password", "current-password")], [1]],
  ];
  for (const [fields, want] of forms) for (const f of fields) assert.deepEqual(filled(fields, f.fieldId), want, `${fields.map((x) => x.htmlName).join()} at ${f.htmlName}`);
  // Two boxes and no word for the first: the box the user is in says which form it is.
  assert.deepEqual(filled([pw(1, "password"), pw(2, "new_password")], 2), [2]);
  // A saved login still goes to the one in use.
  assert.deepEqual(planFill(page([pw(1, "current_password"), pw(2, "new_password"), pw(3, "confirm_password")]), { kind: "login", passwordOnly: true }).ops.map((o) => o.fieldId), [1]);
});

test("Turkish checkout card form with split 4-digit PAN boxes and Ay/Yıl selects plans every card field and opens card menu", () => {
  const p = page([
    field(1, "text", "accountAliasName", { htmlId: "accountAliasName", placeholder: "Kartım", maxLength: 20 }),
    field(2, "text", "name", { htmlId: "masterCardNameSurname", label: "Kart Üzerindeki Ad Soyad", maxLength: 100 }),
    field(3, "tel", "rtaPan01", { htmlId: "rtaPan01", label: "Kart Numarası", maxLength: 4, autocompleteType: "off" }),
    field(4, "tel", "rtaPan02", { htmlId: "rtaPan02", label: "Kart Numarası", maxLength: 4, autocompleteType: "off" }),
    field(5, "tel", "rtaPan03", { htmlId: "rtaPan03", label: "Kart Numarası", maxLength: 4, autocompleteType: "off" }),
    field(6, "tel", "rtaPan04", { htmlId: "rtaPan04", label: "Kart Numarası", maxLength: 4, autocompleteType: "off" }),
    field(7, "select", "expiryDate01", { htmlId: "expiryDate01", label: "Ay" }),
    field(8, "select", "expiryDate02", { htmlId: "expiryDate02", label: "Yıl" }),
    field(9, "tel", "cvc", { htmlId: "cvc", label: "CVC2", placeholder: "000", maxLength: 3 }),
  ]);
  const analyzed = analyzePage(p);
  assert.equal(analyzed.forms.find((f) => f.formId === 1)?.designation, "Payment");
  for (const id of [2, 3, 4, 5, 6, 9]) assert.equal(analyzed.fields.find((f) => f.fieldId === id)?.menu, "card", `field ${id}`);
  assert.equal(analyzed.fields.find((f) => f.fieldId === 1)?.menu, undefined);

  const plan = planFill(p, { kind: "form", keys: ["cc-name", "cc-number", "cc-exp-month", "cc-exp-year", "cc-exp", "cc-csc"] });
  assert.deepEqual(plan.ops, [
    { fieldId: 2, source: "cc-name" },
    { fieldId: 3, source: "cc-number", slice: [0, 4] },
    { fieldId: 4, source: "cc-number", slice: [4, 8] },
    { fieldId: 5, source: "cc-number", slice: [8, 12] },
    { fieldId: 6, source: "cc-number", slice: [12, 16] },
    { fieldId: 7, source: "cc-exp-month" },
    { fieldId: 8, source: "cc-exp-year" },
    { fieldId: 9, source: "cc-csc" },
  ]);
});

test("formless split wrappers pair username + password, while skipping newsletter blocks", () => {
  const splitShadow: CollectedPageDetails = {
    origin: "https://site.test",
    forms: [],
    fields: [
      field(1, "text", "username", { formId: undefined, blockPath: [10] }),
      field(2, "password", "password", { formId: undefined, blockPath: [20] }),
    ],
    buttons: [],
  };
  assert.deepEqual(planFill(splitShadow, { kind: "login" }).ops, [
    { fieldId: 1, source: "username" },
    { fieldId: 2, source: "password" },
  ]);

  const newsletterBeforePass: CollectedPageDetails = {
    origin: "https://site.test",
    forms: [],
    fields: [
      field(1, "email", "email", { formId: undefined, blockPath: [10], placeholder: "Subscribe to our newsletter" }),
      field(2, "password", "password", { formId: undefined, blockPath: [20] }),
    ],
    buttons: [],
  };
  assert.deepEqual(planFill(newsletterBeforePass, { kind: "login" }).ops, [
    { fieldId: 2, source: "password" },
  ]);

  const multiFieldProfileBeforeModal: CollectedPageDetails = {
    origin: "https://site.test",
    forms: [],
    fields: [
      field(1, "text", "first_name", { formId: undefined, blockPath: [10] }),
      field(2, "email", "email", { formId: undefined, blockPath: [10] }),
      field(3, "password", "password", { formId: undefined, blockPath: [20] }),
    ],
    buttons: [],
  };
  assert.deepEqual(planFill(multiFieldProfileBeforeModal, { kind: "login" }).ops, [
    { fieldId: 3, source: "password" },
  ]);
});

test("HTML5 url username is accepted on login forms and menu, ignored on non-login forms", () => {
  const urlLogin = page([
    field(1, "url", "uname"),
    field(2, "password", "pword"),
  ]);
  assert.deepEqual(planFill(urlLogin, { kind: "login" }).ops, [
    { fieldId: 1, source: "username" },
    { fieldId: 2, source: "password" },
  ]);
  assert.equal(analyzePage(urlLogin).fields[0]?.menu, "login");

  const strayUrl = page([
    field(1, "url", "website"),
  ]);
  assert.deepEqual(planFill(strayUrl, { kind: "login" }).ops, []);
  assert.equal(analyzePage(strayUrl).fields[0]?.menu, undefined);
});

test("explicit fill handles text-type password fields, but page-load fill and password hints stay untouched", () => {
  const textPass = page([
    field(1, "text", "username_field"),
    field(2, "text", "password_field"),
  ]);
  assert.deepEqual(planFill(textPass, { kind: "login" }).ops, [
    { fieldId: 1, source: "username" },
    { fieldId: 2, source: "password" },
  ]);
  assert.deepEqual(planFill(textPass, { kind: "login", onlyEmpty: true }).ops, []);

  const hintField = page([
    field(1, "text", "username"),
    field(2, "text", "password_hint", { label: "Password hint" }),
  ]);
  assert.deepEqual(planFill(hintField, { kind: "login" }).ops, [
    { fieldId: 1, source: "username" },
  ]);
});

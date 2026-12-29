// What the inline generator panel generates for: the constraints analyzeFocus reads.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePageDetails } from "../shared/messages.ts";
import { analyzeFocus } from "./engine.ts";

const field = (fieldId: number, extra: Record<string, unknown>) => ({ fieldId, formId: 1, type: "password", dataAttributes: {}, blockPath: [1], ...extra });

test("password constraints: only the new-password fields size the password, a PIN box does not", async () => {
  const details = parsePageDetails({
    origin: "https://site.test",
    forms: [{ formId: 1, htmlName: "signup", action: "/register" }],
    fields: [
      field(1, { type: "email", htmlName: "email", autocompleteType: "email", isActive: true }),
      field(2, { htmlName: "password", autocompleteType: "new-password", maxLength: 32, minLength: 10, passwordRules: "required: digit; allowed: lower" }),
      field(3, { htmlName: "confirm", autocompleteType: "new-password", maxLength: 24 }),
      field(4, { htmlName: "pin", autocompleteType: "one-time-code", maxLength: 4 }),
      field(5, { htmlName: "other-form", formId: 2, autocompleteType: "new-password", maxLength: 8 }),
    ],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(details)).password, { rules: "required: digit; allowed: lower", minLength: 10, maxLength: 24 });
});

test("password constraints: passwordrules count on any password field, lengths only on new-password ones", async () => {
  const details = parsePageDetails({
    origin: "https://site.test",
    forms: [{ formId: 1 }],
    fields: [field(1, { htmlName: "code", autocompleteType: "one-time-code", maxLength: 1, isActive: true }), field(2, { htmlName: "x", passwordRules: "minlength: 12", autocompleteType: "one-time-code" })],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(details)).password, { rules: "minlength: 12" });
});

test("password constraints: revealed (type=text + new-password) and CSS-masked new-password fields are included", async () => {
  const details = parsePageDetails({
    origin: "https://site.test",
    forms: [{ formId: 1, action: "/signup" }],
    fields: [
      field(1, { type: "email", htmlName: "email", autocompleteType: "email", isActive: true }),
      field(2, { type: "text", htmlName: "pw", autocompleteType: "new-password", minLength: 12, maxLength: 40, passwordRules: "required: upper" }),
      field(3, { type: "text", htmlName: "confirm", isMasked: true, maxLength: 30 }),
    ],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(details)).password, { rules: "required: upper", minLength: 12, maxLength: 30 });
});

test("password constraints: formless password bounds stay scoped to the focused field's block", async () => {
  const details = parsePageDetails({
    origin: "https://site.test",
    forms: [],
    fields: [
      field(1, { formId: undefined, blockPath: [10], type: "text", htmlName: "pw", autocompleteType: "new-password", minLength: 12, maxLength: 40, isActive: true }),
      field(2, { formId: undefined, blockPath: [20], type: "text", htmlName: "other", autocompleteType: "new-password", maxLength: 8 }),
    ],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(details)).password, { minLength: 12, maxLength: 40 });
});

test("password constraints: a sign-up's first box (read as the current password) and validation attributes size it, the form's words add classes", async () => {
  // eleman.net: only the confirm box reads as new; the first holds minlength/maxlength, the form the checklist.
  const eleman = parsePageDetails({
    origin: "https://www.eleman.net",
    forms: [{ formId: 1, text: "Şifre en az 8, en fazla 20 karakter uzunluğunda olmalıdır. Şifre en az 3 rakam ve en az 3 harf içermelidir." }],
    fields: [
      field(1, { htmlName: "form[sifre]", htmlId: "kpass", minLength: 8, maxLength: 20, placeholder: "Şifreniz", labelAria: "En az 6-20 karakter harf ve rakamlardan oluşmalıdır.", isActive: true }),
      field(2, { htmlName: "form[sifre_tekrar]", htmlId: "kpass_tekrar", placeholder: "Şifreniz (Tekrar)", dataAttributes: { ruleEqualto: "#kpass" } }),
    ],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(eleman)).password, {
    minLength: 8, maxLength: 20, text: { special: "refused", minLength: 8, maxLength: 20, digit: 3, letter: 3 },
  });
  // ÖSYM (ASP.NET) and enuygun (jQuery Validate) keep their limits in data attributes.
  const attrs = parsePageDetails({
    origin: "https://site.test",
    forms: [{ formId: 1 }],
    fields: [
      field(1, { htmlName: "Sifre", autocompleteType: "new-password", dataAttributes: { valLengthMin: "6", valLengthMax: "16" }, isActive: true }),
      field(2, { htmlName: "repeat", autocompleteType: "new-password", dataAttributes: { ruleMinlength: "8" } }),
    ],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(attrs)).password, { minLength: 8, maxLength: 16 });
  // A login form (no new password) gets nothing from its words.
  const login = parsePageDetails({
    origin: "https://site.test",
    forms: [{ formId: 1, text: "Şifre en az 8 karakter" }],
    fields: [field(1, { htmlName: "password", autocompleteType: "current-password", isActive: true })],
    buttons: [],
  });
  assert.equal((await analyzeFocus(login)).password, undefined);
});

test("password constraints: a PIN box drawn as a password does not cap the length, another field's words do not shorten it", async () => {
  const details = parsePageDetails({
    origin: "https://bank.test",
    forms: [{ formId: 1, text: "Kullanıcı adınız en fazla 10 karakter olabilir, harf ve rakamlardan oluşmalıdır. Şifre en az 1 rakam içermelidir." }],
    fields: [
      field(1, { type: "text", htmlName: "username" }),
      field(2, { htmlName: "password", autocompleteType: "new-password", isActive: true }),
      field(3, { htmlName: "password2", autocompleteType: "new-password" }),
      field(4, { htmlName: "pin", maxLength: 4, placeholder: "Telefon PIN" }),
      field(5, { htmlName: "pin2", dataAttributes: { valLengthMax: "4" } }),
    ],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(details)).password, { text: { digit: 1 } });
});

test("password constraints: an explicit current-password box's legacy maxlength does not cap the new password", async () => {
  const details = parsePageDetails({
    origin: "https://site.test",
    forms: [{ formId: 1 }],
    fields: [
      field(1, { htmlName: "old", autocompleteType: "current-password", maxLength: 10 }),
      field(2, { htmlName: "new", autocompleteType: "new-password", minLength: 12, maxLength: 32, isActive: true }),
      field(3, { htmlName: "rep", autocompleteType: "new-password", maxLength: 32 }),
    ],
    buttons: [],
  });
  assert.deepEqual((await analyzeFocus(details)).password, { minLength: 12, maxLength: 32 });
});

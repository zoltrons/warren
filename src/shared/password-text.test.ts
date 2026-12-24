// The rule sentences below are verbatim from Turkish sign-up forms (December 2026 survey of 24 sites).
import assert from "node:assert/strict";
import { test } from "node:test";
import { textRules } from "./password-text.ts";

test("text rules: Turkish sign-up checklists, hints and validation messages", () => {
  assert.deepEqual(
    textRules([
      "En az 6-20 karakter harf ve rakamlardan oluşmalıdır.",
      "Şifre en az 8, en fazla 20 karakter uzunluğunda olmalıdır. Şifre en az 3 rakam ve en az 3 harf içermelidir. Şifre kolay kelimeler içermemelidir (ör. asd, 123, doğum tarihi). Şifre büyük-küçük harfe duyarlı olmalıdır.",
    ]),
    { special: "refused", minLength: 8, maxLength: 20, digit: 3, letter: 3 },
  );
  assert.deepEqual(textRules(["8-15 karakter", "En az 1 rakam (0-9)"]), { minLength: 8, maxLength: 15, digit: 1 });
  assert.deepEqual(
    textRules(["En az 8 karakter uzunluğunda olmalıdır", "Parolanız en az 1 küçük harf içermelidir.", "Parolanız en az 1 numara içermelidir.", "Parolanız en az 1 büyük harf içermelidir."]),
    { minLength: 8, lower: 1, digit: 1, upper: 1 },
  );
  assert.deepEqual(textRules(["* Lütfen en az 8 karakter, 1 büyük harf ve 1 rakam giriniz"]), { minLength: 8, upper: 1, digit: 1 });
  assert.deepEqual(
    textRules(["Şifreniz en az 8 karakter uzunlukta olmalı ve en az 1 sayı, 1 büyük harf, 1 küçük harf ve harf olmayan bir karakter(!#$ gibi) içermeli. Örn: Ab.12345678#**"]),
    { special: "required", minLength: 8, digit: 1, upper: 1, lower: 1 },
  );
  assert.deepEqual(textRules(["6 Karakter", "1 Rakam"]), { minLength: 6, digit: 1 });
  assert.deepEqual(textRules(["Şifre alanı en az 6 en fazla 16 karakter uzunluğunda olmalıdır."]), { minLength: 6, maxLength: 16 });
  assert.deepEqual(textRules(["şifre en az 8 karakter", "rakam içermelidir."]), { minLength: 8, digit: 1 });
});

test("text rules: English phrasings, and text that states no password rule", () => {
  assert.deepEqual(
    textRules(["Must be 8 to 64 characters", "Must contain at least one uppercase letter", "At least 2 numbers", "No special characters allowed"]),
    { special: "refused", minLength: 8, maxLength: 64, upper: 1, digit: 2 },
  );
  assert.deepEqual(
    textRules(["Şifrelerin büyük-küçük harfe duyarlı olduğunu unutmayın", "Cep Telefonu (5xx) xxx xx xx", "Kullanıcı adı en az 3 karakter", "Hakkımda en fazla 500 karakter", "Telefon 10 rakam"]),
    {},
  );
});

test("a page's long run of white space costs no time, and rules next to it are still read", () => {
  const started = performance.now();
  assert.deepEqual(textRules([`5${" ".repeat(300_000)}`, "8 - 20 karakter"]), { minLength: 8, maxLength: 20 });
  assert.ok(performance.now() - started < 500);
});

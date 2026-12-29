import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePageRequest } from "../shared/messages.ts";
import { capIdentityPayload, isCapturableField, isSubmitLabel, parseExpiry } from "./form-capture.ts";
import { isRejectionMessage } from "./submit-reject.ts";

test("parseExpiry handles MM/YY, MM/YYYY, hyphens, spaces, and rejects invalid months", () => {
  assert.deepEqual(parseExpiry("04/29"), { month: "4", year: "2029" });
  assert.deepEqual(parseExpiry("12 / 2031"), { month: "12", year: "2031" });
  assert.deepEqual(parseExpiry("01-30"), { month: "1", year: "2030" });
  assert.deepEqual(parseExpiry("2029-04"), { month: "4", year: "2029" });
  assert.deepEqual(parseExpiry("00/29"), { month: "", year: "" });
  assert.deepEqual(parseExpiry("13/29"), { month: "", year: "" });
  assert.deepEqual(parseExpiry("invalid"), { month: "", year: "" });
});

test("capIdentityPayload enforces every field cap required by pageRequestSchema.identitySubmitted", () => {
  const long = "x".repeat(300);
  const capped = capIdentityPayload({
    firstName: long, lastName: long, email: long, phone: long, company: long,
    address1: long, address2: long, city: long, state: long, postalCode: long, country: long,
  });
  assert.equal(capped.postalCode.length, 32);
  assert.equal(capped.phone.length, 64);
  assert.equal(capped.firstName.length, 128);
  assert.equal(capped.email.length, 200);
  // Must pass the real message boundary validator without throwing.
  const parsed = parsePageRequest({ type: "identitySubmitted", ...capped });
  assert.equal(parsed.type, "identitySubmitted");
});

test("isSubmitLabel matches English and Turkish submit triggers while rejecting show-password and cancel controls", () => {
  assert.equal(isSubmitLabel("Sign in"), true);
  assert.equal(isSubmitLabel("Giriş yap"), true);
  assert.equal(isSubmitLabel("Pay now"), true);
  assert.equal(isSubmitLabel("Öde"), true);
  assert.equal(isSubmitLabel("Show password"), false);
  assert.equal(isSubmitLabel("Parolayı göster"), false);
  assert.equal(isSubmitLabel("Cancel"), false);
  assert.equal(isSubmitLabel("Forgot password"), false);
});

test("isCapturableField rejects checkboxes, radios, buttons, and hidden inputs while allowing text and masked CVV", () => {
  const fakeInput = (type: string) => Object.assign(Object.create(HTMLInputElement.prototype), { type }) as HTMLInputElement;
  const origInput = globalThis.HTMLInputElement;
  if (typeof origInput === "undefined") {
    // Minimal constructor stub in Node/Bun without DOM.
    (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement = class { type = "text"; };
  }
  try {
    for (const bad of ["checkbox", "radio", "submit", "button", "hidden", "file"]) {
      assert.equal(isCapturableField(fakeInput(bad), true), false, bad);
    }
    assert.equal(isCapturableField(fakeInput("text"), false), true);
    assert.equal(isCapturableField(fakeInput("password"), true), true);
    assert.equal(isCapturableField(fakeInput("password"), false), false);
  } finally {
    if (typeof origInput === "undefined") delete (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement;
  }
});

test("isRejectionMessage matches password rejection errors without flagging static hints or success banners", () => {
  for (const err of [
    "Current password is incorrect",
    "Passwords do not match",
    "Password is too weak",
    "Password was previously used",
    "Failed to update password",
    "Mevcut şifre hatalı",
    "Şifreler eşleşmiyor",
  ]) {
    assert.equal(isRejectionMessage(err), true, err);
  }
  for (const ok of [
    "Password must be at least 12 characters",
    "New password must match confirmation and cannot be the same as your old password",
    "Use letters, numbers, and symbols",
    "Password updated successfully",
    "Şifreniz başarıyla güncellendi",
  ]) {
    assert.equal(isRejectionMessage(ok), false, ok);
  }
});

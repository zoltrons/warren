import assert from "node:assert/strict";
import { test } from "node:test";
import { passkeyEnrollUrl, sameSite } from "./url.ts";

test("a change page on another host of the same site counts; a look-alike does not", () => {
  assert.ok(sameSite("www.github.com", "github.com"));
  assert.ok(sameSite("myaccount.google.com", "google.com"));
  assert.ok(sameSite("example.com", "accounts.example.com"));
  assert.ok(!sameSite("github.com.evil.io", "github.com"));
  assert.ok(!sameSite("notgithub.com", "github.com"));
});

test("a passkey enroll page is taken only as an https page of the same site", () => {
  assert.equal(passkeyEnrollUrl({ enroll: "https://accounts.example.com/passkeys/new", manage: "x" }, "example.com"), "https://accounts.example.com/passkeys/new");
  assert.equal(passkeyEnrollUrl({ enroll: "https://evil.io/phish" }, "example.com"), undefined);
  assert.equal(passkeyEnrollUrl({ enroll: "javascript:alert(1)" }, "example.com"), undefined);
  assert.equal(passkeyEnrollUrl({ manage: "https://example.com/m" }, "example.com"), undefined);
  assert.equal(passkeyEnrollUrl("nope", "example.com"), undefined);
  // Served by paypal.com through paypalobjects.com (2026-12): the page is still paypal.com's.
  assert.equal(passkeyEnrollUrl({ enroll: "https://www.paypal.com/myaccount/security/passkeyLogin/createPasskey" }, "paypal.com"), "https://www.paypal.com/myaccount/security/passkeyLogin/createPasskey");
});

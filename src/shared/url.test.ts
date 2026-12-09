import assert from "node:assert/strict";
import { test } from "node:test";
import { passkeyEnrollUrl, sameHost, sameSite, website } from "./url.ts";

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

test("a saved website: a bare host means https; other schemes are not websites", () => {
  assert.equal(website("github.com/login")?.href, "https://github.com/login");
  assert.equal(website("http://127.0.0.1:8080")?.href, "http://127.0.0.1:8080/");
  assert.equal(website("androidapp://com.example"), undefined);
  assert.equal(website("javascript:alert(1)"), undefined);
});

test("the same host, www. aside; another subdomain is not", () => {
  assert.ok(sameHost("www.Example.com", "example.com"));
  assert.ok(!sameHost("blog.example.com", "example.com"));
});

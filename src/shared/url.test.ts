import assert from "node:assert/strict";
import { test } from "node:test";
import { sameSite } from "./url.ts";

test("a change page on another host of the same site counts; a look-alike does not", () => {
  assert.ok(sameSite("www.github.com", "github.com"));
  assert.ok(sameSite("myaccount.google.com", "google.com"));
  assert.ok(sameSite("example.com", "accounts.example.com"));
  assert.ok(!sameSite("github.com.evil.io", "github.com"));
  assert.ok(!sameSite("notgithub.com", "github.com"));
});

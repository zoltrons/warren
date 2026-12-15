import assert from "node:assert/strict";
import { test } from "node:test";
import { buildIndex, hostHash, listed } from "./phish-list.ts";

test("phishing list: exact hosts with or without www, never a parent, and junk lines are skipped", () => {
  const index = buildIndex("# comment\nlogin-paypa1.example\nWWW.Bad-Bank.test\n\nnot a host\n1.2.3.4\nsites.google.com\n");
  assert.equal(index.length, 3);
  assert.equal(listed(index, "login-paypa1.example"), true);
  assert.equal(listed(index, "www.login-paypa1.example"), true);
  assert.equal(listed(index, "bad-bank.test"), true);
  assert.equal(listed(index, "BAD-BANK.TEST."), true);
  assert.equal(listed(index, "google.com"), false, "a listed subdomain never flags its parent");
  assert.equal(listed(index, "x.login-paypa1.example"), false, "nor a child");
  assert.equal(listed(index, "paypal.com"), false);
});

test("phishing list: hashes spread (no collisions over many similar hosts)", () => {
  const seen = new Set<bigint>();
  for (let i = 0; i < 200_000; i++) seen.add(hostHash(`host${i}.example.com`));
  assert.equal(seen.size, 200_000);
});

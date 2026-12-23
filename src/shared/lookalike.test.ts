import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Psl } from "../autofill/match.ts";
import { findLookalike, suspiciousFormAction } from "./lookalike.ts";

const psl = new Psl(JSON.parse(readFileSync(new URL("../../dist/psl.json", import.meta.url), "utf8")) as string[]);

test("findLookalike detects punycode and visual confusables without false positives on matching sites", () => {
  const saved = ["google.com", "paypal.com", "github.com", "microsoft.com"];
  assert.deepEqual(findLookalike("g00gle.com", saved, psl), { kind: "lookalike", similarTo: "google.com" });
  assert.deepEqual(findLookalike("paypa1.com", saved, psl), { kind: "lookalike", similarTo: "paypal.com" });
  assert.deepEqual(findLookalike("rnicrosoft.com", saved, psl), { kind: "lookalike", similarTo: "microsoft.com" });
  assert.deepEqual(findLookalike("githuub.com", saved, psl), { kind: "lookalike", similarTo: "github.com", near: true });
  assert.deepEqual(findLookalike("goolge.com", saved, psl), { kind: "lookalike", similarTo: "google.com", near: true });
  assert.deepEqual(findLookalike("payapl.com", saved, psl), { kind: "lookalike", similarTo: "paypal.com", near: true });
  assert.deepEqual(findLookalike("xn--pple-43d.com", saved, psl), { kind: "punycode" });
  assert.equal(findLookalike("accounts.google.com", saved, psl), undefined);
  assert.equal(findLookalike("example.org", saved, psl), undefined);
  // A brand's own site in another country, not an imitation; and a real brand one letter away is only a hint.
  for (const own of ["www.google.com.tr", "google.co.uk", "microsoft.de"]) assert.equal(findLookalike(own, saved, psl), undefined, own);
  // Anyone can take a brand's name on a free host; some brands did (google.github.io), so a hint too.
  for (const free of ["paypal.pages.dev", "paypal.github.io", "www.paypal.vercel.app"]) assert.deepEqual(findLookalike(free, saved, psl), { kind: "lookalike", similarTo: "paypal.com", near: true }, free);
  assert.equal(findLookalike("paypal.pages.dev", ["paypal.pages.dev", "paypal.com"], psl), undefined);
  assert.deepEqual(findLookalike("paypay.ne.jp", saved, psl), { kind: "lookalike", similarTo: "paypal.com", near: true });
});

test("suspiciousFormAction flags cross-site and http-downgrade form targets only", () => {
  assert.equal(suspiciousFormAction("https://bank.example/login", "/auth", psl), undefined);
  assert.equal(suspiciousFormAction("https://bank.example/login", "https://auth.bank.example/post", psl), undefined);
  assert.equal(suspiciousFormAction("https://bank.example/login", "https://phish.evil/steal", psl), "phish.evil");
  assert.equal(suspiciousFormAction("https://bank.example/login", "http://bank.example/login", psl), "bank.example");
});

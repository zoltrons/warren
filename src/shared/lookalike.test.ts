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
  assert.deepEqual(findLookalike("githuub.com", saved, psl), { kind: "lookalike", similarTo: "github.com" });
  assert.deepEqual(findLookalike("goolge.com", saved, psl), { kind: "lookalike", similarTo: "google.com" });
  assert.deepEqual(findLookalike("payapl.com", saved, psl), { kind: "lookalike", similarTo: "paypal.com" });
  assert.deepEqual(findLookalike("xn--pple-43d.com", saved, psl), { kind: "punycode" });
  assert.equal(findLookalike("accounts.google.com", saved, psl), undefined);
  assert.equal(findLookalike("example.org", saved, psl), undefined);
});

test("suspiciousFormAction flags cross-site and http-downgrade form targets only", () => {
  assert.equal(suspiciousFormAction("https://bank.example/login", "/auth", psl), undefined);
  assert.equal(suspiciousFormAction("https://bank.example/login", "https://auth.bank.example/post", psl), undefined);
  assert.equal(suspiciousFormAction("https://bank.example/login", "https://phish.evil/steal", psl), "phish.evil");
  assert.equal(suspiciousFormAction("https://bank.example/login", "http://bank.example/login", psl), "bank.example");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { guessBits, guessReport, loadCommonWords, passwordLevel } from "./strength.ts";

test("short and plain is weak, long and mixed is very strong", () => {
  assert.equal(passwordLevel("password"), 0);
  assert.equal(passwordLevel("Tr0ub4dor&3"), 2);
  assert.equal(passwordLevel("correct-Horse-battery-9-staple"), 3);
  assert.equal(passwordLevel(""), 0);
});

test("a common word with digits and symbols around it is weak", () => {
  for (const pw of ["Password123!", "Qwerty123456", "iloveyou2024!"]) assert.equal(passwordLevel(pw), 0);
});

test("the loaded common-words list makes a name or club with digits weak", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(["charlie", "liverpool"]))) as typeof fetch;
  try {
    assert.equal(passwordLevel("Liverpool1!"), 2); // built-in list only: strong
    await loadCommonWords();
    for (const pw of ["Charlie99", "Liverpool1!"]) assert.equal(passwordLevel(pw), 0);
    assert.equal(passwordLevel("correct-Horse-battery-9-staple"), 3);
  } finally {
    globalThis.fetch = real;
  }
});

test("patterns an attacker tries first are weak however long they are", () => {
  for (const pw of ["P@ssw0rd", "drowssap", "abcdefgh12345678", "qwertyuiop[]", "aaaaaaaaaaaaaaaa", "abcabcabcabcabc", "19.05.1990", "Password2024!"]) {
    assert.equal(passwordLevel(pw), 0, pw);
  }
});

test("random characters keep the score their length and classes give", () => {
  assert.equal(passwordLevel("xK9#mQ2$vL7!"), 2);
  assert.equal(passwordLevel("kR7mT2qX9vL4wN8z"), 3);
});

test("a password built on the item's own name or username is weak", () => {
  assert.equal(passwordLevel("eray.yilmaz2024", ["eray.yilmaz@example.com"]), 0);
  assert.ok(passwordLevel("eray.yilmaz2024") > 0);
});

test("keyboard walks, sequences and dates cost fewer bits than random characters of the same length", () => {
  const random = guessBits("hq3nf8sk");
  for (const pw of ["asdfghjk", "12345678", "24051991"]) assert.ok(guessBits(pw) < random - 10, pw);
});

test("the report names the patterns the cheapest split used, in order", () => {
  assert.deepEqual(guessReport("Password2024!").patterns, ["word", "date"]);
  assert.deepEqual(guessReport("eray.yilmaz2024", ["eray.yilmaz@example.com"]).patterns, ["name", "name", "date"]);
  assert.deepEqual(guessReport("qwertyuiop[]").patterns, ["keyboard"]);
  assert.deepEqual(guessReport("xK9#mQ2$").patterns, []);
  assert.equal(guessReport("Password2024!").bits, guessBits("Password2024!"));
});

test("long input is scored as a whole and stays fast", () => {
  assert.equal(passwordLevel("a".repeat(200)), 0);
  const start = performance.now();
  passwordLevel("xK9#mQ2$vL7!".repeat(400));
  assert.ok(performance.now() - start < 500);
});

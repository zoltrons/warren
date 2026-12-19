import "./uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
import { customList, downloadList, plainWords, SUGGESTED_LISTS } from "./wordlists.ts";

test("only a–z letters: accents and the dotless i fold, other words drop, folded twins count once", () => {
  assert.deepEqual(plainWords(["abaküs", "çığ", "İnci", "straße", "ice cream", "kus", "kuş"]), ["abakus", "cig", "Inci", "kus"]);
});

test("the custom list after folding, or the built-in one when fewer than 100 words are left", () => {
  const list = Array.from({ length: 100 }, (_, i) => `ş${i}`);
  assert.equal(customList({ wordlist: list })?.length, 100);
  assert.equal(customList({ wordlist: list, plainLetters: true })?.[0], "s0");
  // Folding leaves 99: an error, not English words under the custom list's name.
  assert.throws(() => customList({ wordlist: [...list.slice(1), "ß"], plainLetters: true }), /Only 99 words/);
  assert.equal(customList({ wordlist: list.slice(1), plainLetters: true }), undefined);
  assert.equal(customList({}), undefined);
});

test("a suggested list is kept only when it is the pinned file", async () => {
  const list = SUGGESTED_LISTS[0];
  assert.ok(list);
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("abaküs\nabdest\n");
    await assert.rejects(downloadList(list), /not the expected file/);
    globalThis.fetch = async () => new Response("x", { status: 404 });
    await assert.rejects(downloadList(list), /HTTP 404/);
  } finally {
    globalThis.fetch = real;
  }
});

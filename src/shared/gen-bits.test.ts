import assert from "node:assert/strict";
import { test } from "node:test";
import { generatorBits } from "./gen-bits.ts";

const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 0.06, `${actual} ≈ ${expected}`);

test("password bits: required picks from their class, the rest from the pool", () => {
  // The popup's default: 20 characters, four classes, 2 digits and 2 symbols at least (the brute-force count in the review gave 121.1).
  near(generatorBits({ type: "password", length: 20, special: true, minLowercase: 1, minUppercase: 1, minNumber: 2, minSpecial: 2 }), 121.1);
  near(generatorBits({ length: 16, special: false, minNumber: 2 }), 94.6);
  // Look-alikes out: 25 + 24 + 8 + 8 characters.
  near(generatorBits({ length: 10, special: true, avoidAmbiguous: true, minNumber: 0, minSpecial: 0, minLowercase: 0, minUppercase: 0 }), 10 * Math.log2(65));
  // Never above the naive length · log2(pool), and the worst case (128 free places) stays quick.
  const t0 = performance.now();
  const long = generatorBits({ length: 128, special: true });
  assert.ok(long !== undefined && long < 128 * Math.log2(70) && long > 780 && performance.now() - t0 < 500, String(long));
  assert.equal(generatorBits({ sets: [{ chars: "ab", min: 1 }] }), undefined);
  assert.equal(generatorBits({ maxConsecutive: 2 }), undefined);
  assert.equal(generatorBits({ type: "username" }), undefined);
});

test("passphrase bits: words times the list's bits, plus the digit", () => {
  near(generatorBits({ type: "passphrase", numWords: 3 }), 3 * Math.log2(7776));
  near(generatorBits({ type: "passphrase", numWords: 5, includeNumber: true }), 5 * Math.log2(7776) + Math.log2(10));
  const list = Array.from({ length: 100 }, (_, i) => `w${i}`);
  near(generatorBits({ type: "passphrase", numWords: 5, includeNumber: false, wordlist: list }), 5 * Math.log2(100));
  // A list under the minimum is not used, so the EFF list counts.
  near(generatorBits({ type: "passphrase", numWords: 5, wordlist: list.slice(0, 99) }), 5 * Math.log2(7776));
});

test("pin bits", () => near(generatorBits({ type: "pin", length: 4 }), 4 * Math.log2(10)));

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Findings, scoreLevel, securityScore } from "./security-score.ts";

const none: Findings = { exposed: [], sites: [], reused: [], weak: [], insecure: [], noTotp: [] };

test("a vault without findings scores 100, an empty one has no score", () => {
  assert.equal(securityScore(10, none), 100);
  assert.equal(securityScore(0, none), null);
});

test("each login loses at most its whole share, however many findings it has", () => {
  assert.equal(securityScore(4, { ...none, exposed: ["a"] }), 75);
  assert.equal(securityScore(4, { ...none, exposed: ["a"], reused: ["a"], weak: ["a"], sites: ["a"] }), 75);
  assert.equal(securityScore(10, { ...none, noTotp: ["a", "b"] }), 97);
});

test("levels: poor under 50, fair under 75, good under 90", () => {
  assert.deepEqual([0, 49, 50, 74, 75, 89, 90, 100].map(scoreLevel), [0, 0, 1, 1, 2, 2, 3, 3]);
});

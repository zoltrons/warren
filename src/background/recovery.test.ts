import assert from "node:assert/strict";
import { test } from "node:test";
import { withAnswer } from "./recovery.ts";

test("a new answer to the same question replaces the old one; other fields stay", () => {
  const before = [{ name: "pin", value: "1", type: 0 }, { name: "answer1", value: "old words", type: 1 }];
  assert.deepEqual(withAnswer(before, "answer1", "new words"), [
    { name: "pin", value: "1", type: 0 },
    { name: "answer1", value: "new words", type: 1, linkedId: null },
  ]);
  // The page named the box: a text or linked field of that name is the user's, and no history would keep it.
  const text = { name: "pin", value: "1", type: 0 };
  const once = withAnswer([text], "pin", "w");
  assert.deepEqual(once, [text, { name: "pin (2)", value: "w", type: 1, linkedId: null }]);
  assert.deepEqual(withAnswer(once, "pin", "x"), [text, { name: "pin (2)", value: "x", type: 1, linkedId: null }]);
  assert.deepEqual(withAnswer(null, "q", "a"), [{ name: "q", value: "a", type: 1, linkedId: null }]);
});

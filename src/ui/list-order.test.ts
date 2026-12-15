import assert from "node:assert/strict";
import { test } from "node:test";
import { moveTo } from "./list-order.ts";

test("a dragged card lands at the target's place, the others shift", () => {
  const list = ["a", "b", "c", "d"];
  moveTo(list, 0, 2);
  assert.deepEqual(list, ["b", "c", "a", "d"]);
  moveTo(list, 3, 0);
  assert.deepEqual(list, ["d", "b", "c", "a"]);
  moveTo(list, 1, 9);
  assert.deepEqual(list, ["d", "b", "c", "a"]);
});

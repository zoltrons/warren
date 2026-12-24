import assert from "node:assert/strict";
import { test } from "node:test";
import { keepTypes } from "./item-types.ts";

test("a login the server sends again as a card is not taken", () => {
  const login = { id: "a", type: 1, key: "2.k", name: "old" };
  const edited = { ...login, name: "new" };
  assert.deepEqual(keepTypes([edited], [login]), [edited]);
  assert.deepEqual(keepTypes([{ ...edited, type: 3 }], [login]), [login], "its type changed");
  const card = { Id: "b", Type: 3, Key: "2.k" };
  assert.deepEqual(keepTypes([card, edited], [login]), [edited], "its key under another id");
  assert.deepEqual(keepTypes([card, edited], []), [edited], "also at the first sync");
  assert.deepEqual(keepTypes([card], [login]), [], "also once the login is gone");
  const copies = [login, { ...login, id: "c" }];
  assert.deepEqual(keepTypes(copies, []), copies, "an imported backup repeats keys, not types");
  const keyless = [{ id: "d", type: 1 }, { id: "e", type: 3 }];
  assert.deepEqual(keepTypes(keyless, []), keyless);
});

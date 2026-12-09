import assert from "node:assert/strict";
import { test } from "node:test";
import { hasMarkup, parseInline, toggleTask, asChecklist } from "../shared/markdown.ts";

test("inline markup is split into tokens", () => {
  assert.deepEqual(parseInline("a **b** *c* `d` [e](https://x.y/z)"), [
    { kind: "text", text: "a " },
    { kind: "bold", text: "b" },
    { kind: "text", text: " " },
    { kind: "italic", text: "c" },
    { kind: "text", text: " " },
    { kind: "code", text: "d" },
    { kind: "text", text: " " },
    { kind: "link", text: "e", href: "https://x.y/z" },
  ]);
});

test("javascript: links and lone asterisks stay plain text", () => {
  assert.deepEqual(parseInline("[x](javascript:alert(1))"), [{ kind: "text", text: "[x](javascript:alert(1))" }]);
  assert.deepEqual(parseInline("2 * 3 * 4"), [{ kind: "text", text: "2 * 3 * 4" }]);
});

test("plain notes do not offer formatting", () => {
  assert.equal(hasMarkup("code: a_b_c 2 * 3"), false);
  assert.equal(hasMarkup("- one\n- two"), true);
  assert.equal(hasMarkup("see **this**"), true);
});

test("a checklist box toggles on its own line only, line endings kept", () => {
  const text = "Codes\r\n- [ ] one\r\n- [x] two\n* [X] three";
  assert.equal(toggleTask(text, 1), "Codes\r\n- [x] one\r\n- [x] two\n* [X] three");
  assert.equal(toggleTask(text, 3), "Codes\r\n- [ ] one\r\n- [x] two\n* [ ] three");
  assert.equal(toggleTask(text, 0), text);
});

test("selected recovery codes become one box each; prose stays one box", () => {
  // One line (the menu's selectionText, line breaks already spaces): whitespace separates the codes.
  assert.equal(asChecklist(" 1a2b-3c4d  5e6f-7a8b 9c0d-1e2f "), "- [ ] 1a2b-3c4d\n- [ ] 5e6f-7a8b\n- [ ] 9c0d-1e2f");
  // The page's own selection: one code per line.
  assert.equal(asChecklist("1a2b-3c4d\n5e6f-7a8b\n"), "- [ ] 1a2b-3c4d\n- [ ] 5e6f-7a8b");
  assert.equal(asChecklist("Use these codes\nif you lose 2 phones"), "- [ ] Use these codes if you lose 2 phones");
  // Google's backup codes: a two-column grid of "dddd dddd" (cells split by tabs and line breaks).
  assert.equal(asChecklist("8146 7652\t2349 1830\n5521 0093\t7710 4426\n"), "- [ ] 8146 7652\n- [ ] 2349 1830\n- [ ] 5521 0093\n- [ ] 7710 4426");
});

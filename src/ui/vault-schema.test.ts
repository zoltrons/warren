import assert from "node:assert/strict";
import { test } from "node:test";

// The globals dom.ts reads on import (as dom.test.ts); t() returns the key, so reasons are asserted by key.
const set = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
set("chrome", { i18n: { getMessage: (k: string) => k } });
set("localStorage", { getItem: () => null });
set("location", { search: "" });
set("document", { documentElement: { dataset: {} }, body: { classList: { contains: () => false } } });
const { strength, strengthText } = await import("./vault-schema.ts");

test("a weak or fair password says why, at most two distinct reasons; a strong one and an empty one say nothing", () => {
  assert.equal(strength("Password2024!").why, "strengthWhy_word, strengthWhy_date");
  assert.equal(strength("eray.yilmaz2024", ["eray.yilmaz@example.com"]).why, "strengthWhy_name, strengthWhy_date");
  assert.equal(strength("xK9#mQ2$").why, "strengthWhy_short");
  assert.equal(strength("kR7mT2qX9vL4wN8z").why, "");
  assert.equal(strength("").why, "");
  assert.equal(strengthText(strength("xK9#mQ2$")), "strengthFair · strengthWhy_short");
});

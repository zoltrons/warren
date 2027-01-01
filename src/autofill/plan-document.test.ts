// Bank account, driver's license, passport and SSH key fields: the inline menu offers documents there and the
// planner maps each document field to its value key.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CollectedPageDetails, FieldDetails } from "../shared/messages.ts";
import { analyzePage } from "./classify.ts";
import { planFill } from "./plan.ts";

const field = (fieldId: number, type: string, htmlName: string, extra: Partial<FieldDetails> = {}): FieldDetails => ({
  fieldId, formId: 1, type, htmlName, dataAttributes: {}, blockPath: [1], ...extra,
});
const page = (fields: FieldDetails[]): CollectedPageDetails => ({ origin: "https://example.test", forms: [{ formId: 1 }], fields, buttons: [], buttonsTruncated: false });
const sources = (p: CollectedPageDetails, keys: string[]) => Object.fromEntries(planFill(p, { kind: "form", keys }).ops.map((o) => [o.fieldId, o.source]));

const PASSPORT_KEYS = ["given-name", "family-name", "name", "bday", "doc-dob", "doc-passport-number", "doc-expiry", "doc-issue-date", "doc-nationality", "doc-issuing-country", "doc-birth-place"];

test("a passport form: the number, its dates and places each get their own value", () => {
  const p = page([
    field(1, "text", "first_name"), field(2, "text", "surname"), field(3, "text", "passport_number"),
    field(4, "text", "passport_expiry_date"), field(5, "text", "date_of_issue"), field(6, "text", "nationality"),
    field(7, "text", "place_of_birth"), field(8, "text", "date_of_birth"), field(9, "text", "email"),
  ]);
  assert.deepEqual(sources(p, PASSPORT_KEYS), {
    1: "given-name", 2: "family-name", 3: "doc-passport-number", 4: "doc-expiry", 5: "doc-issue-date",
    6: "doc-nationality", 7: "doc-birth-place", 8: "doc-dob",
  });
});

test("a bank form in Turkish and German labels", () => {
  const p = page([
    field(1, "text", "x1", { labelBefore: "IBAN" }), field(2, "text", "x2", { labelBefore: "Hesap sahibi" }),
    field(3, "text", "x3", { labelBefore: "Kontonummer" }), field(4, "text", "x4", { labelBefore: "BIC" }),
  ]);
  assert.deepEqual(sources(p, ["doc-iban", "doc-account-holder", "doc-account-number", "doc-swift"]), {
    1: "doc-iban", 2: "doc-account-holder", 3: "doc-account-number", 4: "doc-swift",
  });
});

test("document keys never fill a field of an item that lacks them", () => {
  const p = page([field(1, "text", "passport_number"), field(2, "text", "iban")]);
  assert.deepEqual(sources(p, ["doc-iban"]), { 2: "doc-iban" });
});

test("an SSH public key may go into a textarea, a document value nowhere else in one", () => {
  const p = page([field(1, "text", "title"), field(2, "textarea", "public_key")]);
  assert.deepEqual(sources(p, ["doc-ssh-public"]), { 2: "doc-ssh-public" });
  assert.deepEqual(sources(page([field(1, "textarea", "iban")]), ["doc-iban"]), {});
});

test("the inline menu offers documents on document fields without a password next to them", () => {
  const res = analyzePage(page([field(1, "text", "passport_number"), field(2, "text", "iban"), field(3, "text", "city")]));
  assert.equal(res.fields.find((f) => f.fieldId === 1)?.menu, "document");
  assert.equal(res.fields.find((f) => f.fieldId === 2)?.menu, "document");
  assert.notEqual(res.fields.find((f) => f.fieldId === 3)?.menu, "document");
  const login = analyzePage(page([field(1, "text", "account_number"), field(2, "password", "password")]));
  assert.equal(login.fields.find((f) => f.fieldId === 1)?.menu, "login");
});

test("Turkish driver's license (Sürücü Belgesi), T.C. Kimlik No, and SSH public key map and open document menu", () => {
  const p = page([
    field(1, "text", "f1", { label: "T.C. Kimlik Numarası" }),
    field(2, "text", "f2", { label: "Sürücü Belgesi Numarası" }),
    field(3, "text", "f3", { label: "Sürücü Belgesi Sınıfı" }),
    field(4, "textarea", "f4", { label: "Genel Anahtar" }),
  ]);
  assert.deepEqual(sources(p, ["doc-national-id", "doc-license-number", "doc-license-class", "doc-ssh-public"]), {
    1: "doc-national-id", 2: "doc-license-number", 3: "doc-license-class", 4: "doc-ssh-public",
  });
  const res = analyzePage(p);
  for (const id of [1, 2, 3]) assert.equal(res.fields.find((f) => f.fieldId === id)?.menu, "document", `field ${id}`);
});

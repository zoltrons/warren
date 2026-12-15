// Offscreen vault checks: single-IPC card/identity dedup and lookalike domain detection without disturbing uriIndex.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MATCH } from "../autofill/match.ts";
import { invalidateCaches, store } from "./store-state.ts";
import { checkLookalike, formExists } from "./vault-check.ts";

const pslJson = readFileSync(new URL("../../dist/psl.json", import.meta.url), "utf8");

test("formExists matches cards by digits and identities by normalized fields, skipping reprompt and failed items", () => {
  store.ciphers = new Map([
    ["c1", { id: "c1", type: 3, card: { number: "4111 1111 1111 1111" } }],
    ["c2", { id: "c2", type: 3, reprompt: 1, card: { number: "5500000000000004" } }],
    ["c3", { id: "c3", type: 3, failed: true, card: { number: "340000000000009" } }],
    ["i1", { id: "i1", type: 4, identity: { firstName: " Ada ", lastName: "Lovelace", address1: "12 Main St", postalCode: "SW1A" } }],
  ]);
  assert.equal(formExists("card", "4111111111111111"), true);
  assert.equal(formExists("card", "5500000000000004"), false);
  assert.equal(formExists("card", "340000000000009"), false);
  assert.equal(formExists("identity", "ada|lovelace|12 main st||sw1a"), true);
  assert.equal(formExists("identity", "grace|hopper|12 main st||sw1a"), false);
  assert.equal(formExists("identity", "ada|lovelace|12 main st|apt 2|sw1a"), false);
});

test("checkLookalike flags confusables and punycode without overwriting a non-Domain store.uriIndex", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(pslJson)) as unknown as typeof fetch;
  try {
    invalidateCaches();
    store.ciphers = new Map([
      ["l1", { id: "l1", type: 1, login: { uris: [{ uri: "https://accounts.google.com" }] } }],
    ]);
    store.equivalentDomains = [["google.com", "g00gle.com"]];
    const sentinel = { defaultMatch: MATCH.Exact, byBase: new Map(), always: new Set<Record<string, unknown>>(), equiv: new Map([["g00gle.com", new Set(["google.com"])]]) };
    store.uriIndex = sentinel;

    // Plaintext server-supplied equivalent domains must not silence lookalike warnings (Invariant 10a).
    assert.deepEqual(await checkLookalike("https://g00gle.com/login"), { kind: "lookalike", similarTo: "google.com" });
    assert.deepEqual(await checkLookalike("https://xn--ggle-0nda.com/"), { kind: "punycode" });
    assert.equal(await checkLookalike("https://accounts.google.com/signin"), null);
    assert.equal(store.uriIndex, sentinel, "uriIndex must not be overwritten");
  } finally {
    globalThis.fetch = realFetch;
  }
});

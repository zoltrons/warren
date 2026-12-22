// Offscreen vault checks: single-IPC card/identity dedup and lookalike domain detection without disturbing uriIndex.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MATCH } from "../autofill/match.ts";
import { invalidateCaches, store } from "./store-state.ts";
import { breachedSites, checkLookalike, documentFormValues, formExists, isWeak, passwordOwners } from "./vault-check.ts";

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

test("breachedSites lists logins whose password predates a breach of their site, newest breach first", () => {
  const login = (id: string, uri: string, changed: string, extra: object = {}) =>
    [id, { id, type: 1, creationDate: "2010-01-01T00:00:00Z", login: { password: "pw", passwordRevisionDate: changed, uris: [{ uri }] }, ...extra }] as const;
  store.ciphers = new Map([
    login("old", "https://account.adobe.com/login", "2012-05-01T00:00:00Z"),
    login("changed", "https://adobe.com", "2014-01-01T00:00:00Z"),
    login("other", "https://notadobe.com", "2012-05-01T00:00:00Z"),
    login("failed", "https://adobe.com", "2012-05-01T00:00:00Z", { failed: true }),
    ["nopass", { id: "nopass", type: 1, creationDate: "2010-01-01T00:00:00Z", login: { uris: [{ uri: "https://adobe.com" }] } }],
  ]);
  const breaches = [
    { domain: "adobe.com", title: "Adobe", date: "2013-10-04" },
    { domain: "adobe.com", title: "Adobe 2", date: "2012-01-01" },
  ];
  assert.deepEqual(breachedSites(breaches), [{ id: "old", title: "Adobe", date: "2013-10-04" }]);
});

test("documentFormValues maps passports, licenses and bank accounts, and an SSH key only by its public key", () => {
  const passport = documentFormValues(8, { passport: { givenName: "Ada", surname: "Lovelace", passportNumber: "U123", dateOfBirth: "1815-12-10", expirationDate: "2030-01-01" } });
  assert.equal(passport?.["doc-passport-number"], "U123");
  assert.equal(passport?.name, "Ada Lovelace");
  assert.equal(passport?.bday, "1815-12-10");
  assert.equal(passport?.["doc-expiry"], "2030-01-01");
  assert.equal(documentFormValues(7, { driversLicense: { licenseNumber: "L9", issuingState: "CA" } })?.["doc-issuing-state"], "CA");
  assert.equal(documentFormValues(6, { bankAccount: { iban: "TR00" } })?.["doc-iban"], "TR00");
  assert.deepEqual(documentFormValues(5, { sshKey: { privateKey: "secret", publicKey: "ssh-ed25519 AAA" } }), { "doc-ssh-public": "ssh-ed25519 AAA" });
  assert.equal(documentFormValues(2, {}), undefined);
});

test("passwordOwners names logins with this password saved for another site, never this site's own", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(pslJson)) as unknown as typeof fetch;
  try {
    invalidateCaches();
    store.ciphers = new Map([
      ["bank", { id: "bank", type: 1, name: "My bank", login: { password: "s3cret!", uris: [{ uri: "https://login.mybank.com/" }] } }],
      ["here", { id: "here", type: 1, name: "Shop", login: { password: "s3cret!", uris: [{ uri: "shop.example.co.uk" }] } }],
      ["other", { id: "other", type: 1, name: "Mail", login: { password: "different", uris: [{ uri: "https://mail.test" }] } }],
      ["bad", { id: "bad", type: 1, failed: true, name: "x", login: { password: "s3cret!", uris: [{ uri: "https://x.test" }] } }],
      ["nouri", { id: "nouri", type: 1, name: "No site", login: { password: "s3cret!" } }],
    ]);
    assert.deepEqual(await passwordOwners("s3cret!", "https://mybank-secure-login.example/"), [{ id: "bank", name: "My bank", site: "mybank.com" }, { id: "here", name: "Shop", site: "example.co.uk" }]);
    // On a page of the login's own site (another subdomain too) it is not someone else's password.
    assert.deepEqual((await passwordOwners("s3cret!", "https://www.mybank.com/")).map((x) => x.id), ["here"]);
    assert.deepEqual(await passwordOwners("", "https://a.test/"), []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a password's score is remembered with the item's own name and username, so a rename is scored again", () => {
  const item = (name: string) => ({ name, login: { username: "ada" } });
  assert.equal(isWeak(item("Shop"), "Rubberduckies"), false);
  assert.equal(isWeak(item("Rubberduckies"), "Rubberduckies"), true, "built on the item's own name");
  assert.equal(isWeak(item("Shop"), "Rubberduckies"), false);
  assert.equal(store.weak.seen.size, 2, "the repeat was not scored");
});

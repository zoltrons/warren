import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildEquivMap, loadPsl, MATCH, Psl, uriMatches } from "./match.ts";

// Needs dist/psl.json (node tools/fetch-psl.mjs).
const psl = new Psl(JSON.parse(readFileSync(new URL("../../dist/psl.json", import.meta.url), "utf8")) as string[]);
const page = (u: string) => new URL(u);

test("baseDomain follows the Public Suffix List", () => {
  assert.equal(psl.baseDomain("login.example.com"), "example.com");
  assert.equal(psl.baseDomain("a.b.example.co.uk"), "example.co.uk");
  assert.equal(psl.baseDomain("alice.github.io"), "alice.github.io"); // private section
  assert.equal(psl.baseDomain("www.ck"), "www.ck"); // exception rule
  assert.equal(psl.baseDomain("foo.bar.ck"), "foo.bar.ck"); // wildcard rule
  assert.equal(psl.baseDomain("192.168.1.10"), "192.168.1.10");
  assert.equal(psl.baseDomain("localhost"), "localhost");
  assert.equal(psl.baseDomain("co.uk"), "co.uk");
  for (const d of ["com", "com.", "CO.UK.", "github.io."]) assert.equal(psl.isPublicSuffix(d), true, d);
  assert.equal(psl.isPublicSuffix("example.com."), false);
});

test("domain match (default)", () => {
  assert.ok(uriMatches("https://example.com", null, page("https://login.example.com/x"), psl));
  assert.ok(uriMatches("example.com", undefined, page("https://example.com"), psl));
  // A bare host means https: over http only a login saved with http://, or loopback.
  assert.ok(!uriMatches("example.com", undefined, page("http://example.com"), psl));
  assert.ok(uriMatches("http://example.com", undefined, page("http://example.com"), psl));
  assert.ok(uriMatches("localhost:8080", undefined, page("http://localhost:8080"), psl));
  assert.ok(uriMatches("^https?://example\\.com/", MATCH.RegularExpression, page("http://example.com/"), psl));
  assert.ok(!uriMatches("https://alice.github.io", null, page("https://mallory.github.io"), psl));
  assert.ok(!uriMatches("https://example.com", null, page("https://example.com.evil.net"), psl));
  assert.ok(!uriMatches("https://example.com", null, page("chrome://settings"), psl));
});

test("app URIs never match a website by domain or host", () => {
  for (const [saved, url] of [
    ["androidapp://com.amazon.mShop.android.shopping", "https://android.shopping/login"],
    ["androidapp://com.ebay.mobile", "https://ebay.mobile/"],
    ["iosapp://com.example.app", "https://example.app/"],
  ] as const) {
    assert.ok(!uriMatches(saved, MATCH.Domain, page(url), psl), saved);
    assert.ok(!uriMatches(saved, MATCH.Host, page(url), psl), saved);
  }
});

test("host, startsWith, exact, regex, never", () => {
  assert.ok(uriMatches("https://a.example.com:8443", MATCH.Host, page("https://a.example.com:8443/p"), psl));
  assert.ok(!uriMatches("https://a.example.com", MATCH.Host, page("https://b.example.com"), psl));
  assert.ok(uriMatches("https://example.com/app", MATCH.StartsWith, page("https://example.com/app/login"), psl));
  assert.ok(!uriMatches("https://example.com/app", MATCH.StartsWith, page("https://example.com/other"), psl));
  assert.ok(!uriMatches("https://example.com", MATCH.StartsWith, page("https://example.com.evil.net/"), psl));
  assert.ok(!uriMatches("https://mybank.com", null, page("http://mybank.com"), psl));
  assert.ok(uriMatches("https://localhost", MATCH.Host, page("http://localhost"), psl));
  assert.ok(uriMatches("https://example.com/login", MATCH.Exact, page("https://example.com/login"), psl));
  assert.ok(uriMatches("^https://([a-z]+\\.)?example\\.com/", MATCH.RegularExpression, page("https://www.example.com/x"), psl));
  assert.ok(!uriMatches("([", MATCH.RegularExpression, page("https://example.com"), psl));
  assert.ok(!uriMatches("https://example.com", MATCH.Never, page("https://example.com"), psl));
});

test("a saved URI without a match strategy uses the account default", () => {
  const p = page("https://accounts.example.com/login");
  // Default = Host: subdomains are not included.
  assert.ok(!uriMatches("https://example.com", null, p, psl, MATCH.Host));
  assert.ok(uriMatches("https://accounts.example.com", null, p, psl, MATCH.Host));
  // Default = StartsWith / Exact apply to the whole address.
  assert.ok(uriMatches("https://accounts.example.com", null, p, psl, MATCH.StartsWith));
  assert.ok(!uriMatches("https://accounts.example.com", null, page("https://accounts.example.com/login/x"), psl, MATCH.Exact));
  // Default = Never disables autofill for those entries.
  assert.ok(!uriMatches("https://accounts.example.com", null, p, psl, MATCH.Never));
  // An explicit strategy on the URI still wins over the default.
  assert.ok(uriMatches("https://example.com", MATCH.Domain, p, psl, MATCH.Never));
});

test("a suffix list that is empty or malformed is refused, and read again next time", async () => {
  const realFetch = globalThis.fetch;
  let body = "[]";
  globalThis.fetch = (async () => new Response(body)) as unknown as typeof fetch;
  try {
    // Empty, every *.co.uk would be one site.
    await assert.rejects(loadPsl("test:psl.json"), /invalid public suffix list/);
    body = '["co.uk", 1]';
    await assert.rejects(loadPsl("test:psl.json"), /invalid public suffix list/);
    body = '["co.uk"]';
    assert.equal((await loadPsl("test:psl.json")).baseDomain("a.b.co.uk"), "b.co.uk");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("equivalent domains match under Domain strategy only, never downgrade https, and reject public suffixes", () => {
  const map = buildEquivMap([["google.com", "youtube.com", "co.uk", "github.io"], ["apple.com", "icloud.com"]], psl);
  const googleEquiv = map.get("youtube.com");
  assert.ok(googleEquiv?.has("google.com"));
  assert.ok(!googleEquiv?.has("co.uk"));
  assert.ok(!googleEquiv?.has("github.io"));
  assert.ok(uriMatches("https://accounts.google.com", null, page("https://www.youtube.com/signin"), psl, MATCH.Domain, undefined, "youtube.com", googleEquiv));
  // HTTPS downgrade protection still holds across equivalent domains.
  assert.ok(!uriMatches("https://google.com", null, page("http://youtube.com"), psl, MATCH.Domain, undefined, "youtube.com", googleEquiv));
  // Host and Exact strategies are never widened by equivalent domains.
  assert.ok(!uriMatches("https://google.com", MATCH.Host, page("https://youtube.com"), psl, MATCH.Domain, undefined, "youtube.com", googleEquiv));
  assert.ok(!uriMatches("https://google.com", MATCH.Exact, page("https://youtube.com"), psl, MATCH.Domain, undefined, "youtube.com", googleEquiv));
});

test("Turkish multi-level PSL (.gov.tr, .com.tr), IDN punycode isolation, and 5,000-item vault matching speed", () => {
  assert.equal(psl.baseDomain("giris.turkiye.gov.tr"), "turkiye.gov.tr");
  assert.equal(psl.baseDomain("www.garantibbva.com.tr"), "garantibbva.com.tr");
  assert.ok(uriMatches("https://turkiye.gov.tr", null, page("https://giris.turkiye.gov.tr/Giris/"), psl));
  assert.ok(!uriMatches("https://apple.com", null, page("https://xn--pple-43d.com/login"), psl));

  const uris = Array.from({ length: 5000 }, (_, i) =>
    i === 4999 ? "https://turkiye.gov.tr" : `https://sub${i % 10}.site-${i}.com.tr/login`,
  );
  const target = page("https://giris.turkiye.gov.tr/Giris/");
  const t0 = performance.now();
  const hits = uris.filter((u) => uriMatches(u, MATCH.Domain, target, psl));
  const ms = performance.now() - t0;
  assert.deepEqual(hits, ["https://turkiye.gov.tr"]);
  assert.ok(ms < 2000, `matching 5,000 URIs took ${ms.toFixed(1)} ms`);
});

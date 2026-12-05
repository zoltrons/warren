// Property-based tests encoding historical TS bug classes and implicit invariants.
// Uses a tiny deterministic seeded PRNG (no external dependencies).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MATCH, Psl, uriMatches } from "../autofill/match.ts";
import { ci } from "./validate.ts";
import { csvToExport, itemsToCsv } from "./csv.ts";
import { restoreHiddenPasswords, withoutHiddenPasswords } from "../offscreen/hidden-passwords.ts";
import { restorePasskeyKeys, withoutPasskeyKeys } from "../offscreen/passkey-keys.ts";
import { byRelevance, fold, folded, matchesQuery, parseQuery } from "./search.ts";
import { derSignature } from "../offscreen/fido2.ts";

function rng(seed = 0x5eed1234) {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), s / 0x100000000);
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
  const str = (alphabet: string, min = 0, max = 24) => {
    const len = int(min, max);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)];
    return out;
  };
  return { next, int, pick, str };
}

describe("property tests: historical bugs & implicit invariants", () => {
  it("ci() never leaks Object.prototype properties", () => {
    const protoKeys = ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "__proto__", "CONSTRUCTOR", "ToString"];
    for (const k of protoKeys) {
      assert.equal(ci({}, k), undefined);
      assert.equal(ci({ a: 1 }, k), undefined);
    }
    assert.equal(ci({ toString: "own" }, "TOSTRING"), "own");
  });

  it("Psl & uriMatches invariants: app URIs, HTTP downgrade, StartsWith boundaries, trailing dots", () => {
    const r = rng(101);
    const psl = new Psl(["com", "co.uk", "github.io", "org"]);
    const labels = ["alpha", "beta", "shop", "bank", "sub", "app"];
    const tlds = ["com", "co.uk", "github.io", "org"];

    // Empty / double-dot inputs are never public suffixes
    for (const bad of ["", ".", "..", "com..", ".com", "a..b.com"]) {
      assert.equal(psl.isPublicSuffix(bad), false, `bad suffix ${bad}`);
    }
    for (const good of ["com", "COM", "com.", "co.uk", "github.io."]) {
      assert.equal(psl.isPublicSuffix(good), true, `good suffix ${good}`);
    }

    for (let i = 0; i < 200; i++) {
      const host = `${r.pick(labels)}.${r.pick(tlds)}`;
      const pageHttps = new URL(`https://${host}/login`);
      const pageHttp = new URL(`http://${host}/login`);

      // Case and trailing-dot invariance on baseDomain
      assert.equal(psl.baseDomain(host.toUpperCase()), psl.baseDomain(host));
      assert.equal(psl.baseDomain(`${host}.`), psl.baseDomain(host));

      // Non-http(s) app URIs NEVER match Domain or Host
      const appUri = `${r.pick(["androidapp", "iosapp", "javascript", "file", "data"])}://${host}`;
      assert.equal(uriMatches(appUri, MATCH.Domain, pageHttps, psl), false);
      assert.equal(uriMatches(appUri, MATCH.Host, pageHttps, psl), false);

      // https:// saved URI NEVER matches non-loopback http:// page
      assert.equal(uriMatches(`https://${host}`, MATCH.Domain, pageHttp, psl), false);
      assert.equal(uriMatches(`https://${host}`, MATCH.StartsWith, pageHttp, psl), false);

      // StartsWith NEVER matches a lookalike domain suffix or bare scheme
      const evil = new URL(`https://${host}.evil.com/login`);
      assert.equal(uriMatches(`https://${host}`, MATCH.StartsWith, evil, psl), false);
      assert.equal(uriMatches("https://", MATCH.StartsWith, pageHttps, psl), false);
      assert.equal(uriMatches("http://", MATCH.StartsWith, pageHttp, psl), false);
    }
  });

  it("CSV export <-> import roundtrip preserves arbitrary passwords (whitespace, quotes, newlines, formulas)", () => {
    const r = rng(202);
    const alphabet = "abcXYZ0123 \t\r\n,\"'=+-@!#$%^&*()";
    for (let i = 0; i < 100; i++) {
      const pw = r.str(alphabet, 1, 32);
      const name = r.str("abc 012=+-@,\"'", 1, 20);
      const user = r.str("abc@.=+- \t", 0, 20);
      const notes = r.str("line1\nline2, \"quoted\" =1+1", 0, 30);
      const item = {
        type: 1,
        name,
        notes,
        folderId: "f1",
        login: { username: user, password: pw, uris: [{ uri: "https://example.com" }] },
      };
      const { csv } = itemsToCsv([item], (id) => (id === "f1" ? "Work" : ""));
      const parsed = csvToExport(csv);
      assert.equal(parsed.items.length, 1);
      const login = parsed.items[0]!.login as { username?: string; password?: string };
      assert.equal(login.password, pw, `password corrupted on case ${i}: ${JSON.stringify(pw)}`);
    }
  });

  it("withoutHiddenPasswords / restoreHiddenPasswords never leaks secrets and survives null login", () => {
    const r = rng(303);
    for (let i = 0; i < 100; i++) {
      const secretPw = `pw_${r.str("abcdef0123456789", 8, 16)}`;
      const secretField = `hf_${r.str("abcdef0123456789", 8, 16)}`;
      const existing = {
        id: `id-${i}`,
        type: 1,
        name: "Org Login",
        viewPassword: false,
        login: { username: "u@org.test", password: secretPw },
        fields: [
          { name: "visible", value: "ok", type: 0 },
          { name: "pin", value: secretField, type: 1 },
        ],
        passwordHistory: [{ password: secretPw, lastUsedDate: "2026-01-01T00:00:00Z" }],
      };
      const stripped = withoutHiddenPasswords(existing);
      const serialized = JSON.stringify(stripped);
      assert.equal(serialized.includes(secretPw), false, "leaked password");
      assert.equal(serialized.includes(secretField), false, "leaked hidden field");

      // Normal edit restores password & hidden field
      const restored = restoreHiddenPasswords({ ...stripped, name: "Renamed" }, existing);
      assert.equal((restored.login as { password: string }).password, secretPw);
      assert.equal(JSON.stringify(restored.fields).includes(secretField), true);

      // Adversarial edit with login: null MUST NOT wipe stored password
      const restoredNull = restoreHiddenPasswords({ ...stripped, login: null }, existing);
      assert.equal((restoredNull.login as { password: string }).password, secretPw);
    }
  });

  it("withoutPasskeyKeys / restorePasskeyKeys never leaks private keyValue", () => {
    const r = rng(404);
    for (let i = 0; i < 60; i++) {
      const keyVal = `pk_${r.str("abcdef0123456789", 16, 32)}`;
      const existing = {
        id: `pk-${i}`,
        type: 1,
        login: {
          fido2Credentials: [{ credentialId: "c1", rpId: "example.com", keyValue: keyVal }],
        },
      };
      const stripped = withoutPasskeyKeys(existing);
      assert.equal(JSON.stringify(stripped).includes(keyVal), false, "leaked passkey private key");
      const restored = restorePasskeyKeys(stripped, existing);
      const creds = (restored.login as { fido2Credentials: { keyValue: string }[] }).fido2Credentials;
      assert.equal(creds[0]!.keyValue, keyVal);
    }
  });

  it("search invariants: fold idempotency, negated clause complement, byRelevance permutation", () => {
    const r = rng(505);
    const words = ["İstanbul", "şifre", "Café", "GitHub", "bank", "alışveriş", "foo-bar", "123"];
    for (let i = 0; i < 150; i++) {
      const s = `${r.pick(words)} ${r.pick(words)}`;
      assert.equal(fold(fold(s)), fold(s), "fold must be idempotent");

      const item = folded({
        name: s,
        sub: r.pick(words),
        uris: [`https://${r.pick(words)}.test`],
        folder: r.pick(words),
        type: ["login"],
        flags: ["favorite"],
      });
      assert.equal(matchesQuery([], item), true);
      const term = r.pick(words);
      const pos = parseQuery(term);
      const neg = parseQuery(`-${term}`);
      assert.equal(matchesQuery(neg, item), !matchesQuery(pos, item), "negated clause must be exact complement");
    }

    // byRelevance must always return a permutation of input items
    const list = Array.from({ length: 40 }, (_, idx) => ({ id: idx, name: `${r.pick(words)} ${idx}` }));
    const ranked = byRelevance(list, "git");
    assert.deepEqual(
      ranked.map((x) => x.id).sort((a, b) => a - b),
      list.map((x) => x.id),
    );
  });

  it("derSignature produces valid minimal ASN.1 SEQUENCE { INTEGER r, INTEGER s } for any 64-byte signature", () => {
    const r = rng(606);
    for (let i = 0; i < 200; i++) {
      const raw = new Uint8Array(64);
      for (let j = 0; j < 64; j++) raw[j] = r.int(0, 255);
      // Also test edge cases with leading zeros / high bits
      if (i % 4 === 0) raw.fill(0, 0, r.int(1, 30));
      if (i % 4 === 1) raw[0] = 0x80;
      const der = derSignature(raw);
      assert.equal(der[0], 0x30, "SEQUENCE tag");
      assert.equal(der[1], der.length - 2, "SEQUENCE length");
      let off = 2;
      for (let k = 0; k < 2; k++) {
        assert.equal(der[off], 0x02, "INTEGER tag");
        const len = der[off + 1]!;
        assert.ok(len >= 1 && len <= 33);
        const first = der[off + 2]!;
        // Minimal non-negative DER INTEGER: no unnecessary leading 0x00, and high bit clear
        assert.equal(first & 0x80, 0, "DER integer must be non-negative");
        if (len > 1 && first === 0x00) {
          assert.notEqual(der[off + 3]! & 0x80, 0, "leading 0x00 only allowed when next byte has high bit set");
        }
        off += 2 + len;
      }
      assert.equal(off, der.length, "no trailing bytes");
    }
  });
});

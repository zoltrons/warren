import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Psl } from "../autofill/match.ts";
import { assert as sign, checkRpId, checkRorRpId, createCredential, prfResults } from "./fido2.ts";
import { parseRelatedOrigins } from "../background/passkey.ts";

// Needs dist/psl.json (node tools/fetch-psl.mjs).
const psl = new Psl(JSON.parse(readFileSync(new URL("../../dist/psl.json", import.meta.url), "utf8")) as string[]);
const ok = (rpId: string, origin: string) => checkRpId(rpId, origin, (d) => psl.isPublicSuffix(d));

test("passkey RP ID: the origin's host or a registrable parent of it", () => {
  ok("example.com", "https://example.com");
  ok("example.com", "https://login.example.com");
  ok("login.example.com", "https://login.example.com:8443");
  ok("localhost", "http://localhost:8099");
  ok("127.0.0.1", "http://127.0.0.1:8099");
});

test("passkey RP ID: refused for other sites, public suffixes and insecure origins", () => {
  assert.throws(() => ok("example.com", "https://evil.com"), /SecurityError/);
  assert.throws(() => ok("example.com", "https://example.com.evil.net"), /SecurityError/);
  assert.throws(() => ok("example.com", "https://evilexample.com"), /SecurityError/); // a suffix, not a parent
  assert.throws(() => ok("login.example.com", "https://example.com"), /SecurityError/); // child of the origin
  assert.throws(() => ok("com", "https://example.com"), /SecurityError/);
  assert.throws(() => ok("github.io", "https://alice.github.io"), /SecurityError/); // private-section suffix
  assert.throws(() => ok("github.io", "https://github.io"), /SecurityError/); // ...also for its own host
  assert.throws(() => ok("example.com", "http://example.com"), /SecurityError/);
  // An IP address is only ever its own RP ID: its tail is shared by unrelated hosts.
  ok("192.168.1.1", "https://192.168.1.1");
  assert.throws(() => ok("1.1", "https://192.168.1.1"), /SecurityError/);
  assert.throws(() => ok("168.1.1", "https://192.168.1.1"), /SecurityError/);
  // A trailing dot is not a way around the suffix list.
  assert.throws(() => ok("com.", "https://example.com."), /SecurityError/);
  assert.throws(() => ok("co.uk.", "https://shop.co.uk."), /SecurityError/);
  assert.throws(() => ok("github.io.", "https://alice.github.io."), /SecurityError/);
  assert.throws(() => ok("example.com.", "https://example.com."), /SecurityError/);
  assert.throws(() => ok("example..com", "https://a.example..com"), /SecurityError/);
});

test("passkeys: the UV flag is set only for a verified user", async () => {
  const flagsOf = (authenticatorData: unknown) => Uint8Array.fromBase64(String(authenticatorData), { alphabet: "base64url" })[32]!;
  const input = { origin: "https://example.com", rpId: "example.com", rpName: "E", challenge: "Yw", user: { id: "dQ", name: "u", displayName: "U" }, discoverable: true };
  const made = await createCredential({ ...input, uv: false });
  assert.equal(flagsOf(made.response.authenticatorData) & 0x04, 0);
  assert.equal(flagsOf(made.response.authenticatorData) & 0x01, 0x01, "user presence");
  assert.equal(flagsOf((await createCredential({ ...input, uv: true })).response.authenticatorData) & 0x04, 0x04);
  const cred = made.fido2Credential as Record<string, unknown>;
  assert.equal(flagsOf((await sign(cred, { origin: input.origin, challenge: "Yw", uv: false })).authenticatorData) & 0x04, 0);
  assert.equal(flagsOf((await sign(cred, { origin: input.origin, challenge: "Yw", uv: true })).authenticatorData) & 0x04, 0x04);
});

test("passkeys: a new credential carries Bitwarden's AAGUID", async () => {
  const made = await createCredential({ origin: "https://example.com", rpId: "example.com", rpName: "E", challenge: "Yw", user: { id: "dQ", name: "u", displayName: "U" }, discoverable: true, uv: false });
  // authData: rpIdHash (32) | flags (1) | counter (4) | AAGUID (16) | ...
  const data = Uint8Array.fromBase64(String(made.response.authenticatorData), { alphabet: "base64url" });
  assert.equal(Buffer.from(data.subarray(37, 53)).toString("hex"), "d548826e79b4db40a3d811116f7e8349");
});

test("passkeys: a conditional create sets neither UP nor UV", async () => {
  const made = await createCredential({ origin: "https://example.com", rpId: "example.com", rpName: "E", challenge: "Yw", user: { id: "dQ", name: "u", displayName: "U" }, discoverable: true, uv: false, up: false });
  const flagsByte = Uint8Array.fromBase64(String(made.response.authenticatorData), { alphabet: "base64url" })[32]!;
  assert.equal(flagsByte & 0x05, 0);
  assert.equal(flagsByte & 0x40, 0x40, "attested credential data");
});

test("passkeys: a call from a cross-origin frame says so in clientDataJSON, with the top origin", async () => {
  const input = { origin: "https://pay.example", rpId: "pay.example", rpName: "P", challenge: "Yw", user: { id: "dQ", name: "u", displayName: "U" }, discoverable: true, uv: false };
  const cd = (b64: unknown) => JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(String(b64), { alphabet: "base64url" })));
  assert.deepEqual(cd((await createCredential(input)).response.clientDataJSON), { type: "webauthn.create", challenge: "Yw", origin: "https://pay.example", crossOrigin: false });
  const made = await createCredential({ ...input, topOrigin: "https://shop.example" });
  assert.deepEqual(cd(made.response.clientDataJSON), { type: "webauthn.create", challenge: "Yw", origin: "https://pay.example", crossOrigin: true, topOrigin: "https://shop.example" });
  const got = await sign(made.fido2Credential as Record<string, unknown>, { origin: "https://pay.example", challenge: "Yw", uv: false, topOrigin: "https://shop.example" });
  assert.equal(cd(got.clientDataJSON).topOrigin, "https://shop.example");
});

test("passkeys ROR: checkRorRpId enforces HTTPS and valid non-public-suffix domain", () => {
  checkRorRpId("example.com", "https://example.de", (d) => psl.isPublicSuffix(d));
  assert.throws(() => checkRorRpId("example.com", "http://example.de", (d) => psl.isPublicSuffix(d)), /SecurityError/);
  assert.throws(() => checkRorRpId("com", "https://example.de", (d) => psl.isPublicSuffix(d)), /SecurityError/);
  assert.throws(() => checkRorRpId("192.168.1.1", "https://example.de", (d) => psl.isPublicSuffix(d)), /SecurityError/);
  assert.throws(() => checkRorRpId("localhost", "https://example.de", (d) => psl.isPublicSuffix(d)), /SecurityError/);
  // Hostile rpId strings that could inject URL paths, ports, credentials or fragments into fetch(`https://${rpId}/...`):
  for (const bad of ["victim.com@attacker.com", "evil.com/admin?x=", "evil.com:8443", "evil.com#frag", "evil.com.", "evil.com "]) {
    assert.throws(() => checkRorRpId(bad, "https://example.de", (d) => psl.isPublicSuffix(d)), /SecurityError/, `expected rejection for ${bad}`);
  }
});

test("passkeys ROR: parseRelatedOrigins enforces HTTPS and the 5-label spec cap", () => {
  const body = JSON.stringify({
    origins: [
      "https://a.com",
      "https://a.co.uk", // same label "a" as a.com -> does not spend another slot
      "http://b.com", // non-https ignored
      "https://c.com",
      "https://d.com",
      "https://e.com",
      "https://f.com", // 5th distinct label
      "https://g.com", // 6th distinct label -> ignored per WebAuthn L3
    ],
  });
  const allowed = parseRelatedOrigins(body, psl);
  assert.deepEqual([...allowed], ["https://a.com", "https://a.co.uk", "https://c.com", "https://d.com", "https://e.com", "https://f.com"]);
  // WebAuthn L3: any non-string entry invalidates the whole origins list.
  assert.deepEqual([...parseRelatedOrigins(JSON.stringify({ origins: [42, "https://example.de"] }), psl)], []);
});

test("passkeys: uppercase stored rpId hashes lowercase rpId in assertion authData", async () => {
  const { fido2Credential } = await createCredential({
    origin: "https://example.com",
    rpId: "example.com",
    rpName: "Example",
    challenge: "Y2hhbGxlbmdl",
    user: { id: "dQ", name: "u", displayName: "u" },
    discoverable: true,
    uv: true,
  });
  const got = await sign({ ...fido2Credential, rpId: "EXAMPLE.COM" }, { origin: "https://example.com", challenge: "Y2hhbGxlbmdl", uv: true });
  const auth = Buffer.from(got.authenticatorData, "base64url");
  assert.ok(auth.subarray(0, 32).equals(createHash("sha256").update("example.com").digest()));
});

test("passkeys: an ES384 create makes a P-384 key (stored as Bitwarden clients store it) that signs", async () => {
  const input = { origin: "https://example.com", rpId: "example.com", rpName: "E", challenge: "Yw", user: { id: "dQ", name: "u", displayName: "U" }, discoverable: true, uv: true, p384: true };
  const made = await createCredential(input);
  assert.equal(made.fido2Credential.keyCurve, "P-384");
  assert.equal(made.response.publicKeyAlgorithm, -35);
  // authData: rpIdHash 32 | flags 1 | counter 4 | AAGUID 16 | idLen 2 | id | COSE key: {1: 2, 3: -35, -1: 2, -2: x(48), -3: y(48)}
  const data = Buffer.from(String(made.response.authenticatorData), "base64url");
  const cose = data.subarray(55 + data.readUInt16BE(53));
  assert.ok(cose.includes(Buffer.from([0x03, 0x38, 0x22])), "alg -35");
  assert.ok(cose.includes(Buffer.from([0x20, 0x02])), "crv P-384");
  assert.equal(cose.length, 1 + 2 + 3 + 2 + 2 * (1 + 2 + 48), "x and y are 48 bytes each");
  const got = await sign(made.fido2Credential, { origin: input.origin, challenge: "Yw", uv: true });
  const signed = Buffer.concat([Buffer.from(got.authenticatorData, "base64url"), createHash("sha256").update(Buffer.from(got.clientDataJSON, "base64url")).digest()]);
  const key = createPublicKey({ key: Buffer.from(String(made.response.publicKey), "base64url"), format: "der", type: "spki" });
  assert.ok(verify("sha384", signed, key, Buffer.from(got.signature, "base64url")));
});

test("PRF: the same credential and input give the same 32 bytes, at creation and every sign-in; other inputs differ", async () => {
  const input = { origin: "https://example.com", rpId: "example.com", rpName: "Ex", challenge: "Yw", user: { id: "dQ", name: "u", displayName: "U" }, discoverable: true, uv: true };
  const salt = new Uint8Array(32).fill(7).toBase64({ alphabet: "base64url", omitPadding: true });
  const other = new Uint8Array(32).fill(8).toBase64({ alphabet: "base64url", omitPadding: true });
  const made = await createCredential({ ...input, prf: { eval: { first: salt } } });
  const atCreate = made.response.prf;
  assert.equal(atCreate?.enabled, true);
  const got = await sign(made.fido2Credential, { origin: input.origin, challenge: "Yw", uv: true, prf: { first: salt, second: other } });
  assert.equal(got.prf?.results.first, atCreate?.results?.first);
  assert.notEqual(got.prf?.results.second, got.prf?.results.first);
  assert.equal(Uint8Array.fromBase64(got.prf?.results.first ?? "", { alphabet: "base64url" }).length, 32);
  const again = await prfResults(made.fido2Credential.keyValue, { first: salt });
  assert.equal(again.first, atCreate?.results?.first);
  const stranger = await createCredential(input);
  assert.equal(stranger.response.prf, undefined);
  assert.notEqual((await prfResults(stranger.fido2Credential.keyValue, { first: salt })).first, again.first);
  assert.equal((await sign(made.fido2Credential, { origin: input.origin, challenge: "Yw", uv: true })).prf, undefined);
});

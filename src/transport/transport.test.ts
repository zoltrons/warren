import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeServerUrl } from "../shared/url.ts";
import { accountKeysOf, parseTwoFactorChallenge, prelogin, type TokenResponse } from "./auth.ts";
import { getServerInfo } from "./config.ts";
import { errorMessage } from "./http.ts";

test("prelogin refuses a KDF the crypto core would read as another one", async () => {
  const serve = (body: unknown) => (globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch);
  const run = () => prelogin("https://vault.test", "a@b.test");
  serve({ kdf: 0, kdfIterations: 600_000 });
  assert.deepEqual(await run(), { type: 0, iterations: 600_000, memory: 0, parallelism: 0 });
  // 2^32 + 5000 reaches the core's u32 as 5000, after every check here saw a large number.
  for (const kdfIterations of [2 ** 32 + 5000, 600_000.5, -1, 1e300]) {
    serve({ kdf: 0, kdfIterations });
    await assert.rejects(run(), /whole number/, String(kdfIterations));
  }
  serve({ kdf: 256, kdfIterations: 600_000 }); // a u8 of 256 is 0
  await assert.rejects(run(), /0\|1/);
  serve({ kdf: 1, kdfIterations: 3, kdfMemory: 2 ** 32 + 64, kdfParallelism: 4 });
  await assert.rejects(run(), /whole number/);
});

test("server version: Vaultwarden's own release and web vault build, not the Bitwarden level /api/config reports", async () => {
  const json = (v: unknown) => new Response(JSON.stringify(v));
  const serve = (paths: Record<string, unknown>) =>
    (globalThis.fetch = (async (url: string) => {
      const path = new URL(url).pathname;
      return path in paths ? json(paths[path]) : new Response("not found", { status: 404 });
    }) as typeof fetch);
  const config = { version: "2026.6.0", server: { name: "Vaultwarden" } };
  serve({ "/api/config": config, "/api/version": "1.37.5-37b3da1b", "/vw-version.json": { version: "2026.11.2" }, "/version.json": { version: "2026.11.0" } });
  assert.deepEqual(await getServerInfo("https://vault.test"), { version: "1.37.5-37b3da1b", name: "Vaultwarden", webVault: "2026.11.2" });
  // A server without /api/version and with only the Bitwarden web vault; then one with no web vault at all.
  serve({ "/api/config": config, "/version.json": { version: "2026.11.0" } });
  assert.deepEqual(await getServerInfo("https://vault.test"), { version: "2026.6.0", name: "Vaultwarden", webVault: "2026.11.0" });
  serve({ "/api/config": config });
  assert.deepEqual(await getServerInfo("https://vault.test"), { version: "2026.6.0", name: "Vaultwarden" });
});

test("errorMessage skips Vaultwarden's empty error_description", () => {
  const body = { error: "", error_description: "", ErrorModel: { Message: "Invalid TOTP code!" }, message: "Invalid TOTP code!" };
  assert.equal(errorMessage(body, 400), "Invalid TOTP code!");
  assert.equal(errorMessage({ error_description: "Username or password is incorrect" }, 400), "Username or password is incorrect");
  assert.match(errorMessage(null, 502), /HTTP 502\). It may be down/);
  assert.equal(errorMessage(null, 404), "HTTP 404");
  assert.equal(errorMessage({ message: "x".repeat(10_000) }, 500).length, 500, "a hostile server cannot flood the popup");
});

test("parseTwoFactorChallenge reads providers and email hint", () => {
  const body = { error: "invalid_grant", TwoFactorProviders: ["0", "1"], TwoFactorProviders2: { "0": null, "1": { Email: "a***@x.test" } } };
  assert.deepEqual(parseTwoFactorChallenge(body), { providers: [0, 1], emailHint: "a***@x.test" });
  assert.equal(parseTwoFactorChallenge({ error: "invalid_grant" }), undefined);
  // An empty or non-numeric list is a plain error (wrong password), not a 2FA challenge.
  assert.equal(parseTwoFactorChallenge({ error: "invalid_grant", TwoFactorProviders: [] }), undefined);
  assert.equal(parseTwoFactorChallenge({ error: "invalid_grant", TwoFactorProviders: ["x"] }), undefined);
});

test("normalizeServerUrl", () => {
  assert.equal(normalizeServerUrl(" vault.example.com/ "), "https://vault.example.com");
  assert.equal(normalizeServerUrl("http://localhost:8080/vw/"), "http://localhost:8080/vw");
  assert.equal(normalizeServerUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.throws(() => normalizeServerUrl("https://u:p@host"));
  assert.throws(() => normalizeServerUrl("ftp://host"));
  // Plain http would send the auth hash, tokens and vault in clear text.
  assert.throws(() => normalizeServerUrl("http://vault.example.com"));
  assert.throws(() => normalizeServerUrl("http://localhost.evil.test"));
});

test("a V2 token opens with its whole signed state; a V1 one with its private key, and a partial state stays V2", () => {
  const base = { access_token: "a", expires_in: 1, PrivateKey: "7.p" } as TokenResponse;
  assert.equal(accountKeysOf(base), "7.p");
  assert.equal(accountKeysOf({ ...base, AccountKeys: { publicKeyEncryptionKeyPair: { wrappedPrivateKey: "2.p" } } }), "7.p");
  const v2 = {
    publicKeyEncryptionKeyPair: { wrappedPrivateKey: "7.p", signedPublicKey: "spk" },
    signatureKeyPair: { wrappedSigningKey: "7.s" },
    securityState: { securityState: "ss" },
  };
  assert.deepEqual(JSON.parse(accountKeysOf({ ...base, AccountKeys: v2 })!), { privateKey: "7.p", signingKey: "7.s", signedPublicKey: "spk", securityState: "ss" });
  // A server that sends only part of it: the core gets a state it refuses, not a V1 private key.
  assert.deepEqual(JSON.parse(accountKeysOf({ ...base, AccountKeys: { securityState: { securityState: "ss" } } })!), { privateKey: "7.p", securityState: "ss" });
});

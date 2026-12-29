// e2e group "webauthn": WebAuthn two-step login and the side panel.
// Runs alone with --only webauthn (run.ts), together with the groups it imports.
import assert from "node:assert/strict";
import { passwordToken } from "../../src/transport/auth.ts";
import { call } from "../../src/transport/http.ts";
import { BASE, click, closingClick, step, authHash, register, ctx, sw, id, page, openSettings, loginAs, expectUnlocked, logout, authenticator, ensureSignedIn } from "./harness.ts";

await ensureSignedIn();
export const keyUser = await register("webauthn", [0, 600000, 0, 0]);
// Virtual authenticator on a page of the server origin registers the key like the web vault would.
export const regPage = await ctx.newPage();
await regPage.goto(`${BASE}/alive`);
export const regCdp = await ctx.newCDPSession(regPage);
await regCdp.send("WebAuthn.enable", { enableUI: false });
export const { authenticatorId: regAuth } = await regCdp.send("WebAuthn.addVirtualAuthenticator", { options: authenticator });
{
  const tok = await passwordToken(BASE, { email: keyUser.email, authHash: authHash(keyUser), deviceId: crypto.randomUUID() });
  // Vaultwarden's flow: get-webauthn trades the password for a verification token the next two calls need.
  const { userVerificationToken } = (await call(BASE, "POST", "/api/two-factor/get-webauthn", {
    token: tok.access_token,
    json: { masterPasswordHash: authHash(keyUser) },
  })) as { userVerificationToken: string };
  const json = { userVerificationToken };
  const { options: challenge } = (await call(BASE, "POST", "/api/two-factor/get-webauthn-challenge", { token: tok.access_token, json })) as { options: unknown };
  // The passkey shim offers to save this key in the vault; hand it to the security key instead.
  const handBack = ctx.waitForEvent("page", { predicate: (p) => p.url().includes("popup.html?passkey=") })
    .then((w) => closingClick(w, w.getByRole("button", { name: "Use another device or browser" })));
  const deviceResponse = await regPage.evaluate(async (opts: any) => {
    const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const b64u = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    opts.challenge = bytes(opts.challenge);
    opts.user.id = bytes(opts.user.id);
    opts.excludeCredentials = (opts.excludeCredentials ?? []).map((c: any) => ({ ...c, id: bytes(c.id) }));
    const c = (await navigator.credentials.create({ publicKey: opts })) as PublicKeyCredential;
    const r = c.response as AuthenticatorAttestationResponse;
    return { id: c.id, rawId: b64u(c.rawId), type: c.type, response: { attestationObject: b64u(r.attestationObject), clientDataJson: b64u(r.clientDataJSON) } };
  }, challenge);
  await handBack;
  await call(BASE, "POST", "/api/two-factor/webauthn", { token: tok.access_token, json: { ...json, id: 1, name: "e2e key", deviceResponse } });
}
export const { credentials } = await regCdp.send("WebAuthn.getCredentials", { authenticatorId: regAuth });
await regPage.close();

await step("WebAuthn two-step login through the server's connector page", async () => {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: authenticator });
  await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: credentials[0]! });
  await logout();
  // The virtual key answers at once, so the 2FA screen may be gone before we look; watch the connector frame instead.
  const connector = page.waitForEvent("framenavigated", (f) => f.url().startsWith(`${BASE}/webauthn-connector.html`));
  await loginAs(keyUser);
  await connector;
  await expectUnlocked();
  await cdp.detach();
});

await step("side panel: same UI, fluid width, offered from settings", async () => {
  assert.equal((await sw.evaluate(() => chrome.sidePanel.getOptions({}))).path, "sidepanel.html");
  const panel = await ctx.newPage();
  await panel.setViewportSize({ width: 520, height: 800 });
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await panel.getByRole("searchbox", { name: "Search vault" }).waitFor();
  assert.equal(await panel.evaluate(() => document.body.getBoundingClientRect().width), 520);
  await openSettings("Account", panel);
  assert.equal(await panel.getByRole("button", { name: "Open in side panel" }).count(), 0);
  await panel.close();
  await openSettings("Account");
  await page.getByRole("button", { name: "Open in side panel" }).waitFor();
  await page.getByRole("button", { name: "Vault", exact: true }).click();
});

// Log in with a passkey (Vaultwarden after 1.37.5): added in the settings with a PRF key set, it logs in and opens the
// vault without the master password. The server allows the e2e build's origin (PASSKEY_LOGIN_EXTRA_ORIGINS).
// Only a release without the route (404) skips: a broken or misconfigured one fails here.
const passkeyStatus = (await fetch(`${BASE}/identity/accounts/webauthn/assertion-options`)).status;
if (passkeyStatus !== 404) assert.equal(passkeyStatus, 200, "passkey login challenge");
const passkeyServer = passkeyStatus === 200;
if (!passkeyServer) console.log("    this Vaultwarden has no passkey login: the step runs on testing");
if (passkeyServer) await step("passkey login: a passkey added in settings logs in and opens the vault", async () => {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { ...authenticator, transport: "internal", hasPrf: true } });
  const user = await register("passkeylogin", [0, 600000, 0, 0]);
  await logout();
  await loginAs(user);
  await expectUnlocked();
  await openSettings("Security");
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.getByLabel("Master password", { exact: true }).fill(user.password);
  await click("Add");
  await page.getByText("Logs in and opens the vault", { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByText(/^(Synced|Device-bound)$/).waitFor({ timeout: 5_000 });
  await logout();
  await click("Log in with passkey");
  await expectUnlocked();
  await cdp.detach();
});

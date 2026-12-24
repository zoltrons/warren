// e2e group "vault": vault list, items, edit, folders, trash, orgs, import/export, settings.
// Runs alone with --only vault (run.ts), together with the groups it imports.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { answerAuthRequest, authRequestStatus, createAuthRequest, passwordToken, pendingAuthRequests } from "../../src/transport/auth.ts";
import { call } from "../../src/transport/http.ts";
import { emailBreaches } from "../../src/transport/vault.ts";
import { BASE, TOTP_KEY, wasm, lockWasm, step, authHash, poll, totpNow, apiSession, ctx, sw, readClipboard, page, openSettings, open, fill, click, expectUnlocked, unlockIfLocked, logout, rows, back } from "./harness.ts";
import { vaultUser } from "./vault-fixture.ts";
export { vaultUser };

await step("vault: sync, list, search, folder filter", async () => {
  await page.getByRole("listitem").filter({ hasText: "GitHub" }).waitFor();
  assert.equal(await rows().count(), 3);
  await page.getByRole("searchbox").fill("wifi");
  assert.equal(await rows().count(), 1);
  await page.getByRole("searchbox").fill("");
  await page.getByRole("button", { name: "Folders", exact: true }).click();
  const folderSearch = page.getByRole("searchbox", { name: "Search folders" });
  await folderSearch.fill("missing folder");
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  assert.equal(await folderSearch.inputValue(), "");
  await folderSearch.fill("wor");
  const work = page.getByRole("button", { name: "Work", exact: true });
  await work.waitFor();
  await folderSearch.press("ArrowDown");
  assert.ok(await work.evaluate((b) => b === document.activeElement));
  await page.keyboard.press("ArrowUp");
  assert.ok(await folderSearch.evaluate((el) => el === document.activeElement));
  await folderSearch.press("Enter");
  await page.getByRole("searchbox", { name: "Search folders" }).waitFor({ state: "hidden" });
  assert.equal(await rows().count(), 1);
  // textContent: innerText leaves out rows not rendered yet (content-visibility: auto, popup.css).
  assert.match((await rows().first().textContent()) ?? "", /GitHub/);
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await page.getByRole("button", { name: "Note", exact: true }).waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  const note = page.getByRole("button", { name: "Note", exact: true });
  assert.ok(await note.evaluate((b) => b === document.activeElement));
  await page.keyboard.press("Enter");
  assert.equal(await rows().count(), 0);
  await page.getByRole("button", { name: "Work", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search folders" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".filter-bar").getByRole("button", { name: "Clear filters" }).click();
  assert.equal(await rows().count(), 3);
  const vaultSearch = page.getByRole("searchbox", { name: "Search vault" });
  await vaultSearch.fill("github");
  await page.getByRole("button", { name: "Favorites", exact: true }).click();
  assert.equal(await rows().count(), 0);
  await page.locator(".filter-bar").getByRole("button", { name: "Clear filters" }).click();
  assert.equal(await vaultSearch.inputValue(), "github");
  assert.equal(await rows().count(), 1);
  await vaultSearch.fill("");
  await click("Folders");
  await page.getByRole("checkbox", { name: "Work", exact: true }).click();
  await page.getByRole("checkbox", { name: "No folder", exact: true }).click();
  await click("Apply");
  assert.equal(await rows().count(), 3);
  await page.locator(".filter-bar").getByRole("button", { name: "Clear filters" }).click();
  // Back from an item: the row is where it was on screen and has focus (popup.ts scroll memory).
  const github = rows().filter({ hasText: "GitHub" }).first();
  const top = await github.evaluate((e) => e.getBoundingClientRect().top);
  await github.click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.waitForFunction((t) => {
    const a = document.activeElement as HTMLElement | null;
    return !!a?.textContent?.includes("GitHub") && Math.abs(a.getBoundingClientRect().top - t) < 1;
  }, top);
  // Opening builds the list once: the site matches come with it, and the sync after it, finding nothing new, only
  // spins the sync button. Counted from before the popup's own script runs, so a fast sync cannot slip past.
  await page.addInitScript(() =>
    addEventListener("DOMContentLoaded", () => {
      const app = document.getElementById("app")!;
      const w = window as unknown as { listRenders: number };
      w.listRenders = 0;
      new MutationObserver(() => void (app.querySelector(".list-body [role=listitem]") && w.listRenders++)).observe(app, { childList: true });
    }),
  );
  await open();
  await rows().first().waitFor();
  await page.waitForTimeout(200); // give the background sync a moment to start and settle
  await page.waitForFunction(() => document.getElementById("vault-sync")?.matches(":not(:disabled, .spin)"));
  assert.equal(await page.evaluate(() => (window as unknown as { listRenders: number }).listRenders), 1, "the list was built more than once");
});

await step("website icons are off by default, come from the server's icon service and can be turned off", async () => {
  const icon = () => rows().filter({ hasText: "GitHub" }).locator(".tile img");
  // Off by default: the hosts would reach the server in clear text.
  assert.equal(await icon().count(), 0);
  await openSettings("Appearance");
  await page.getByLabel("Show website icons").check();
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  // Fetched once from the server's icon service (to check its tone), then shown from a blob URL.
  await icon().waitFor();
  assert.match((await icon().getAttribute("src")) ?? "", /^blob:/);
  const url = `${BASE}/icons/github.com/icon.png`;
  assert.ok(await page.evaluate((u) => performance.getEntriesByType("resource").some((e) => e.name === u), url), "icon not fetched from the server");
  assert.equal(await rows().filter({ hasText: "Wifi note" }).locator(".tile img").count(), 0);
  await openSettings("Appearance");
  await page.getByLabel("Show website icons").uncheck();
  await poll("icons setting saved", () => sw.evaluate(async () => (await chrome.storage.local.get("settings")).settings?.favicons === false));
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  await rows().filter({ hasText: "GitHub" }).waitFor();
  assert.equal(await icon().count(), 0);
});

await step("settings: a list of pages, and a search finds rows from every page", async () => {
  await page.getByRole("button", { name: "Settings" }).click();
  const nav = page.locator(".settings-nav");
  const phishing = page.getByText("Warn about phishing sites", { exact: true }); // a Security watchdog row
  await nav.waitFor();
  assert.equal(await phishing.isVisible(), false);
  const search = page.getByRole("searchbox", { name: "Search settings" });
  await search.fill("phishing");
  await phishing.waitFor();
  assert.equal(await nav.isVisible(), false);
  await search.fill("");
  await nav.waitFor();
  assert.equal(await phishing.isVisible(), false);
  await page.getByRole("button", { name: "Vault", exact: true }).click();
});

await step("item view: reveal password, TOTP matches, hidden field, copy schedules clearing", async () => {
  await rows().filter({ hasText: "GitHub" }).click();
  await page.getByRole("heading", { name: "GitHub" }).waitFor();
  await page.getByRole("button", { name: "Show password" }).first().click();
  await page.getByText("gh-secret-1").waitFor();
  const shown = (await page.locator("[data-totp]").innerText()).replace(/\s/g, "");
  assert.ok([totpNow().code, JSON.parse(wasm.totp(TOTP_KEY, Date.now() - 30_000)).code].includes(shown), `totp ${shown}`);
  assert.ok(!(await page.locator("#app").innerText()).includes("4321"), "hidden custom field shown in clear");
  await page.getByTitle("Copy Username").click();
  await page.locator(".body.copied .label").filter({ hasText: "Copied" }).waitFor();
  await page.getByRole("status").filter({ hasText: "Copied" }).waitFor();
  assert.ok(await sw.evaluate(() => chrome.alarms.get("clipboard")), "clipboard clear alarm not scheduled");
  assert.equal(await readClipboard(), "octo");
  await sw.evaluate(() => chrome.alarms.create("clipboard", { when: Date.now() + 50 }));
  await poll("clipboard cleared", async () => (await readClipboard()) === "");
  await back();
});

await step("card shown with masked number and editable", async () => {
  await rows().filter({ hasText: "Visa" }).click();
  await page.getByRole("heading", { name: "Visa" }).waitFor();
  const text = await page.locator("#app").innerText();
  assert.ok(text.includes("Ada L") && !text.includes("4111111111111111"));
  assert.equal(await page.getByRole("button", { name: "Edit" }).count(), 1);
  await back();
});

const historyLength = () => sw.evaluate(async () => ((await chrome.storage.local.get("genHistory")).genHistory ?? []).length);

await step("create login in popup; server copy decrypts independently", async () => {
  const history = await historyLength();
  await page.getByRole("button", { name: "New item" }).click();
  await fill("Name", "Example");
  await page.getByRole("button", { name: "Generate username" }).click();
  await page.getByRole("button", { name: "Use this username" }).click();
  assert.notEqual(await page.getByLabel("Username", { exact: true }).inputValue(), "");
  await fill("Username", "alice");
  // The generator keeps the form as it was, and its settings apply to the value it hands back.
  await page.getByRole("button", { name: "Generate password" }).click();
  await page.getByRole("button", { name: "Use this password" }).waitFor();
  const length = page.getByRole("slider", { name: "Length" });
  await length.fill("30");
  await page.waitForFunction(() => document.querySelector("output")?.textContent?.length === 30);
  await page.getByRole("button", { name: "Use this password" }).click();
  assert.equal((await page.getByLabel("Password", { exact: true }).inputValue()).length, 30);
  assert.equal(await page.getByLabel("Username", { exact: true }).inputValue(), "alice");
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Example");
  // What the editor took from the generator is in its history, should the item never be saved.
  await poll("used values in the generator history", async () => (await historyLength()) === history + 2);
  await page.getByRole("button", { name: "Generate password" }).click();
  await length.fill("20"); // later steps expect the default length
  await page.waitForFunction(() => document.querySelector("output")?.textContent?.length === 20);
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Add website" }).click();
  await fill("Website 1", "example.com");
  await page.getByRole("button", { name: "Add website" }).click();
  await fill("Website 2", "https://login.example.com");
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "Example" }).waitFor();
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Example");
  s.done();
  assert.equal(c?.login.username, "alice");
  assert.equal(c?.login.password.length, 30);
  assert.deepEqual(c?.login.uris.map((u: { uri: string }) => u.uri), ["example.com", "https://login.example.com"]);
});

await step("edit password keeps history; a stale edit is refused and reported as changed elsewhere", async () => {
  await rows().filter({ hasText: "GitHub" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  await fill("Password", "gh-secret-2");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("heading", { name: "GitHub" }).waitFor();
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "GitHub");
  s.done();
  assert.equal(c?.login.password, "gh-secret-2");
  assert.equal(c?.passwordHistory?.[0]?.password, "gh-secret-1");
  assert.equal(c?.fields?.[0]?.value, "4321", "custom field lost on edit");
  assert.equal(c?.login.totp, TOTP_KEY, "totp lost on edit");
  // Another client edits it; our now-stale copy must not overwrite that (Vaultwarden's conflict check needs > 1 s delta).
  await page.waitForTimeout(2100);
  const other = await apiSession(vaultUser);
  await other.update({ ...c, notes: "edited elsewhere" });
  other.done();
  await page.getByRole("button", { name: "Edit" }).click();
  await fill("Password", "gh-secret-3");
  await page.getByRole("button", { name: "Save" }).click();
  // Warren fetches the newer copy and says so; a second Save would replace it (the user decides), Cancel keeps it.
  await page.getByRole("alert").filter({ hasText: "changed on another device" }).waitFor();
  const s2 = await apiSession(vaultUser);
  const kept = (await s2.ciphers()).find((x) => x.name === "GitHub");
  s2.done();
  assert.deepEqual([kept?.notes, kept?.login.password], ["edited elsewhere", "gh-secret-2"], "the refused save changed nothing");
  // Unsaved edits: the first Cancel warns and offers Discard, the second leaves.
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("status").filter({ hasText: "Unsaved changes" }).waitFor();
  await page.getByRole("button", { name: "Cancel" }).click();
  await back();
});

await step("a popup closed on unsaved edits opens on them again; discarded, they stay gone", async () => {
  await page.getByRole("button", { name: "New item" }).click();
  await fill("Name", "Half-typed");
  await open(); // the popup closes at once: its last edit goes as it closes (pagehide)
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Half-typed");
  // Still unsaved: Cancel warns first, as it would have before the popup closed.
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("status").filter({ hasText: "Unsaved changes" }).waitFor();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("searchbox", { name: "Search vault" }).waitFor();
  await open();
  await page.getByRole("searchbox", { name: "Search vault" }).waitFor();
  assert.equal(await page.getByLabel("Name", { exact: true }).count(), 0, "a discarded draft came back");
});

await step("external change arrives with sync", async () => {
  const s = await apiSession(vaultUser);
  await s.create({ type: 2, name: "Added elsewhere", secureNote: { type: 0 } });
  s.done();
  await page.getByRole("button", { name: "Sync now" }).click();
  await rows().filter({ hasText: "Added elsewhere" }).waitFor();
});

await step("push: a change made elsewhere shows in the open popup without a sync", async () => {
  const s = await apiSession(vaultUser);
  await s.create({ type: 2, name: "Pushed in", secureNote: { type: 0 } });
  s.done();
  await rows().filter({ hasText: "Pushed in" }).waitFor({ timeout: 10_000 });
});

await step("login request from another device: notification, heads-up, phrase, approval hands over the user key", async () => {
  // Another device of the same account (Vaultwarden only takes requests from known devices).
  const other = crypto.randomUUID();
  await passwordToken(BASE, { email: vaultUser.email, authHash: authHash(vaultUser), deviceId: other });
  const { publicKey } = JSON.parse(wasm.authRequestCreate(vaultUser.email)) as { publicKey: string };
  const accessCode = randomBytes(16).toString("hex");
  const req = await createAuthRequest(BASE, { email: vaultUser.email, publicKey, deviceId: other, accessCode });
  // It slides in at the top of the open popup instead of taking the screen over.
  const card = page.getByRole("region", { name: "Notifications" });
  await card.getByRole("button", { name: "Review" }).waitFor({ timeout: 10_000 });
  // Closed, it is not answered: it waits under the bell.
  await card.getByRole("button", { name: "Dismiss" }).click();
  await card.waitFor({ state: "detached" });
  await page.getByRole("button", { name: /notification/ }).click();
  await page.getByRole("button", { name: "A login request from another device" }).click();
  await page.getByRole("heading", { name: "Login request" }).waitFor();
  assert.ok((await sw.evaluate(() => chrome.notifications.getAll()))["loginRequest"], "no notification");
  assert.equal(await page.locator(".phrase").textContent(), wasm.authRequestFingerprint(vaultUser.email, publicKey));
  await click("Approve");
  await page.getByRole("heading", { name: "Notifications" }).waitFor(); // where it was opened from
  await page.getByRole("button", { name: "Back" }).click();
  await expectUnlocked();
  assert.ok(!(await sw.evaluate(() => chrome.notifications.getAll()))["loginRequest"], "notification left behind");
  // The requester logs in with the access code and opens the vault with the key we sent.
  const answer = await authRequestStatus(BASE, req.id, accessCode);
  assert.ok(answer.requestApproved && answer.key);
  const t = await passwordToken(BASE, { email: vaultUser.email, authHash: accessCode, deviceId: other, authRequest: req.id });
  wasm.authRequestUnlock(answer.key!, t.PrivateKey);
  const sync = (await call(BASE, "GET", "/api/sync?excludeDomains=true", { token: t.access_token })) as { ciphers: { organizationId?: string }[] };
  const names = sync.ciphers.filter((c) => !c.organizationId).map((c) => JSON.parse(wasm.decryptCipher(JSON.stringify(c))).name);
  assert.ok(names.includes("Pushed in"), names.join());
  lockWasm();
});

await step("log in with device: approved on another device, no master password", async () => {
  await logout();
  await fill("Email", vaultUser.email);
  await click("Log in with device");
  const phrase = await page.locator(".phrase").textContent();
  // The approving device: an unlocked session that checks the phrase against the request's public key.
  const approver = crypto.randomUUID();
  const tok = await passwordToken(BASE, { email: vaultUser.email, authHash: authHash(vaultUser), deviceId: approver });
  const h = wasm.deriveMasterKey(vaultUser.password, vaultUser.email, ...vaultUser.kdf);
  wasm.unlockUserKey(h, tok.Key!, tok.PrivateKey);
  const [r] = await pendingAuthRequests(BASE, tok.access_token);
  assert.ok(r, "request not on the server");
  assert.equal(wasm.authRequestFingerprint(vaultUser.email, r.publicKey), phrase);
  await answerAuthRequest(BASE, tok.access_token, r.id, { key: wasm.authRequestApprove(r.publicKey), deviceId: approver, approve: true });
  lockWasm();
  await expectUnlocked();
  await rows().filter({ hasText: "Pushed in" }).waitFor();
  // The stored account still unlocks with the master password.
  await page.getByRole("button", { name: "Lock now" }).click();
  await page.getByRole("heading", { name: "Vault locked" }).waitFor();
  await fill("Master password", vaultUser.password);
  await click("Unlock");
  await expectUnlocked();
});

await step("attachments: upload in the popup, download decrypts, server copy decrypts", async () => {
  await rows().filter({ hasText: "Wifi note" }).click();
  await page.getByRole("heading", { name: "Wifi note" }).waitFor();
  await page.getByLabel("Add attachment").setInputFiles({ name: "router.txt", mimeType: "text/plain", buffer: Buffer.from("admin / 1234\n") });
  const button = page.getByRole("button", { name: "Download router.txt" });
  await button.waitFor();
  const [dl] = await Promise.all([page.waitForEvent("download"), button.click()]);
  assert.equal(dl.suggestedFilename(), "router.txt");
  assert.equal(readFileSync(await dl.path()).toString(), "admin / 1234\n");
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Wifi note");
  s.done();
  assert.equal(c?.attachments?.[0]?.fileName, "router.txt");
  await back();
});

await step("archive: leaves the list, shows in the archive, comes back", async () => {
  await rows().filter({ hasText: "Wifi note" }).click();
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Archived" }).waitFor();
  assert.equal(await rows().filter({ hasText: "Wifi note" }).count(), 0);
  let s = await apiSession(vaultUser);
  assert.ok((await s.ciphers()).find((x) => x.name === "Wifi note")?.archivedDate, "not archived on the server");
  s.done();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("button", { name: "Archive (1)" }).click();
  const query = page.getByRole("searchbox", { name: "Search vault" });
  await query.fill("GitHub");
  assert.equal(await rows().count(), 0);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("button", { name: "Archive (0)" }).waitFor();
  await page.keyboard.press("Escape");
  await query.fill("");
  await rows().filter({ hasText: "Wifi note" }).click();
  await page.getByText("This item is archived").waitFor();
  await page.getByRole("button", { name: "Unarchive" }).click();
  await page.getByRole("status").filter({ hasText: "Moved back to the vault" }).waitFor();
  await rows().filter({ hasText: "Wifi note" }).waitFor();
  s = await apiSession(vaultUser);
  assert.ok(!(await s.ciphers()).find((x) => x.name === "Wifi note")?.archivedDate, "still archived on the server");
  s.done();
});

await step("security report: breach check finds only the login whose hash HIBP lists", async () => {
  // Earlier steps edited this login, so take its password as the server has it now.
  const s = await apiSession(vaultUser);
  const password = (await s.ciphers()).find((x) => x.name === "GitHub")?.login?.password as string;
  s.done();
  assert.ok(password, "GitHub has no password");
  const hex = createHash("sha1").update(password).digest("hex").toUpperCase();
  const asked: string[] = [];
  await ctx.route("https://api.pwnedpasswords.com/range/*", (route) => {
    const prefix = route.request().url().split("/").pop()!;
    asked.push(prefix);
    void route.fulfill({ status: 200, contentType: "text/plain", body: prefix === hex.slice(0, 5) ? `${hex.slice(5)}:7\r\n` : "0000000000000000000000000000000000A:0\r\n" });
  });
  // A login on a site that offers TOTP, with none set up, is listed; it is removed again at the end.
  const s0 = await apiSession(vaultUser);
  const dropbox = await s0.create({ type: 1, name: "Dropbox no 2FA", login: { username: "d@example.test", password: "Zq8!rT4mVx2#", uris: [{ uri: "https://www.dropbox.com/login", match: null }] } });
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  await rows().filter({ hasText: "Dropbox no 2FA" }).first().waitFor();
  await openSettings("Security watchdog");
  await page.getByRole("button", { name: "Security report" }).click();
  await page.getByRole("heading", { name: "Security report" }).waitFor();
  await page.getByRole("heading", { name: "Two-step codes available but not set up (1)" }).waitFor();
  await page.getByRole("button", { name: "Check for breached passwords" }).click();
  await page.getByRole("heading", { name: "Passwords found in breaches (1)" }).waitFor();
  assert.ok(asked.includes(hex.slice(0, 5)), "the prefix was not asked for");
  assert.ok(asked.every((p) => /^[0-9A-F]{5}$/.test(p)), "more than a 5-digit prefix left the device");
  await ctx.unroute("https://api.pwnedpasswords.com/range/*");
  // Back to where the report was opened from, not to the list.
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("heading", { name: "Security watchdog" }).waitFor();
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  await call(BASE, "DELETE", `/api/ciphers/${dropbox.id}`, { token: s0.token });
  s0.done();
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  await page.waitForFunction(() => !document.body.textContent?.includes("Dropbox no 2FA"));
});

await step("duplicate logins: merged into the chosen one, the copy goes to the trash", async () => {
  const s = await apiSession(vaultUser);
  const uris = [{ uri: "https://dupe.example/login", match: null }];
  const keyValue = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  const fido2 = { credentialId: randomUUID(), keyType: "public-key", keyAlgorithm: "ECDSA", keyCurve: "P-256", keyValue, rpId: "dupe.example", userHandle: "AQID", userName: "ada", counter: "0", discoverable: "true", creationDate: new Date().toISOString() };
  const kept = await s.create({ type: 1, name: "Dupe kept", login: { username: "ada", password: "still-valid", uris } });
  const copy = await s.create({ type: 1, name: "Dupe copy", notes: "from the import", login: { username: "Ada", password: "outdated", totp: TOTP_KEY, fido2Credentials: [fido2], uris: [...uris, { uri: "https://dupe.example/admin", match: null }] } });
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  await rows().filter({ hasText: "Dupe copy" }).first().waitFor();
  await openSettings("Security watchdog");
  await page.getByRole("button", { name: "Duplicate logins" }).click();
  await page.getByRole("heading", { name: "dupe.example" }).waitFor();
  await page.getByRole("button", { name: "Merge 2 logins" }).click();
  await page.getByRole("menuitem", { name: /Dupe kept/ }).click();
  await page.getByRole("status").filter({ hasText: "Merged" }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "dupe.example" }).count(), 0);
  const all = await s.ciphers();
  const merged = all.find((x) => x.id === kept.id);
  assert.equal(merged?.login?.password, "still-valid");
  assert.equal(merged?.login?.totp, TOTP_KEY);
  assert.equal(merged?.notes, "from the import");
  assert.equal(merged?.login?.fido2Credentials?.[0]?.keyValue, keyValue, "the passkey's private key survived the merge");
  assert.deepEqual(merged?.login?.uris?.map((u: { uri: string }) => u.uri), ["https://dupe.example/login", "https://dupe.example/admin"]);
  assert.equal(merged?.passwordHistory?.[0]?.password, "outdated");
  assert.ok(all.find((x) => x.id === copy.id)?.deletedDate, "the copy is not in the trash");
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("heading", { name: "Security watchdog" }).waitFor();
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  for (const id of [kept.id, copy.id]) await call(BASE, "DELETE", `/api/ciphers/${id}`, { token: s.token });
  s.done();
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  await page.waitForFunction(() => !document.body.textContent?.includes("Dupe kept"));
});

await step("server HIBP proxy: without an admin key the extension's lookup says so", async () => {
  const s = await apiSession(vaultUser);
  const r = await emailBreaches(BASE, s.token, "someone@example.test");
  s.done();
  assert.deepEqual(r, { status: "unconfigured" });
});

await step("move to trash", async () => {
  await rows().filter({ hasText: "Wifi note" }).click();
  await page.getByRole("button", { name: "Move to trash" }).click();
  await page.getByRole("status").filter({ hasText: "Moved to trash" }).waitFor();
  assert.equal(await rows().filter({ hasText: "Wifi note" }).count(), 0);
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Wifi note");
  s.done();
  assert.ok(c?.deletedDate, "not in server trash");
});

await step("trash: restore, then delete forever", async () => {
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("button", { name: "Trash (1)" }).click();
  await rows().filter({ hasText: "Wifi note" }).click();
  await page.getByText("This item is in the trash").waitFor();
  await page.getByRole("button", { name: "Restore" }).click();
  await page.getByRole("status").filter({ hasText: "Restored" }).waitFor();
  await rows().filter({ hasText: "Wifi note" }).click();
  await page.getByRole("button", { name: "Move to trash" }).click();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("button", { name: "Trash (1)" }).click();
  await rows().filter({ hasText: "Wifi note" }).click();
  await page.getByRole("button", { name: "Delete forever" }).dblclick(); // one gesture: it asks, it does not delete
  await page.getByRole("button", { name: "Click again to delete forever" }).click();
  await page.getByRole("status").filter({ hasText: "Deleted" }).waitFor();
  const s = await apiSession(vaultUser);
  assert.equal((await s.ciphers()).filter((x) => x.name === "Wifi note").length, 0);
  s.done();
});

await step("editor: bank account and passport are created, shown and stored encrypted", async () => {
  await page.getByRole("button", { name: "New item" }).click();
  await page.getByLabel("Item type").selectOption({ label: "Bank account" });
  await fill("Name", "Main bank");
  await fill("Bank name", "Acme Bank");
  await fill("Account number", "12345678");
  await fill("IBAN", "DE89370400440532013000");
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "Main bank" }).waitFor();
  await page.getByRole("button", { name: "New item" }).click();
  await page.getByLabel("Item type").selectOption({ label: "Passport" });
  await fill("Name", "My passport");
  await fill("Given name", "Ada");
  await fill("Surname", "Lovelace");
  await fill("Passport number", "P1234567");
  await page.getByRole("button", { name: "Save" }).click();
  // The sub line shows the holder's name; the item page is not opened, so "Recently opened" stays as later steps expect.
  await rows().filter({ hasText: "Ada Lovelace" }).waitFor();
  await rows().filter({ hasText: "Acme Bank" }).waitFor();
  const s = await apiSession(vaultUser);
  const all = await s.ciphers();
  s.done();
  const bank = all.find((x) => x.name === "Main bank");
  assert.deepEqual([bank?.type, bank?.bankAccount?.bankName, bank?.bankAccount?.iban], [6, "Acme Bank", "DE89370400440532013000"]);
  const pp = all.find((x) => x.name === "My passport");
  assert.deepEqual([pp?.type, pp?.passport?.givenName, pp?.passport?.passportNumber], [8, "Ada", "P1234567"]);
});

await step("default-manager banner is dismissed for good; breach warning on save is opt-in", async () => {
  await page.getByText("Let Warren handle passwords in this browser").waitFor();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.getByText("Let Warren handle passwords in this browser").waitFor({ state: "hidden" });
  const hex = createHash("sha1").update("123456").digest("hex").toUpperCase();
  await ctx.route("https://api.pwnedpasswords.com/range/*", (route) => {
    const prefix = route.request().url().split("/").pop()!;
    void route.fulfill({ status: 200, contentType: "text/plain", body: prefix === hex.slice(0, 5) ? `${hex.slice(5)}:5\r\n` : "0000000000000000000000000000000000A:0\r\n" });
  });
  // Off by default: a save sends nothing to HIBP and warns about nothing.
  await page.getByRole("button", { name: "New item" }).click();
  await fill("Name", "Quiet save");
  await fill("Password", "123456");
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "Quiet save" }).waitFor();
  assert.equal(await page.getByText("known data breaches").count(), 0);
  // A weak password lights the bell (no banner on the list); its row opens the report, which lists it.
  assert.equal(await page.getByText(/Logins need attention/).count(), 0);
  await page.getByRole("button", { name: /notification/ }).click();
  await page.getByRole("button", { name: /Logins need attention/ }).click();
  await page.getByRole("heading", { name: /Weak passwords/ }).waitFor();
  await back(); // to the notifications it was opened from
  await page.getByRole("heading", { name: "Notifications" }).waitFor();
  // Dismissed, it stays away (a reopened popup too) until more logins need attention.
  await page.getByRole("button", { name: "Dismiss" }).click();
  await page.getByText(/Logins need attention/).waitFor({ state: "hidden" });
  await page.reload();
  await rows().filter({ hasText: "Quiet save" }).waitFor();
  assert.equal(await page.getByRole("button", { name: /notification/ }).count(), 0);
  await page.evaluate(() => localStorage.setItem("breachSave", "on"));
  await page.getByRole("button", { name: "New item" }).click();
  await fill("Name", "Loud save");
  await fill("Password", "123456");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Found in 5 known data breaches").waitFor();
  await page.evaluate(() => localStorage.setItem("breachSave", "off"));
  await ctx.unroute("https://api.pwnedpasswords.com/range/*");
});

await step("editor: new card with a hidden custom field; clone; favorite", async () => {
  await page.getByRole("button", { name: "New item" }).click();
  await page.getByLabel("Item type").selectOption({ label: "Card" });
  await fill("Name", "Work Amex");
  await fill("Cardholder name", "Ada Lovelace");
  await page.getByLabel("Brand").selectOption("Amex");
  await fill("Number", "378282246310005");
  await page.getByLabel("Expiration month").selectOption("7");
  await fill("Expiration year", "2031");
  await page.getByRole("button", { name: "Add field" }).click();
  await page.getByLabel("Field on the page").fill("PIN");
  await page.getByLabel("Value to fill").fill("9876");
  await page.getByRole("combobox").filter({ hasText: "Text" }).selectOption("1");
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "Work Amex" }).click();
  await page.getByRole("button", { name: "Favorite" }).click();
  await page.getByRole("status").filter({ hasText: "Saved" }).waitFor();
  await page.getByRole("button", { name: "Clone" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "Work Amex (copy)" }).waitFor();
  const s = await apiSession(vaultUser);
  const all = await s.ciphers();
  s.done();
  const c = all.find((x) => x.name === "Work Amex");
  assert.deepEqual([c?.type, c?.card.brand, c?.card.number, c?.card.expMonth, c?.card.expYear, c?.favorite], [3, "Amex", "378282246310005", "7", "2031", true]);
  assert.deepEqual(c?.fields, [{ name: "PIN", value: "9876", type: 1, linkedId: null }]);
  const copy = all.find((x) => x.name === "Work Amex (copy)");
  assert.equal(copy?.card.number, "378282246310005");
  // A new item gets a key of its own, and a clone does not keep the original's (SECURITY.md 10a).
  assert.ok(c?.key && copy?.key && c.key !== copy.key, "new item and clone each carry their own key");
});

await step("list: a copy marks its row; sorted by date, the rest of the vault has a heading", async () => {
  const card = page.getByRole("listitem").filter({ hasText: "Work Amex" }).first();
  await card.hover();
  await card.locator("[data-act=copy-card-num]").click();
  await card.locator(".row-main.copied").waitFor();
  assert.equal(await page.locator(".row-main.copied").count(), 1);
  assert.equal(await readClipboard(), "378282246310005");
  const sortBy = async (name: string) => {
    await click("Sort");
    await page.getByRole("menuitemradio", { name }).click();
  };
  const heading = page.getByRole("heading", { name: "All items" });
  assert.equal(await heading.count(), 0);
  await sortBy("Recently edited");
  await heading.waitFor();
  await sortBy("Name (A–Z)");
  await heading.waitFor({ state: "detached" });
});

await step("editor: a hidden field's old value goes to the password history when it changes", async () => {
  await rows().filter({ hasText: "Work Amex (copy)" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Value to fill").fill("1111");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("heading", { name: "Work Amex (copy)" }).waitFor();
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Work Amex (copy)");
  s.done();
  assert.equal(c?.fields?.[0]?.value, "1111");
  assert.equal(c?.passwordHistory?.[0]?.password, "PIN: 9876");
  await back();
});

await step("folders: create, rename, delete (names checked on the server)", async () => {
  const names = () => page.locator("input[aria-label=\"Folder name\"]");
  const index = (name: string) => page.evaluate((n) => [...document.querySelectorAll<HTMLInputElement>("input[aria-label=\"Folder name\"]")].findIndex((i) => i.value === n), name);
  const serverFolders = async () => {
    const s = await apiSession(vaultUser);
    const f = await s.folders();
    s.done();
    return f;
  };
  await page.getByRole("button", { name: "Folders", exact: true }).click();
  await page.getByRole("button", { name: "Manage folders" }).click();
  await page.getByLabel("New folder").fill("Banking");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLInputElement>("input[aria-label=\"Folder name\"]")].some((i) => i.value === "Banking"));
  assert.ok((await serverFolders()).includes("Banking"));
  const i = await index("Banking");
  await names().nth(i).fill("Bank");
  await page.getByRole("button", { name: "Rename" }).click(); // only on the row whose name changed
  await poll("folder renamed on server", async () => (await serverFolders()).includes("Bank"));
  await page.getByRole("button", { name: "Delete folder" }).nth(await index("Bank")).click();
  await page.getByRole("button", { name: "Click again to delete" }).click(); // a folder delete takes two clicks
  await page.waitForFunction(() => ![...document.querySelectorAll<HTMLInputElement>("input[aria-label=\"Folder name\"]")].some((i) => i.value === "Bank"));
  assert.ok(!(await serverFolders()).includes("Bank"));
  // A save the server refuses keeps what was typed, in the row and in the new-folder box, next to the error.
  await sw.evaluate(() => {
    const real = globalThis.fetch;
    (globalThis as { realFetch?: typeof fetch }).realFetch = real;
    globalThis.fetch = (async (u: RequestInfo | URL, init?: RequestInit) =>
      String(u).includes("/api/folders") && (init?.method === "PUT" || init?.method === "POST") ? new Response("{}", { status: 500 }) : real(u, init)) as typeof fetch;
  });
  try {
    await names().nth(await index("Work")).fill("Work renamed");
    await page.getByLabel("New folder").fill("Unsaved");
    await page.getByRole("button", { name: "Rename" }).click();
    await page.getByRole("alert").waitFor();
    assert.ok((await index("Work renamed")) >= 0, "the typed name was replaced after the failed rename");
    assert.equal(await page.getByLabel("New folder").inputValue(), "Unsaved");
  } finally {
    await sw.evaluate(() => void (globalThis.fetch = (globalThis as { realFetch?: typeof fetch }).realFetch!));
  }
  assert.ok((await serverFolders()).includes("Work"));
  await names().nth(await index("Work renamed")).fill("Work");
  await page.getByLabel("New folder").fill("");
  await page.getByRole("button", { name: "Back" }).click();
});

await step("generator: an alias API key survives closing the popup and a lock, encrypted at rest", async () => {
  await page.getByRole("button", { name: "Generator" }).click();
  await page.getByRole("combobox", { name: "Type" }).selectOption("alias");
  await page.getByLabel("API key").fill("sl-token-secret");
  // No blur and no change event: the popup just goes away, like a click outside it.
  await poll("alias key saved", () => sw.evaluate(async () => !!(await chrome.storage.local.get("aliasSettings")).aliasSettings));
  const raw = await sw.evaluate(async () => (await chrome.storage.local.get("aliasSettings")).aliasSettings);
  assert.ok(raw.startsWith("2.") && !raw.includes("sl-token-secret"), raw);
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "lock" }));
  await unlockIfLocked();
  await page.getByRole("button", { name: "Generator" }).click();
  await poll("alias key restored", async () => (await page.getByLabel("API key").inputValue()) === "sl-token-secret");
  await page.getByRole("button", { name: "Vault", exact: true }).click();
});

// Design review screenshots (not assertions): SHOTS=<dir> node tools/verify.mjs e2e --only vault
if (process.env.SHOTS) {
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const shot = (name: string) => page.locator("body").screenshot({ path: join(process.env.SHOTS!, `${scheme}-${name}.png`) });
    await page.getByRole("button", { name: "Vault", exact: true }).click();
    await shot("list");
    await rows().filter({ hasText: "GitHub" }).click();
    await page.getByRole("heading", { name: "GitHub" }).waitFor();
    await shot("item");
    await page.getByRole("button", { name: "Edit" }).click();
    await shot("edit");
    await page.getByRole("button", { name: "Cancel" }).click();
    await back();
    await page.getByRole("button", { name: "Generator" }).click();
    await shot("generator");
    await page.getByRole("button", { name: "Settings" }).click();
    await shot("settings");
  }
  await page.emulateMedia({ colorScheme: null });
  await page.getByRole("button", { name: "Vault", exact: true }).click();
}

await step("re-prompt: a flagged item's secrets need the master password again, until the next lock", async () => {
  await unlockIfLocked();
  const ask = (msg: Record<string, unknown>) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const saved = await ask({ type: "saveItem", item: { type: 2, name: "Guarded note", notes: "guarded secret", secureNote: { type: 0 }, reprompt: 1 } });
  const id: string = saved.data.items.find((i: { name: string }) => i.name === "Guarded note").id;
  // Every path that returns secrets is gated in the service worker, not only in the UI.
  for (const m of [{ type: "getItem", id }, { type: "totp", id }, { type: "downloadAttachment", cipherId: id, attachmentId: "x" }])
    assert.equal((await ask(m)).code, "reprompt", m.type);
  assert.equal((await ask({ type: "confirmReprompt", id, password: "wrong" })).code, "wrongPassword");
  assert.equal((await ask({ type: "repromptGranted", id })).data, false);
  assert.equal((await ask({ type: "confirmReprompt", id, password: vaultUser.password })).ok, true);
  assert.equal((await ask({ type: "getItem", id })).data.notes, "guarded secret");
  // The open item view polls this to hide the item again once the grant is gone.
  assert.equal((await ask({ type: "repromptGranted", id })).data, true);
  // On screen: an editor whose grant ran out goes behind the password, and leaving it never shows the item again.
  await page.reload();
  await rows().filter({ hasText: "Guarded note" }).first().click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Notes").waitFor();
  await sw.evaluate(() => (globalThis as any).warrenTest.revokeReprompts());
  await page.locator("#reprompt-password").waitFor({ timeout: 15_000 });
  assert.equal(await page.getByLabel("Notes").count(), 0);
  await page.getByRole("button", { name: "Back" }).click();
  await rows().filter({ hasText: "Guarded note" }).first().click();
  await page.locator("#reprompt-password").waitFor();
  assert.ok(!(await page.locator("body").innerText()).includes("guarded secret"));
  await ask({ type: "lock" });
  await unlockIfLocked();
  assert.equal((await ask({ type: "repromptGranted", id })).data, false, "grant survived a lock");
  assert.equal((await ask({ type: "getItem", id })).code, "reprompt", "grant survived a lock");
  await ask({ type: "deleteItem", id });
  await ask({ type: "purgeItem", id });
});

await step("filter memory survives reopening the popup and is cleared on lock", async () => {
  await click("Vault");
  const search = page.getByRole("searchbox", { name: "Search vault" });
  await search.fill("GitHub");
  await click("Filters");
  await click("Login");
  await rows().filter({ hasText: "GitHub" }).first().waitFor();
  await open();
  await page.locator(".filter-trigger").filter({ hasText: "Login" }).waitFor();
  assert.equal(await search.inputValue(), "GitHub");
  // A folder followed from the item view is remembered too (narrowTo).
  await rows().filter({ hasText: "GitHub" }).first().click();
  await page.getByRole("button", { name: "Show the items in Work" }).click();
  await open();
  await page.locator(".filter-trigger[data-field=folder][data-active=true]").filter({ hasText: "Work" }).waitFor();
  await click("Lock now");
  await page.getByRole("heading", { name: "Vault locked" }).waitFor();
  await unlockIfLocked();
  await rows().filter({ hasText: "GitHub" }).first().waitFor();
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator(".filter-trigger[data-active=true]").count(), 0);
});

await step("lock clears decrypted vault from the popup", async () => {
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  await page.getByRole("button", { name: "Lock now" }).click();
  await page.getByRole("heading", { name: "Vault locked" }).waitFor();
  // The DOM, not what is painted: a skipped (content-visibility) row would hide from innerText.
  assert.ok(!((await page.locator("#app").textContent()) ?? "").includes("GitHub"));
});

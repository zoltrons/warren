// e2e group "send": Send: text and file sends, edit, delete.
// Runs alone with --only send (run.ts), together with the groups it imports.
import assert from "node:assert/strict";
import { createDecipheriv, createHmac, pbkdf2Sync } from "node:crypto";
import { call } from "../../src/transport/http.ts";
import { BASE, ctx, step, sw, readClipboard, page, open, fill, expectUnlocked, ensureSignedIn } from "./harness.ts";

await ensureSignedIn();
export const openSendTab = async () => {
  await page.getByRole("navigation").getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Send", exact: true }).waitFor();
};
// A recipient opens the link. The web vault refuses plain-http servers, so this is the recipient
// flow over the API, decrypted with node:crypto (written from the spec, independent of core-wasm).
export const receive = async (link: string, password?: string) => {
  const m = /^(.+)\/#\/send\/([\w-]+)\/([\w-]+)$/.exec(link);
  assert.ok(m && m[1] === BASE, link);
  const [accessId, urlKey] = [m[2]!, m[3]!];
  const secret = Buffer.from(urlKey, "base64url");
  const prk = createHmac("sha256", "bitwarden-send").update(secret).digest();
  const t1 = createHmac("sha256", prk).update(Buffer.from("send\x01")).digest(); // HKDF-Expand, info "send"
  const t2 = createHmac("sha256", prk).update(Buffer.concat([t1, Buffer.from("send\x02")])).digest();
  const open = (iv: Buffer, mac: Buffer, ct: Buffer) => {
    assert.ok(createHmac("sha256", t2).update(Buffer.concat([iv, ct])).digest().equals(mac), "send MAC mismatch");
    const d = createDecipheriv("aes-256-cbc", t1, iv);
    return Buffer.concat([d.update(ct), d.final()]);
  };
  const str = (enc: string) => {
    const [iv, ct, mac] = enc.slice(2).split("|").map((b) => Buffer.from(b, "base64"));
    assert.equal(enc.slice(0, 2), "2.");
    return open(iv!, mac!, ct!).toString("utf8");
  };
  const form: Record<string, string> = { grant_type: "send_access", client_id: "web", send_id: accessId };
  if (password) form.password_hash_b64 = pbkdf2Sync(password, secret, 100_000, 32, "sha256").toString("base64");
  const { access_token: token } = (await call(BASE, "POST", "/identity/connect/token", { form })) as { access_token: string };
  const s = (await call(BASE, "POST", "/api/sends/access", { token })) as any;
  let file: Buffer | undefined;
  if (s.file) {
    const { url } = (await call(BASE, "POST", `/api/sends/access/file/${s.file.id}`, { token })) as { url: string };
    const b = Buffer.from(await (await fetch(url)).arrayBuffer());
    assert.equal(b[0], 2);
    file = open(b.subarray(1, 17), b.subarray(17, 49), b.subarray(49));
  }
  return { name: str(s.name), text: s.text?.text ? str(s.text.text) : undefined, fileName: s.file ? str(s.file.fileName) : undefined, file };
};

await step("Send: text send link decrypts for a recipient", async () => {
  await openSendTab();
  await page.getByRole("button", { name: "New Send" }).click();
  await fill("Name", "Wifi for guests");
  await page.getByLabel("Text", { exact: true }).fill("guest-wifi-pass-42");
  // The test server has mail disabled. A restricted Send must fail, never become a public link.
  const verify = page.getByLabel("Require email verification");
  await verify.check();
  await fill("Recipient emails", "one@example.org, two@example.org");
  assert.equal(await page.getByLabel("Password (optional)").count(), 0);
  await page.getByRole("button", { name: "Create and copy link" }).click();
  await page.getByRole("alert").filter({ hasText: /email|verification/i }).waitFor();
  await verify.uncheck();
  await page.getByRole("button", { name: "Create and copy link" }).click();
  await page.getByRole("listitem").filter({ hasText: "Wifi for guests" }).waitFor();
  const r = await receive(await readClipboard());
  assert.deepEqual([r.name, r.text], ["Wifi for guests", "guest-wifi-pass-42"]);
});

export let reportLink = "";
await step("Send: password-protected file send; server checks our password hash", async () => {
  await page.getByRole("button", { name: "New Send" }).click();
  await fill("Name", "Report");
  // Another popup created an earlier-sorting Send after this popup loaded its list.
  const parallel = await page.evaluate(() => chrome.runtime.sendMessage({
    type: "saveSend", send: { name: "A parallel Send", text: { text: "other", hidden: false }, disabled: false, deletionDate: new Date(Date.now() + 86400000).toISOString() },
  }));
  assert.ok(parallel.ok && parallel.data.createdId);
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByLabel("File", { exact: true }).setInputFiles({ name: "report.txt", mimeType: "text/plain", buffer: Buffer.from("quarterly numbers\n") });
  await fill("Password (optional)", "s3nd-pw");
  await page.getByRole("button", { name: "Create and copy link" }).click();
  await page.getByRole("listitem").filter({ hasText: "Report" }).waitFor();
  const link = (reportLink = await readClipboard());
  await assert.rejects(receive(link, "wrong-pw"));
  const r = await receive(link, "s3nd-pw");
  assert.deepEqual([r.name, r.fileName, r.file?.toString("utf8")], ["Report", "report.txt", "quarterly numbers\n"]);
});

await step("Send: edit renames, keeps link and password; removing it opens the link; disabling stops access", async () => {
  // The row itself opens the Send for editing (there is no separate Edit button).
  await page.getByRole("listitem").filter({ hasText: "Report" }).locator(".row-main").click();
  await page.getByRole("heading", { name: "Edit Send" }).waitFor();
  await fill("Name", "Report Q3");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("listitem").filter({ hasText: "Report Q3" }).waitFor();
  assert.equal((await receive(reportLink, "s3nd-pw")).name, "Report Q3");
  // Remove password, saved with an edit: one PUT on a server that applies authType, the old route after it otherwise.
  await page.getByRole("listitem").filter({ hasText: "Report Q3" }).locator(".row-main").click();
  await fill("Name", "Report Q4");
  await page.getByLabel("Remove password").check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("listitem").filter({ hasText: "Report Q4" }).waitFor();
  assert.equal((await receive(reportLink)).name, "Report Q4");
  await page.getByRole("listitem").filter({ hasText: "Report Q4" }).locator(".row-main").click();
  await page.getByLabel("Disable this Send").check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("listitem").filter({ hasText: "Disabled" }).waitFor();
  await assert.rejects(receive(reportLink));
});

await step("Send: email recipients round-trip and a concurrent change stops the edit (mock mail server)", async () => {
  const path = BASE + "/api/sends";
  const id = crypto.randomUUID();
  let stored: Record<string, unknown> = {};
  let writes = 0;
  const endpoints = [path, path + "/" + id];
  for (const url of endpoints) await ctx.route(url, async (route) => {
    if (route.request().method() !== "GET") {
      stored = { ...route.request().postDataJSON(), id, accessId: "mock", accessCount: 0, password: null };
      writes++;
    }
    await route.fulfill({ json: stored });
  });
  // A push for an earlier change can sync at any moment: without the mocked Send in the answer, Warren rightly drops it.
  const syncs = (url: URL) => url.href.startsWith(BASE + "/api/sync");
  await ctx.route(syncs, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: stored.id ? { ...json, sends: [...json.sends, stored] } : json });
  });
  try {
    await page.getByRole("button", { name: "New Send" }).click();
    await fill("Name", "Email codes");
    await page.getByLabel("Text", { exact: true }).fill("restricted note");
    await page.getByLabel("Require email verification").check();
    await fill("Recipient emails", "One@example.org, two@example.org");
    await page.getByRole("button", { name: "Create and copy link" }).click();
    const row = page.getByRole("listitem").filter({ hasText: "Email codes" }).locator(".row-main");
    await row.click();
    assert.equal(stored.authType, 0);
    assert.equal(stored.emails, "one@example.org,two@example.org");
    assert.equal(await page.getByLabel("Recipient emails").inputValue(), stored.emails);
    const verify = page.getByLabel("Require email verification");
    await verify.uncheck();
    assert.equal(await page.getByLabel("Password", { exact: true }).getAttribute("required") !== null, true);
    await verify.check();
    await page.getByLabel("Hide my email address from recipients").check();
    await fill("Recipient emails", "three@example.org");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await row.click();
    assert.equal(stored.emails, "three@example.org");
    assert.equal(stored.hideEmail, true);
    assert.ok(await page.getByLabel("Hide my email address from recipients").isChecked());
    assert.equal(stored.authType, 0);
    await page.getByLabel("Text", { exact: true }).fill("Only for three");
    stored.emails = "other@example.org";
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "access changed" }).waitFor();
    assert.equal(writes, 2);
    const latest = await page.evaluate((id) => chrome.runtime.sendMessage({ type: "getSend", id }), id);
    assert.equal(latest.data.emails, "other@example.org");
    await fill("Recipient emails", "four@example.org");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "access changed" }).waitFor();
    assert.equal(writes, 2);
  } finally {
    for (const url of endpoints) await ctx.unroute(url);
    await ctx.unroute(syncs);
    await open();
    await expectUnlocked();
    await openSendTab();
  }
});

await step("Send: delete removes it on the server", async () => {
  await page.getByRole("button", { name: "Delete Wifi for guests" }).click();
  await page.getByRole("button", { name: "Click again to delete" }).click();
  await page.getByRole("status").filter({ hasText: "Send deleted" }).waitFor();
  // Full sync from the server, then a fresh popup that reads the list from the worker again.
  await sw.evaluate(() => chrome.storage.local.remove("vault"));
  await open();
  await expectUnlocked();
  await openSendTab();
  await page.getByRole("listitem").filter({ hasText: "Report" }).waitFor();
  assert.equal(await page.getByRole("listitem").filter({ hasText: "Wifi for guests" }).count(), 0);
  assert.equal(await page.getByRole("listitem").filter({ hasText: "Report" }).count(), 1);
});

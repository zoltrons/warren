// e2e group "vault-collab": organizations, hide passwords, import/export, emergency access.
// Runs independently from vault.ts via vault-fixture.ts so CI can shard them in parallel.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { call } from "../../src/transport/http.ts";
import { BASE, wasm, step, register, poll, apiSession, createOrgNote, createOrg, addOrgMember, page, openSettings, fill, click, rows, back, unlockIfLocked, open, expectUnlocked } from "./harness.ts";
import { vaultUser } from "./vault-fixture.ts";

await step("organization item shows its organization and collection names", async () => {
  // In a combined run the fixture is shared and vault.ts ends with a lock.
  await unlockIfLocked();
  await createOrgNote(vaultUser, "Team Alpha", "Engineering", "Team wiki");
  await page.getByRole("button", { name: "Sync now" }).click();
  const org = page.getByRole("button", { name: "Vaults", exact: true });
  await org.click();
  await page.getByRole("button", { name: "Me (personal vault)" }).click();
  assert.equal(await rows().filter({ hasText: "Team wiki" }).count(), 0);
  await rows().filter({ hasText: "GitHub" }).first().click();
  await page.getByRole("button", { name: "Show the items in Work" }).click();
  await page.getByRole("button", { name: "Me (personal vault)" }).waitFor();
  await page.getByRole("button", { name: "Work", exact: true }).click();
  await page.locator(".filter-panel").getByRole("button", { name: "Work", exact: true }).click();
  await page.getByRole("button", { name: "Me (personal vault)" }).click();
  const search = page.getByRole("searchbox", { name: "Search organizations" });
  await search.fill("alpha");
  await search.press("Enter");
  await rows().filter({ hasText: "Team wiki" }).waitFor();
  assert.equal(await rows().filter({ hasText: "GitHub" }).count(), 0);
  const vaultQuery = page.getByRole("searchbox", { name: "Search vault" });
  await vaultQuery.fill("wiki");
  await page.getByRole("button", { name: "Team Alpha", exact: true }).click();
  await page.getByRole("button", { name: "Engineering", exact: true }).click();
  await rows().filter({ hasText: "Team wiki" }).waitFor();
  await page.getByRole("button", { name: "Engineering", exact: true }).click();
  await page.getByRole("button", { name: "Me (personal vault)" }).click();
  assert.equal(await vaultQuery.inputValue(), "");
  await page.getByRole("button", { name: "Me (personal vault)" }).click();
  await page.getByRole("button", { name: "Team Alpha", exact: true }).click();
  assert.equal(await vaultQuery.inputValue(), "wiki");
  await page.getByRole("button", { name: "Engineering", exact: true }).waitFor();
  await vaultQuery.fill("");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("button", { name: "Login", exact: true }).click();
  assert.equal(await rows().count(), 0);
  await page.getByRole("button", { name: "Clear filters" }).first().click(); // in the bar, and under "Nothing fits these filters"
  await rows().filter({ hasText: "Team wiki" }).click();
  await page.getByRole("heading", { name: "Team wiki" }).waitFor();
  await page.getByText("Team Alpha", { exact: true }).waitFor();
  await page.getByText("Engineering", { exact: true }).waitFor();
});

await step("organization item can be edited by its owner", async () => {
  await page.getByRole("button", { name: "Edit" }).click();
  await fill("Name", "Team wiki v2");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("heading", { name: "Team wiki v2" }).waitFor();
  await page.getByText("Engineering", { exact: true }).waitFor();
  // An editable organization item takes attachments too, and the item view shows it right after.
  await page.getByLabel("Add attachment").setInputFiles({ name: "org.txt", mimeType: "text/plain", buffer: Buffer.from("shared\n") });
  await page.getByRole("button", { name: "Download org.txt" }).waitFor();
  await back();
});

await step("attachments: deleted after a second tap", async () => {
  await rows().filter({ hasText: "Team wiki v2" }).first().click(); // also under "Recently opened"
  await page.getByRole("button", { name: "Delete org.txt" }).click();
  await page.getByRole("button", { name: "Click again to delete" }).click();
  await page.getByRole("status").filter({ hasText: "Deleted" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Download org.txt" }).count(), 0);
  const s = await apiSession(vaultUser);
  const c = (await s.orgCiphers()).find((x) => x.name === "Team wiki v2");
  s.done();
  assert.equal(c?.attachments?.length ?? 0, 0);
  await back();
});

await step("export: master password re-checked, personal items as Bitwarden JSON", async () => {
  await openSettings("Vault");
  await page.getByRole("button", { name: /^Export vault/ }).click();
  await page.getByLabel("Master password").fill("wrong-password");
  await click("Export");
  await page.getByRole("alert").filter({ hasText: "Wrong master password" }).waitFor();
  await page.getByLabel("Master password").fill(vaultUser.password);
  const [dl] = await Promise.all([page.waitForEvent("download"), click("Export")]);
  assert.match(dl.suggestedFilename(), /^warren_export_\d{14}\.json$/);
  const data = JSON.parse(readFileSync(await dl.path(), "utf8"));
  assert.equal(data.encrypted, false);
  const github = data.items.find((i: any) => i.name === "GitHub");
  assert.equal(github?.login?.username, "octo");
  assert.equal(data.folders.find((f: any) => f.id === github.folderId)?.name, "Work");
  assert.ok(!data.items.some((i: any) => i.name === "Team wiki v2"), "organization item exported");
});

await step("import: Bitwarden JSON creates items and folders on the server", async () => {
  const file = {
    encrypted: false,
    folders: [{ id: "f-1", name: "Imported folder" }],
    items: [
      { id: "i-1", folderId: "f-1", type: 1, name: "Imported login", favorite: true, login: { username: "imp", password: "imp-pw", uris: [{ uri: "https://imp.example", match: null }] } },
      { id: "i-2", type: 99, name: "Unknown type" },
    ],
  };
  await page.getByLabel("Import items").setInputFiles({ name: "export.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
  await page.getByRole("status").filter({ hasText: "Imported 1 item(s). Skipped 1 unsupported item(s)." }).waitFor();
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Imported login");
  const folders = await s.folders();
  s.done();
  assert.deepEqual([c?.login.username, c?.login.password, c?.favorite], ["imp", "imp-pw", true]);
  // Imported with a key of its own, and its website survives the checksum check that key turns on.
  assert.ok(c?.key, "imported item carries its own key");
  assert.equal(c?.login.uris?.[0]?.uri, "https://imp.example");
  assert.ok(folders.includes("Imported folder"));
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  await rows().filter({ hasText: "Imported login" }).waitFor();
});

await step("import: a KeePass XML export, converted in the popup", async () => {
  await openSettings("Vault");
  const xml = `<?xml version="1.0" encoding="utf-8"?><KeePassFile><Root><Group><Name>DB</Name><Group><Name>Keep group</Name><Entry>
    <String><Key>Title</Key><Value>Keep login</Value></String><String><Key>UserName</Key><Value>kp</Value></String>
    <String><Key>Password</Key><Value ProtectInMemory="True">kp-pw</Value></String><String><Key>URL</Key><Value>https://kp.example</Value></String>
    <String><Key>Secret answer</Key><Value ProtectInMemory="True">blue</Value></String></Entry></Group></Group></Root></KeePassFile>`;
  await page.getByLabel("Import items").setInputFiles({ name: "db.xml", mimeType: "text/xml", buffer: Buffer.from(xml) });
  await page.getByRole("status").filter({ hasText: "Imported 1 item(s)." }).waitFor();
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Keep login");
  const folders = await s.folders();
  s.done();
  assert.deepEqual([c?.login.username, c?.login.password, c?.login.uris?.[0]?.uri], ["kp", "kp-pw", "https://kp.example"]);
  assert.deepEqual(c?.fields?.map((f: { name: string; type: number }) => [f.name, f.type]), [["Secret answer", 1]]);
  assert.ok(folders.includes("Keep group"));
  await page.getByRole("button", { name: "Vault", exact: true }).click();
});

await step("import: an archived item stays archived; a note the server refuses is named and nothing lands", async () => {
  await openSettings("Vault");
  const importJson = (items: unknown[]) => page.getByLabel("Import items").setInputFiles({ name: "x.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ encrypted: false, folders: [], items })) });
  await importJson([{ type: 2, name: "Archived import", secureNote: { type: 0 }, archivedDate: "2026-01-02T03:04:05.000Z" }]);
  await page.getByRole("status").filter({ hasText: "Imported 1 item(s)." }).waitFor();
  // Vaultwarden's default limit is 10 000 encrypted characters: this note is well over it.
  await importJson([
    { type: 2, name: "Short one", secureNote: { type: 0 }, notes: "ok" },
    { type: 2, name: "Big note", secureNote: { type: 0 }, notes: "x".repeat(12_000) },
  ]);
  await page.getByRole("alert").filter({ hasText: "Big note" }).waitFor();
  assert.ok(!(await page.getByRole("alert").textContent())?.includes("Short one"), "the item within the limit is named too");
  const s = await apiSession(vaultUser);
  const all = await s.ciphers();
  s.done();
  assert.ok(all.find((x) => x.name === "Archived import")?.archivedDate, "the imported item lost its archive date");
  assert.ok(!all.some((x) => x.name === "Short one" || x.name === "Big note"), "a refused import landed in part");
  await page.getByRole("button", { name: "Vault", exact: true }).click();
});

await step("export and import: CSV, and JSON protected by a file password", async () => {
  await openSettings("Vault");
  const exportAs = async (format: string, filePassword?: string) => {
    await page.getByRole("button", { name: /^Export vault/ }).click();
    await page.getByLabel("File format").selectOption(format);
    if (filePassword) await page.getByLabel("File password").fill(filePassword);
    await page.getByLabel("Master password").fill(vaultUser.password);
    const [dl] = await Promise.all([page.waitForEvent("download"), click("Export")]);
    return { name: dl.suggestedFilename(), text: readFileSync(await dl.path(), "utf8") };
  };
  const csv = await exportAs("csv");
  assert.match(csv.name, /^warren_export_\d{14}\.csv$/);
  assert.match(csv.text.split("\n")[0]!, /^folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp$/);
  assert.ok(csv.text.includes("GitHub") && csv.text.includes("octo"));
  const prot = await exportAs("encrypted", "file-pass-123");
  assert.match(prot.name, /_encrypted\.json$/);
  const p = JSON.parse(prot.text);
  assert.deepEqual([p.encrypted, p.passwordProtected], [true, true]);
  assert.ok(!prot.text.includes("octo"), "clear text in a protected export");
  // Imports: a CSV, then the protected file (asks for its password, refuses a wrong one).
  await page.getByLabel("Import items").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n,,login,CSV login,,,0,https://csv.example,csv-user,csv-pw,\n") });
  await page.getByRole("status").filter({ hasText: "Imported 1 item(s)." }).waitFor();
  // The file opens with its password outside Warren too (same format as the official clients).
  const opened = JSON.parse(wasm.passwordOpenExport(prot.text, "file-pass-123"));
  assert.ok(opened.items.some((i: any) => i.name === "GitHub" && i.login?.username === "octo"));
  // A small protected file (5k iterations keeps the wrong+right password round trip fast).
  const small = wasm.passwordProtectExport(JSON.stringify({ encrypted: false, folders: [], items: [{ type: 2, name: "Protected note", secureNote: { type: 0 } }] }), "file-pass-123", 0, 5_000, 0, 0);
  await page.getByLabel("Import items").setInputFiles({ name: "p.json", mimeType: "application/json", buffer: Buffer.from(small) });
  await page.getByLabel("File password").fill("nope");
  await click("Import");
  await page.getByRole("alert").filter({ hasText: "Wrong file password" }).waitFor();
  await page.getByLabel("File password").fill("file-pass-123");
  await click("Import");
  await page.getByRole("status").filter({ hasText: "Imported 1 item(s)." }).waitFor();
  const s = await apiSession(vaultUser);
  const all = await s.ciphers();
  s.done();
  assert.equal(all.find((x) => x.name === "CSV login")?.login.password, "csv-pw");
  assert.ok(all.some((x) => x.name === "Protected note"), "protected export not imported");
  await page.getByRole("button", { name: "Vault", exact: true }).click();
});

await step("organizations: create in a collection, move a personal item in, change its collections", async () => {
  await page.getByRole("button", { name: "New item" }).click();
  await page.getByLabel("Item type").selectOption({ label: "Note" });
  await fill("Name", "Org created");
  await page.getByLabel("Owner").selectOption({ label: "Team Alpha" });
  await page.getByRole("group", { name: "Collections" }).getByText("Engineering").click();
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "Org created" }).waitFor();
  await page.getByRole("button", { name: "New item" }).click();
  await page.getByLabel("Item type").selectOption({ label: "Note" });
  await fill("Name", "Moved note");
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "Moved note" }).click();
  await page.getByRole("button", { name: "Move to organization" }).click();
  await page.getByRole("group", { name: "Collections" }).getByText("Engineering").click();
  await page.getByRole("button", { name: "Move to organization" }).click();
  await page.getByRole("heading", { name: "Moved note" }).waitFor();
  await page.getByText("Team Alpha", { exact: true }).waitFor();
  const s = await apiSession(vaultUser);
  const org = await s.orgCiphers();
  const personal = await s.ciphers();
  s.done();
  const created = org.find((c) => c.name === "Org created");
  const moved = org.find((c) => c.name === "Moved note");
  assert.ok(created?.collectionIds?.length === 1, "created item has no collection");
  assert.ok(moved?.key && moved.collectionIds?.length === 1, "moved item not in the collection");
  assert.ok(!personal.some((c) => c.name === "Moved note"), "moved item still personal");
  // Out of every collection is refused; the item keeps the one it has.
  await page.getByRole("button", { name: "Collections", exact: true }).click();
  await page.getByRole("heading", { name: "Collections" }).waitFor();
  const eng = page.getByRole("group", { name: "Collections" }).getByRole("switch");
  assert.equal(await eng.isChecked(), true, "current collection not shown as chosen");
  await page.getByRole("group", { name: "Collections" }).getByText("Engineering").click();
  assert.equal(await eng.isChecked(), false);
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("alert").filter({ hasText: "Pick at least one collection" }).waitFor();
  await back();
  await back();
});

async function readOnlyNote(name: string, manage: boolean) {
  const owner = await register(manage ? "manageowner" : "readonlyowner", [0, 600000, 0, 0]);
  const o = await createOrg(owner, name, "Reference");
  await addOrgMember(o, vaultUser, { readOnly: true, hidePasswords: false, manage });
  const { id } = (await call(BASE, "POST", "/api/ciphers/create", {
    token: o.token,
    json: { cipher: { type: 2, name: o.enc(name), notes: null, secureNote: { type: 0 }, organizationId: o.orgId, encryptedFor: o.userId }, collectionIds: [o.collId] },
  })) as { id: string };
  await page.getByRole("button", { name: "Sync now" }).click();
  await rows().filter({ hasText: name }).click();
  await page.getByRole("heading", { name, exact: true }).waitFor();
  return id;
}

await step("a read-only collection member cannot trash the organization's note", async () => {
  const id = await readOnlyNote("Reference note", false);
  await page.getByText("You only have view access to this item.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Move to trash" }).count(), 0);
  const denied = await page.evaluate((id) => chrome.runtime.sendMessage({ type: "deleteItem", id }), id);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "invalid");
  await back();
  // A read-only membership belongs in the filter, even when it cannot accept new items.
  await page.getByRole("button", { name: "Vaults", exact: true }).click();
  await page.locator(".filter-panel").getByRole("button", { name: "Reference note", exact: true }).click();
  await rows().filter({ hasText: "Reference note" }).waitFor();
  assert.equal(await rows().filter({ hasText: "Team wiki v2" }).count(), 0);
  await page.locator(".filter-trigger[data-field=owner]").click();
  const picker = page.locator(".filter-panel:popover-open");
  await picker.getByRole("checkbox", { name: "Engineering", exact: true }).click();
  await picker.getByRole("checkbox", { name: "Reference", exact: true }).click();
  await picker.getByRole("button", { name: "Apply" }).click();
  await rows().filter({ hasText: "Team wiki v2" }).first().waitFor();
  await rows().filter({ hasText: "Reference note" }).first().waitFor();
  assert.equal(await rows().filter({ hasText: "GitHub" }).count(), 0);
  await page.locator(".filter-bar").getByRole("button", { name: "Clear filters" }).click();
});

await step("a collection manager can trash and restore a read-only note when the server grants it", async () => {
  const id = await readOnlyNote("Managed note", true);
  const got = await page.evaluate((id) => chrome.runtime.sendMessage({ type: "getItem", id }), id);
  assert.ok(got.ok);
  const trash = page.getByRole("button", { name: "Move to trash" });
  if (!got.data.permissions?.delete) {
    // Before #8075 a read-only manager cannot delete either.
    assert.equal(await trash.count(), 0);
    return back();
  }
  assert.equal(got.data.edit, false);
  assert.equal(await page.getByRole("button", { name: "Edit", exact: true }).count(), 0);
  await trash.click();
  await page.getByRole("status").filter({ hasText: "Moved to trash" }).waitFor();
  assert.equal(await rows().filter({ hasText: "Managed note" }).count(), 0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Restored" }).waitFor();
  const session = await apiSession(vaultUser);
  const restored = (await session.orgCiphers()).find((c) => c.id === id);
  session.done();
  assert.ok(restored && !restored.deletedDate);
});

await step("hide passwords: a member fills but never sees or changes a hidden password", async () => {
  const owner = await register("orgowner", [0, 600000, 0, 0]);
  const o = await createOrg(owner, "Team Beta", "Ops");
  await addOrgMember(o, vaultUser, { readOnly: false, hidePasswords: true });
  const { id } = (await call(BASE, "POST", "/api/ciphers/create", {
    token: o.token,
    json: {
      cipher: { type: 1, name: o.enc("Ops router"), notes: null, login: { username: o.enc("ops"), password: o.enc("HIDDEN-pw-1"), uris: null, totp: null }, fields: [{ type: 1, name: o.enc("pin"), value: o.enc("HIDDEN-pin"), linkedId: null }], organizationId: o.orgId, encryptedFor: o.userId },
      collectionIds: [o.collId],
    },
  })) as { id: string };
  await page.getByRole("button", { name: "Sync now" }).click();
  await rows().filter({ hasText: "Ops router" }).click();
  await page.getByText("Your organization hides this item's password").waitFor();
  assert.equal(await page.getByRole("button", { name: "Show password" }).count(), 0, "a hidden password can be revealed");
  // Not on screen, and not in what the worker hands the popup.
  assert.ok(!(await page.content()).includes("HIDDEN"), "a hidden value is in the page");
  const got = await page.evaluate((id) => chrome.runtime.sendMessage({ type: "getItem", id }), id);
  assert.ok(got.ok && !JSON.stringify(got.data).includes("HIDDEN"), "the worker handed out a hidden value");
  await page.getByRole("button", { name: "Edit" }).click();
  assert.equal(await page.getByLabel("Password", { exact: true }).count(), 0, "the editor offers the hidden password");
  await fill("Name", "Ops router 2");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("heading", { name: "Ops router 2" }).waitFor();
  const s = await apiSession(owner);
  const c = (await s.orgCiphers()).find((x) => x.id === id);
  s.done();
  assert.equal(c?.name, "Ops router 2");
  assert.equal(c?.login?.password, "HIDDEN-pw-1", "the edit lost the hidden password");
  assert.deepEqual(c?.fields?.map((f: { value: string }) => f.value), ["HIDDEN-pin"], "the edit lost the hidden field");
  await back();
});

await step("Send policies: an organization's rules reach the Send screen through sync", async () => {
  const owner = await register("sendpolicyowner", [0, 600000, 0, 0]);
  const o = await createOrg(owner, "Team Send", "Shared");
  await addOrgMember(o, vaultUser, { readOnly: false, hidePasswords: false });
  const put = (type: number, enabled: boolean, data: object) =>
    call(BASE, "PUT", `/api/organizations/${o.orgId}/policies/${type}`, { token: o.token, json: { policy: { enabled, data } } });
  // Vaultwarden main has Send controls (21), mirrored into types 6 and 7; the latest release has Send Options (7)
  // only. Mail is off here, so 21 cannot require recipients or domains.
  const type = await put(21, true, { whoCanAccess: 1, disableHideEmail: true }).then(() => 21, () => 7);
  if (type === 7) await put(7, true, { disableHideEmail: true });
  const sync = () => page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  try {
    await sync();
    const list = await page.evaluate(() => chrome.runtime.sendMessage({ type: "sendList" }));
    assert.ok(list.ok, list.error);
    assert.deepEqual(list.data.controls, { access: type === 21 ? 1 : 0, domains: [], disabled: false, noHide: true });
    await open();
    await expectUnlocked();
    await page.getByRole("navigation").getByRole("button", { name: "Send" }).click();
    await page.getByRole("button", { name: "New Send" }).first().click();
    await fill("Name", "Policy check");
    await page.getByLabel("Text", { exact: true }).fill("policy note");
    const hide = page.getByLabel("Hide my email address from recipients");
    await hide.check();
    if (type === 21) {
      assert.notEqual(await page.getByLabel("Password", { exact: true }).getAttribute("required"), null, "the password rule was not applied");
      await fill("Password", "policy-pass-1");
    }
    const create = page.getByRole("button", { name: "Create and copy link" });
    await create.click();
    await page.getByRole("alert").filter({ hasText: "show your email address" }).waitFor();
    if (type === 21) {
      await hide.uncheck();
      await page.getByLabel("Require email verification").check();
      await fill("Recipient emails", "someone@example.org");
      await create.click();
      await page.getByRole("alert").filter({ hasText: "requires a Send password" }).waitFor();
    }
  } finally {
    await put(type, false, {});
    await sync();
    await open();
    await expectUnlocked();
  }
});

await step("emergency access: as grantor, a contact is invited, confirmed by phrase, approved, and reads the vault", async () => {
  const grantee = await register("grantee", [0, 600000, 0, 0]);
  await openSettings("Account");
  await page.getByRole("button", { name: /^Emergency access/ }).click();
  await page.getByRole("button", { name: "Add an emergency contact" }).click();
  await page.getByLabel("Email", { exact: true }).fill(grantee.email);
  await page.getByLabel("Waiting time").selectOption({ label: "1 day" });
  await page.getByRole("button", { name: "Invite" }).click();
  // Without mail the server accepts for an existing account at once.
  await page.getByText("Accepted, needs your confirmation").waitFor();
  await page.getByRole("button", { name: "Confirm" }).click();
  const me = await apiSession(vaultUser);
  const trusted = ((await call(BASE, "GET", "/api/emergency-access/trusted", { token: me.token })) as { data: { granteeId: string }[] }).data[0]!;
  const { publicKey } = (await call(BASE, "GET", `/api/users/${trusted.granteeId}/public-key`, { token: me.token })) as { publicKey: string };
  me.done();
  const gs = await apiSession(grantee);
  const grant = ((await call(BASE, "GET", "/api/emergency-access/granted", { token: gs.token })) as { data: { id: string }[] }).data[0]!;
  await page.locator("output.phrase").filter({ hasText: wasm.authRequestFingerprint(trusted.granteeId, publicKey) }).waitFor();
  await page.getByRole("button", { name: "Confirm" }).last().click();
  await page.getByText("Confirmed", { exact: false }).first().waitFor();
  await call(BASE, "POST", `/api/emergency-access/${grant.id}/initiate`, { token: gs.token });
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: /^Emergency access/ }).click();
  await page.getByText("Access requested").waitFor();
  await page.getByRole("button", { name: "Approve" }).click();
  await page.getByText("Tap again to confirm").waitFor();
  await page.getByRole("button", { name: "Approve" }).click();
  await page.getByText("Access granted").waitFor();
  // The grantee opens the vault with the key Warren wrapped for it.
  const v = (await call(BASE, "POST", `/api/emergency-access/${grant.id}/view`, { token: gs.token })) as { keyEncrypted: string; ciphers: unknown[] };
  const names = (JSON.parse(wasm.emergencyView(v.keyEncrypted, JSON.stringify(v.ciphers))).ciphers as { name: string }[]).map((c) => c.name);
  gs.done();
  assert.ok(names.includes("Keep login"), `the grantee cannot read the vault: ${names.join(", ")}`);
  await page.getByRole("button", { name: "Back" }).click();
});

await step("emergency access: as grantee, Warren views a grantor's vault and takes another account over", async () => {
  // Two grantors: one trusts Warren's account to view, one to take over; each confirms with its key wrapped for it.
  const grantFrom = async (label: string, type: 0 | 1, item: string) => {
    const g = await register(label, [0, 600000, 0, 0]);
    const s = await apiSession(g);
    await s.create({ type: 2, name: item, notes: `${label} notes`, secureNote: { type: 0 } });
    await call(BASE, "POST", "/api/emergency-access/invite", { token: s.token, json: { email: vaultUser.email, type, waitTimeDays: 1 } });
    const e = ((await call(BASE, "GET", "/api/emergency-access/trusted", { token: s.token })) as { data: { id: string; granteeId: string }[] }).data[0]!;
    const { publicKey } = (await call(BASE, "GET", `/api/users/${e.granteeId}/public-key`, { token: s.token })) as { publicKey: string };
    await call(BASE, "POST", `/api/emergency-access/${e.id}/confirm`, { token: s.token, json: { key: wasm.authRequestApprove(publicKey) } });
    s.done();
    return { g, id: e.id };
  };
  const viewer = await grantFrom("grantor-view", 0, "Will and testament");
  const owner = await grantFrom("grantor-take", 1, "Takeover note");
  await page.getByRole("button", { name: /^Emergency access/ }).click();
  const requests = page.getByRole("button", { name: "Request access" });
  await requests.first().click();
  await poll("the first request", async () => (await requests.count()) === 1);
  await requests.first().click();
  await poll("the second request", async () => (await requests.count()) === 0);
  for (const x of [viewer, owner]) {
    const s = await apiSession(x.g);
    await call(BASE, "POST", `/api/emergency-access/${x.id}/approve`, { token: s.token });
    s.done();
  }
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: /^Emergency access/ }).click();
  await page.getByRole("button", { name: "View vault" }).click();
  await page.getByRole("button", { name: /Will and testament/ }).click();
  await page.getByText("grantor-view notes").waitFor();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Take over" }).click();
  await page.getByLabel("New master password").fill("a brand new master password");
  await page.getByLabel("Repeat the new password").fill("a brand new master passwort"); // a typo does not go through
  await page.getByRole("button", { name: "Take over" }).click();
  assert.equal(await page.getByText("Log in as").count(), 0);
  await page.getByLabel("Repeat the new password").fill("a brand new master password");
  await page.getByRole("button", { name: "Take over" }).click();
  await page.getByText("Log in as").waitFor();
  // The grantor's account now opens with the new password, and its item with it.
  const moved = { ...owner.g, password: "a brand new master password" };
  const s = await apiSession(moved);
  assert.ok((await s.ciphers()).some((c) => c.name === "Takeover note"), "the new master password does not open the vault");
  s.done();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Vault", exact: true }).click();
});

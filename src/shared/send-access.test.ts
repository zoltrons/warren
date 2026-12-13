import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRequest } from "./messages.ts";
import { allowedRecipients, recipients, sendAccessChanged, sendControls, validRecipients } from "./send-access.ts";
import { MAX_UPLOAD_BYTES } from "./constants.ts";

test("a text-only edit must not go to a different audience", () => {
  const opened = { previousEmails: "a@example.org", hadPassword: false };
  assert.equal(sendAccessChanged({ AuthType: 0, Emails: opened.previousEmails }, opened), false);
  assert.ok(sendAccessChanged({ authType: 0, emails: "other@example.org" }, opened));
  assert.ok(sendAccessChanged({ authType: 2 }, opened));
  assert.ok(sendAccessChanged({ authType: 2 }, { hadPassword: true }));
  assert.ok(sendAccessChanged({ authType: 1, password: "hash" }, { hadPassword: false }));
});

test("Send and attachment uploads count decoded bytes at the shared limit", () => {
  const prefix = "A".repeat(4 * Math.floor(MAX_UPLOAD_BYTES / 3));
  for (const request of [{ type: "saveSend", send: { name: "file" } }, { type: "addAttachment", cipherId: "c" }]) {
    const upload = (data: string) => parseRequest({ ...request, file: { name: "test", data } });
    upload(prefix);
    upload(prefix + "AA==");
    assert.throws(() => upload(prefix + "AAA="), /too large/);
  }
});

test("email codes require a bounded list and cannot be combined with password changes", () => {
  const emails = recipients(" One@Example.org , two@example.org,one@example.org ");
  assert.equal(emails, "one@example.org,two@example.org");
  const send = { name: "note", emails };
  const prefix = "a@b.org,".repeat(1023);
  assert.equal(validRecipients(prefix + "a@b.org"), true);
  assert.equal(validRecipients(prefix + "ab@b.org"), true);
  assert.equal(validRecipients(prefix + "abc@b.org"), false);
  parseRequest({ type: "saveSend", send });
  assert.throws(() => parseRequest({ type: "saveSend", send, removePassword: true }), /conflicting/);
  assert.throws(() => parseRequest({ type: "saveSend", send: { ...send, password: "p" } }), /conflicting/);
  for (const bad of ["", "a@b.test,", "a@b", "a@@b.test", "a@b.test/other", "a@b.test, bad", "a".repeat(8192) + "@b.test"]) {
    assert.equal(validRecipients(bad), false);
    assert.throws(() => parseRequest({ type: "saveSend", send: { ...send, emails: bad } }), /emails/);
  }
});

test("Send controls exempt owners and admins and apply every domain list to every recipient", () => {
  const policy = (organizationId: string, data: object) => ({ organizationId, type: 21, enabled: true, data });
  const controls = sendControls([
    policy("owner", { disableSend: true }), policy("admin", { disableSend: true }),
    policy("a", { whoCanAccess: 1 }), policy("b", { whoCanAccess: 2, allowedDomains: "example.org, other.org" }),
    policy("c", { WhoCanAccess: 2, AllowedDomains: "TEAM.example.org." }),
    { enabled: false, type: 6 }, { enabled: true, type: 7, data: { disableHideEmail: true } },
  ], [{ id: "owner", type: 0 }, { id: "admin", type: 1 }, { id: "a", type: 2 }]);
  assert.equal(controls.disabled, false);
  assert.equal(controls.noHide, true);
  assert.equal(controls.access, 2);
  assert.ok(allowedRecipients("a@team.example.org,b@sub.team.example.org", controls.domains));
  for (const bad of ["a@other.org", "a@evilteam.example.org", "a@team.example.org,b@example.org"]) {
    assert.equal(allowedRecipients(bad, controls.domains), false);
  }
  const blank = sendControls([policy("a", { whoCanAccess: 2, allowedDomains: " , " })], []);
  assert.deepEqual(blank.domains, []);
  assert.ok(allowedRecipients("a@anywhere.example", blank.domains));
  const malformed = sendControls([policy("a", { whoCanAccess: 2, allowedDomains: "bad/host" })], []);
  assert.equal(allowedRecipients("a@anywhere.example", malformed.domains), false);
});

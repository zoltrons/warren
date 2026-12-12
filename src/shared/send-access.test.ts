import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRequest } from "./messages.ts";
import { allowedRecipients, recipients, sendControls, validRecipients } from "./send-access.ts";

test("email codes require a bounded list and cannot be combined with password changes", () => {
  const emails = recipients(" One@Example.org , two@example.org,one@example.org ");
  assert.equal(emails, "one@example.org,two@example.org");
  const send = { name: "note", emails };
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
});

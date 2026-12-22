import assert from "node:assert/strict";
import { test } from "node:test";
import { afterConflict } from "./edit-conflict.ts";

const cred = (credentialId: string) => ({ credentialId, rpId: "site.test" });
const item = (revisionDate: string, ...ids: string[]) => ({ id: "1", revisionDate, login: { password: "p", fido2Credentials: ids.length ? ids.map(cred) : null } });
const idsOf = (x: Record<string, unknown>) => ((x.login as { fido2Credentials: { credentialId: string }[] | null }).fido2Credentials ?? []).map((c) => c.credentialId);

test("saving over a newer copy keeps a passkey added since the editor opened, and the user's own changes", () => {
  const opened = item("r1");
  const draft = { ...opened, login: { ...opened.login, password: "edited" } };
  const next = afterConflict(draft, opened, item("r2", "new"));
  assert.equal(next.revisionDate, "r2");
  assert.deepEqual(next.login, { password: "edited", fido2Credentials: [cred("new")] });
});

test("a passkey the user removed in the editor stays removed, one added meanwhile joins the rest", () => {
  const next = afterConflict(item("r1", "kept"), item("r1", "kept", "removed"), item("r2", "kept", "removed", "new"));
  assert.deepEqual(idsOf(next), ["kept", "new"]);
  assert.deepEqual(idsOf(afterConflict(next, item("r1", "kept", "removed"), item("r3", "kept", "new"))), ["kept", "new"], "a second conflict adds nothing twice");
});

test("without a new passkey only the revision moves, also for an item that is no login", () => {
  assert.deepEqual(afterConflict({ id: "1", type: 2 }, { id: "1", type: 2 }, { id: "1", type: 2, revisionDate: "r2" }), { id: "1", type: 2, revisionDate: "r2" });
});

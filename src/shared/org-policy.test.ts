import assert from "node:assert/strict";
import { test } from "node:test";
import { enforceGeneratorPolicy, extractOrgPolicy } from "./org-policy.ts";

test("extractOrgPolicy merges strictest generator and timeout rules (including 0 = immediate) while exempting owners/admins", () => {
  const policies = [
    { organizationId: "ownerOrg", type: 9, enabled: true, data: { minutes: 1, action: "logOut" } },
    { organizationId: "a", type: 2, enabled: true, data: { minLength: 16, useSpecial: true, minNumbers: 2 } },
    { organizationId: "b", type: 2, enabled: true, data: { minLength: 20, useUpper: true, minNumberWords: 5, capitalize: true } },
    { organizationId: "a", type: 9, enabled: true, data: { minutes: 30, action: "lock" } },
    { organizationId: "b", type: 9, enabled: true, data: { minutes: 0, action: "logOut" } },
    { organizationId: "b", type: 9, enabled: false, data: { minutes: 1 } },
  ];
  const policy = extractOrgPolicy(policies, [{ id: "ownerOrg", type: 0 }, { id: "a", type: 2 }, { id: "b", type: 2 }]);
  assert.deepEqual(policy, {
    generator: { minLength: 20, useSpecial: true, minNumbers: 2, useUpper: true, minNumberWords: 5, capitalize: true },
    maxTimeoutMinutes: 0,
    timeoutAction: "logout",
  });
  const tightened = enforceGeneratorPolicy({ type: "password", length: 12, numbers: false, special: false }, policy?.generator);
  assert.equal(tightened.length, 20);
  assert.equal(tightened.numbers, true);
  assert.equal(tightened.minNumber, 2);
  assert.equal(tightened.special, true);
  assert.equal(tightened.uppercase, true);
  // Default empty options keep core-wasm defaults (14 chars / 6 words) instead of shrinking down to a low org floor.
  assert.equal(enforceGeneratorPolicy({ type: "password" }, { minLength: 8 }).length, 14);
  assert.equal(enforceGeneratorPolicy({ type: "passphrase" }, { minNumberWords: 3 }).numWords, 6);
  // PIN and username generators are never altered by password policies.
  assert.deepEqual(enforceGeneratorPolicy({ type: "pin", length: 4 }, policy?.generator), { type: "pin", length: 4 });
  assert.deepEqual(enforceGeneratorPolicy({ type: "username", usernameType: "word" }, policy?.generator), { type: "username", usernameType: "word" });
});

test("the generator policy binds owners too, fixes the type, and every required class gets one character", () => {
  const owner = extractOrgPolicy([{ organizationId: "o", type: 2, enabled: true, data: { minLength: 20, useUpper: true, overridePasswordType: "password" } }], [{ id: "o", type: 0 }]);
  assert.deepEqual(owner?.generator, { minLength: 20, useUpper: true, overrideType: "password" });
  const out = enforceGeneratorPolicy({ type: "passphrase", length: 14, minUppercase: 0, minNumber: 20, sets: [{ chars: "abc", min: 1 }] }, owner?.generator);
  assert.equal(out.type, "password");
  assert.equal(out.length, 20);
  assert.equal(out.minUppercase, 1);
  // The page's own classes would skip the policy's flags in the core.
  assert.equal(out.sets, undefined);
});

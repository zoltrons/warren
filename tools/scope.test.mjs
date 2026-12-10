import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL_SHARDS, scope } from "./scope.mjs";

const none = { rust: false, ext: false, e2e: false, workflows: false, advisories: false, shards: [] };
const every = { rust: true, ext: true, e2e: true, workflows: true, advisories: true, shards: ALL_SHARDS };

test("docs, site and brand need no build or test", () => {
  assert.deepEqual(scope(["README.md", "docs/SECURITY.md", "site/index.html", "brand/icon.svg"]), none);
  assert.deepEqual(scope([]), none);
});

test("non-ci workflows only run workflow lint", () => {
  assert.deepEqual(scope([".github/workflows/release.yml"]), { ...none, workflows: true });
});

test("localized TS changes run only their matching E2E shards; shared UI/config/en locale run all", () => {
  assert.deepEqual(scope(["src/autofill/plan.ts"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ["inline-passkeys"] });
  assert.deepEqual(scope(["src/transport/auth.ts"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ["other"] });
  assert.deepEqual(scope(["src/ui/emergency.ts"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ["vault-collab"] });
  assert.deepEqual(scope(["src/ui/dom.ts"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ALL_SHARDS });
  assert.deepEqual(scope(["src/ui/popup.css"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ALL_SHARDS });
  assert.deepEqual(scope(["src/transport/config.ts"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ALL_SHARDS });
  assert.deepEqual(scope(["src/_locales/en/messages.json"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ALL_SHARDS });
});

test("unit tests, non-en locales, icon images and smoke tools skip e2e", () => {
  assert.deepEqual(scope(["src/shared/csv.test.ts", "tools/smoke-fill.mjs", "src/_locales/tr/messages.json", "src/icons/warren-128.png"]), {
    rust: false, ext: true, e2e: false, workflows: false, advisories: false, shards: [],
  });
  // icon() sets the aria-labels e2e locators find rows and marks by.
  assert.equal(scope(["src/ui/icons.ts"]).e2e, true);
});

test("a crate runs rust, ext and all e2e shards; lockfile changes also run advisories", () => {
  assert.deepEqual(scope(["crates/core-wasm/src/lib.rs"]), { rust: true, ext: true, e2e: true, workflows: false, advisories: false, shards: ALL_SHARDS });
  assert.deepEqual(scope(["Cargo.lock"]), { rust: true, ext: true, e2e: true, workflows: false, advisories: true, shards: ALL_SHARDS });
  assert.deepEqual(scope(["deny.toml"]), { ...none, advisories: true });
});

test("the check definitions and unknown files run everything that applies", () => {
  assert.deepEqual(scope([".github/workflows/ci.yml"]), every);
  assert.deepEqual(scope(["tools/verify.mjs"]), every);
  assert.deepEqual(scope(["crates/README.md"]), { rust: true, ext: true, e2e: true, workflows: false, advisories: false, shards: ALL_SHARDS });
  assert.deepEqual(scope(["something-new.yaml"]), { rust: false, ext: true, e2e: true, workflows: false, advisories: false, shards: ALL_SHARDS });
});

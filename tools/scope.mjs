// Which checks a change needs, from the paths it touches: ci.yml's `changes` job and `verify.mjs push` both ask here,
// so a push runs the same jobs locally and in CI. The nightly and dispatched runs skip it and run every job; a release
// requires one of those (release.yml `ci-passed`). A path no pattern names counts as code, so a new kind of file runs
// everything rather than nothing.
//   node tools/scope.mjs [<base sha>]   rust=, ext=, e2e=, workflows=, advisories=, vw_tags=, e2e_shards= for $GITHUB_OUTPUT
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ALL_SHARDS = ["vault", "vault-collab", "inline-passkeys", "other"];

// Needs no build or test: docs, brand, site and release/sync scripts.
const NONE =
  /^(docs\/|site\/|brand\/|dev\/preview\/|[^/]+\.md$|LICENSE$|NOTICE$|renovate\.json$|\.github\/(?!workflows\/)|tools\/(release\.sh|verify-tag\.sh|sync-upstream\.mjs)$)/;
// Workflow lint: only when workflows change.
const WORKFLOWS = /^\.github\/workflows\//;
// Dependency advisories: only when manifests, lockfiles or deny.toml change.
const ADVISORIES = /^(Cargo\.(toml|lock)$|package(-lock)?\.json$|deny\.toml$)/;
// The Rust job: fmt, clippy, crypto test vectors.
const RUST = /^(crates\/|Cargo\.(toml|lock)$|rust-toolchain\.toml$|upstream\.lock$|\.cargo\/|tools\/fetch-test-vectors\.sh$)/;
// Code the e2e suite never needs: unit tests, locales, static icons, and measurement/smoke/pack tools.
const NO_E2E = /(\.test\.(ts|mjs)$|^src\/_locales\/(?!en\/)|^src\/icons\/|^src\/ui\/icons\.ts$|^tools\/(smoke-[^/]+|check-contrast\.mjs|size-[^/]+|mutate\.mjs|icons\.mjs|pack-crx\.mjs)$)/;
// The check definitions themselves.
const ALL = /^(tools\/(verify|scope)\.mjs|\.github\/workflows\/ci\.yml)$/;

// Narrow per-shard E2E mapping for localized changes; anything unmatched (including dom.ts, popup.css, config.ts,
// English locales, and core background/offscreen/shared modules) runs all 4 shards.
// Note: account* / popup-auth.ts run in `other`, which exercises login/unlock/2FA/SSO end-to-end.
const SHARD_RULES = [
  [/^(src\/autofill\/|src\/background\/(autofill|engine|inline|save-bar|picker|passkey|change-password|alias)|src\/ui\/(menu|bar)\.|tests\/e2e\/(autofill|inline|passkeys)\.ts$)/, ["inline-passkeys"]],
  [/^(src\/background\/(push)\.ts$|src\/transport\/(hub|hibp)\.ts$|src\/ui\/(vault-list|vault-item|vault-edit|vault-shared|vault|generator|motion|favicon|pwned|identity-gen).*\.ts$|tests\/e2e\/vault\.ts$)/, ["vault"]],
  [/^(src\/background\/vault\.ts$|src\/transport\/vault\.ts$|src\/ui\/(vault-tools|settings|settings-data)\.ts$)/, ["vault", "vault-collab"]],
  [/^(src\/background\/emergency\.ts$|src\/ui\/emergency\.ts$|tests\/e2e\/vault-collab\.ts$)/, ["vault-collab"]],
  [/^(src\/background\/(account|kdf)|src\/transport\/auth\.ts$|src\/ui\/(popup-auth|biometric|login-passkey|send)\.ts$|tests\/e2e\/(auth|webauthn|send|vectors|sso)\.ts$)/, ["other"]],
];

function shardsFor(e2eFiles) {
  const picked = new Set();
  for (const f of e2eFiles) {
    let matched = false;
    for (const [re, shards] of SHARD_RULES) {
      if (re.test(f)) {
        for (const s of shards) picked.add(s);
        matched = true;
      }
    }
    if (!matched) return [...ALL_SHARDS];
  }
  return ALL_SHARDS.filter((s) => picked.has(s));
}

/**
 * @param {string[]} files repository-relative paths
 * @returns {{ rust: boolean, ext: boolean, e2e: boolean, workflows: boolean, advisories: boolean, shards: string[] }}
 */
export function scope(files) {
  const workflows = files.some((f) => WORKFLOWS.test(f));
  const advisories = files.some((f) => ADVISORIES.test(f));
  const code = files.filter((f) => !NONE.test(f) && !(WORKFLOWS.test(f) && !ALL.test(f)) && f !== "deny.toml");
  const all = code.some((f) => ALL.test(f));
  const e2eFiles = code.filter((f) => !NO_E2E.test(f));
  const shards = all ? [...ALL_SHARDS] : e2eFiles.length ? shardsFor(e2eFiles) : [];
  return {
    rust: all || code.some((f) => RUST.test(f)),
    ext: code.length > 0,
    e2e: shards.length > 0,
    workflows: all || workflows,
    advisories: all || advisories,
    shards,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = process.argv[2] ?? "";
  const git = (...a) => spawnSync("git", a, { encoding: "utf8" });
  // Fetched only when missing (CI's one-commit checkout): a shallow fetch into a full clone would cut its history there.
  const have = (sha) => git("cat-file", "-e", `${sha}^{commit}`).status === 0;
  let files;
  if (/^[0-9a-f]{40}$/.test(base) && !/^0+$/.test(base) && (have(base) || git("fetch", "-q", "--depth=1", "origin", base).status === 0)) {
    const diff = git("diff", "--name-only", "--no-renames", base, "HEAD");
    if (diff.status === 0) files = diff.stdout.split("\n").filter(Boolean);
  }
  const s = files ? scope(files) : { rust: true, ext: true, e2e: true, workflows: true, advisories: true, shards: [...ALL_SHARDS] };
  // Push/PR tests against `testing` (development target); full runs (nightly/release) verify both `latest` and `testing`.
  const vwTags = files ? '["testing"]' : '["latest","testing"]';
  console.error(files ? `${files.length} files changed since ${base.slice(0, 7)}:\n  ${files.join("\n  ")}` : "no base to compare with: every job");
  for (const k of ["rust", "ext", "e2e", "workflows", "advisories"]) console.log(`${k}=${s[k]}`);
  console.log(`vw_tags=${vwTags}`);
  console.log(`e2e_shards=${JSON.stringify(s.shards.length ? s.shards : ALL_SHARDS)}`);
  console.log(`scoped=${Boolean(files)}`);
}

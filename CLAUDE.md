# Warren — project map

MV3 extension (Chromium 156+), a Bitwarden-protocol client for self-hosted **Vaultwarden**. Vanilla TS + esbuild,
crypto in Rust→WASM (`crates/core-wasm`), autofill engine in pure TS (`src/autofill/{clues,classify,plan}.ts`). Priorities: Vaultwarden compatibility > security > size/speed.
Code, comments, commits and docs in English. Browser is **Helium**, never Chrome.
`AGENTS.md` is a symlink to this file. Long form (where each concern lives, recipes, which proof to run, which docs a
change must update, commit/changelog/version rules): **`docs/AGENT_MAP.md`**, read the section for your area.

## Commands

Every check goes through **`node tools/verify.mjs`** (CI runs the same stages). It picks the rustup toolchain and
Helium itself, fetches the PSL once and the test vectors once per sdk-internal rev, skips a wasm build whose sources
are unchanged, times each task and stops at the first failure. CI on a push or PR runs only the jobs its changed files
need (`tools/scope.mjs`: docs need none, TypeScript skips the Rust job); the nightly run and a release run every job.

| Task | Command |
|---|---|
| After every change: types, `oxlint --type-aware`, unit tests (`src/**/*.test.ts`, `tools/*.test.mjs`), contrast (~2 s, parallel) | `npm run check` (= `node tools/verify.mjs`) |
| Security regression checks after quick and fill, in a temporary copy | `node tools/verify.mjs guards` |
| Compare unpacked builds with fixed inputs | `node tools/verify.mjs build rebuild` |
| Before every push: what CI runs for this change but e2e (scope from the files that differ from origin/main) | `node tools/verify.mjs push` |
| Standard non-E2E checks (wasm, rust, build, size, smoke tests, workflow/secret lint), before a version commit | `node tools/verify.mjs full` |
| e2e vs. Vaultwarden **testing** (main, the next release: development target) + mock IdP; `VW_TAG=latest` for the supported release, CI runs both | `bash dev/vaultwarden/up.sh` (docker or Apple `container`), then `node tools/verify.mjs e2e --only vault,inline` |
| One task | `node tools/verify.mjs <task>`: `typecheck oxlint unit contrast guards fmt clippy vectors wasm build rebuild size fill biometric lint e2e` |
| Release, once the `Version X.Y.Z` commit is on main | `bash tools/release.sh X.Y.Z` (starts a full ci run and waits for it, signs, pushes the tag) |
| UI screenshots, stubbed worker | `node dev/preview/build.mjs && node dev/preview/shot.mjs [dir] [--only list,menu]` |
| Icons from `brand/icon.svg` + `brand/wordmark.svg` | `node tools/icons.mjs [--sheet out.png]` |

Run the smallest proof for the change: the one task or `--only <group>` that covers it while iterating; `push` once
before pushing, not after every edit. The full e2e suite is CI's: locally `e2e` needs `--only` (it refuses without;
`--all` overrides), never a full run before a push or to double-check. Do not rerun a passing stage on unchanged code
or loop a flaky test in the foreground. A stage that can take over 2 min (`push`, `e2e`, `gh run watch`, `release.sh`) runs in the background
(`run_in_background`), never as a foreground `sleep`/`until` poll.

e2e groups (`tests/e2e/<group>.ts`, in order): `auth webauthn send vault vault-collab autofill inline passkeys vectors sso`; `vault`, `vault-collab`, `autofill`, `inline` and `passkeys` share `vault-fixture.ts` so each shard runs independently.

## Layout

```
ui (popup/sidepanel/menu/bar) --Request--> background/index.ts --coreCall--> offscreen/offscreen.ts → worker.ts → crates/core-wasm
content.ts (page)             --PageRequest--> (router)
menu.html/bar.html frames     --FrameRequest--> background/inline.ts
page.js/content.js --CollectedPageDetails--> background/engine.ts --> autofill/{clues,classify,plan,safe-regex}.ts (pure TS, no keys)
```

- `src/shared/settings.ts` — common settings defaults and manual fill preset.
- `src/shared/messages.ts` + `types.ts` + `validate.ts` — schema-first message definitions (`taggedUnion` infers both TS union and runtime validator: `Request`, `PageRequest`, `FrameRequest`, `CoreRequest`, `PasskeyCall`), discriminated `State`, `VaultItem`, `ErrorCode`, size caps.
- `src/background/` — stateless service worker: `index.ts` declarative typed route table, `reply.ts` final read guard, `account*.ts` login/2FA/SSO/unlock (discriminated `Opener`/`PendingOpener`), `vault.ts` sync/save/import/export/attachments/clipboard, `autofill.ts` fill/context menu/badge/icon, `inline.ts` + `save-bar.ts` (discriminated `PendingSave`), `passkey.ts` + `passkey-rp.ts`, `push.ts`, `lock.ts`, `reprompt.ts`, `store.ts`, `core.ts`.
- `src/offscreen/` — holds keys + decrypted vault in a dedicated crypto worker off the renderer main thread (terminating the worker + closing the document on lock frees Argon2id's 64+ MiB WASM heap immediately): `offscreen.ts`, `worker.ts`, `store-state.ts`, `vault.ts`, `io.ts`, `passkeys.ts`, `fido2.ts`.
- `src/transport/` — fetch client (`http.ts` bounded bodies, `auth.ts`, `vault.ts`, `hub.ts`); no keys.
- `src/autofill/` — `clues.ts`, `classify.ts`, `plan.ts`, `safe-regex.ts` (pure field classification, fill planner, budget-capped Thompson NFA), `collector/`, `executor/fill.ts`, `page.ts`, `content.ts`, `passkey-*.ts`, `match.ts`.
- `crates/core-wasm/` — `api.rs`, `cipher.rs`, `send.rs`, `totp.rs`, `generator.rs`, `blob.rs`; `lib.rs` = wasm_bindgen surface; `bitwarden-crypto` at the rev in `upstream.lock`.
- `src/ui/` — `popup.ts` + `popup-{state,auth}.ts`, `settings.ts` (pages) + `settings-general.ts` + `settings-data.ts`, `vault*.ts` (discriminated `Overlay`/`Route`), `generator*.ts`, `send.ts`, `emergency.ts` + `emergency-item.ts`, `biometric.ts`, `dom.ts` (typed `h`, event helpers, `send`, `t`), `icons.ts`, `rabbit.ts`, `popup.css`.
- `src/_locales/{en,tr}` — both carry every key (`locales.test.ts`); `uiLocale` sets dates and plurals. `src/icons/` — generated PNGs.
- `brand/` — logo masters, palette, store text. `docs/` — `ARCHITECTURE`, `SECURITY` (numbered invariants),
  `COMPATIBILITY` (server quirks), `UPDATES` (release/self-update), `UPSTREAM_SYNC`, `LICENSING`, `PARITY_REPORT`,
  `VERIFICATION` (adversarial invariant pass, `tools/mutate.mjs`), `AGENT_MAP` (agent guide).

## Recipes

- **UI→worker request:** add variant once in `requestSchema` (`messages.ts`) → handler entry in `routes` (`background/index.ts`) → `send()` from `ui/*`.
- **Crypto/vault op:** add variant once in `coreRequestSchema` (`messages.ts`) → handler entry in `ops` (`offscreen/worker.ts`) → fn in `api.rs` + `lib.rs`.
- **Returns item secrets:** route item and TOTP reads through `vault.ts:readItemSecret`. Keep per-operation checks for fill, passkeys and attachments. Classify parallel and queued reads in `reply.ts:requestMode` for the final epoch check.
- **Security changes:** update the evidence in `docs/VERIFICATION.md`. A new nightly mutant must name the regression it triggers. Never weaken a test, ignore a scan or extend an advisory review date just to get green CI.
- **String:** `src/_locales/{en,tr}/messages.json` (same key in both), `t("key")` in the UI, `msg("key")` in the worker. **Color:** a token in `popup.css` (both dark blocks),
  then `npm run check`.
- **Permission:** `src/manifest.json` + a written reason in SECURITY.md.

## Rules that bite

- The service worker dies any time: no state in globals except rebuildable caches; lock state in `storage.session`.
- Keys and the decrypted vault live only in the offscreen worker; `storage.*` holds ciphertext (exceptions: SECURITY.md
  Known gaps). Secret-free checks use `cipherSummary`, not `getCipher`.
- Validate everything crossing a trust boundary (`messages.ts`); cap page-controlled sizes.
- Server-supplied URLs stay on the configured server; http only for loopback.
- Lock only through `lockNow()`. The autofill engine never sees a value or a key (`background/engine.ts`).
- Size budget (`tools/size-budget.json`, `verify size`); no new dependencies without cause.
- Strict AI lint guardrails (`.oxlintrc.json`, `tsconfig.json`, `Cargo.toml` `[workspace.lints.clippy]`, `clippy.toml`): `oxlint --type-aware` enforces complexity ≤ 12, max-depth ≤ 3, max-lines-per-function ≤ 60, max-lines ≤ 400, exhaustive switches, zero unsafe casts, zero `!` non-null assertions, and zero nested ternaries. Model state with discriminated unions, not nullable option bags.
- Vaultwarden mixes PascalCase/camelCase JSON: normalize once at the boundary (`normalizeKeys` / `obj`), or read with `ci` on raw wire payloads.
- Server-facing ids stay Bitwarden's: `Bitwarden-Client-*` headers, `CLIENT_NAME`, `DEVICE_TYPE` (constants.ts).
- The shell is zsh: quote globs (`grep --include='*.ts'`) or use `rg -g '*.ts'`. Edit files with the editor tool, not
  `sed -i` (BSD sed on macOS).
- A score or "until X" goal moves only with a proof: name the test, step or measurement behind each point.
- License GPL-3.0-only (`LICENSE`, `NOTICE`, docs/LICENSING.md). Other password managers are idea references only: never copy
  their code, text or assets.

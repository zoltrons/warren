# Agent map

The working guide for an agent (or a person) changing Warren. `CLAUDE.md` is the one-page summary that is always
loaded; this file is the long form: where each concern lives, the steps for each kind of change, and which docs,
tests and budgets a change has to update. Read the section for the area you are touching, not the whole file.

Order of precedence when two things disagree: the code, then `docs/SECURITY.md`, then this file. If this file is
wrong, fix it in the same change (see [Keeping this map true](#keeping-this-map-true)).

## 1. Orientation in 60 seconds

| Question | Answer |
|---|---|
| What is it? | MV3 extension (Chromium 156+), a Bitwarden-protocol client for self-hosted Vaultwarden (latest release only; developed against `testing`, the next one). |
| Languages | TypeScript (no framework, esbuild) + Rust compiled to WASM (crypto core). |
| Where do keys live? | Only in the offscreen crypto worker (`src/offscreen/worker.ts` → `crates/core-wasm`). Never in the service worker, the UI or `storage.*` as plaintext. |
| Where are messages defined? | `src/shared/messages.ts`: every type, its validator and its size caps. |
| Fast proof for most changes | `npm run check` (typecheck + unit tests + contrast). Everything else: `node tools/verify.mjs <stage>` (section 4). |
| What must never break? | The numbered invariants in `docs/SECURITY.md`, the size budget, Vaultwarden compatibility. |
| Browser | Helium, never Chrome (`~/Applications/Helium.app`). |

## 2. Where things are

### Runtime contexts (`src/`)

| Context | Entry (esbuild, `tools/build.mjs`) | Output | Format | Holds keys? | Talks to |
|---|---|---|---|---|---|
| Service worker | `src/background/index.ts` | `background.js` | esm | no | everyone; the only caller of offscreen |
| Offscreen document | `src/offscreen/offscreen.ts` | `offscreen.js` | esm | no (relay + clipboard) | its worker |
| Crypto worker | `src/offscreen/worker.ts` | `worker.js` | esm | **yes** | `core-wasm` |
| Popup / side panel | `src/ui/popup.ts` | `popup.js`, `popup.css` | esm | no | background via `send()` |
| Inline menu frame | `src/ui/menu.ts` | `menu.js` | esm | no | background (`FrameRequest`) |
| Save bar frame | `src/ui/bar.ts` | `bar.js` | esm | no | background (`FrameRequest`) |
| Page collector/filler (isolated world) | `src/autofill/page.ts` | `page.js` | iife | no | injected by `chrome.scripting` |
| Content script | `src/autofill/content.ts` | `content.js` | iife | no | background (`PageRequest`) |
| Passkey hooks | `src/autofill/passkey-page.ts` (main world), `passkey-relay.ts` | `passkey-*.js` | iife | no | background (passkey port) |
| SSO callback | `src/autofill/sso-callback.ts` | `sso-callback.js` | iife | no | background |

A new bundle has to be added in two places: the `entryPoints` in `tools/build.mjs` and a budget in
`tools/size-budget.json` (`node tools/verify.mjs size` checks every file listed there). Every shipped code or data file over 8 KiB has a budget
(LICENSE and NOTICE excepted).
Budgets catch accidents (a stray dependency, a module bundled twice, data inlined by mistake), not normal feature
growth: each is about twice the size at 0.0.14, so features fit without touching them. Released zip at 0.0.14:
686 KiB; for scale, Chrome Web Store listings in 2026 show Proton Pass at 7.7 MiB and Bitwarden at 15.9 MiB. Ceilings
by role, tightest where a cost is paid most often:

| Role | Files and ceilings | Why |
|---|---|---|
| Injected into every page | `page.js` 32, `content.js` 32 KiB | Parsed in every tab on every load. |
| Small page scripts | `passkey-page.js` 16, `passkey-relay.js` 8, `sso-callback.js` 8 KiB | Same, and they do one thing. |
| In-page frames | `menu.js` 48, `bar.js` 32 KiB | Open on field focus or after a login; must feel instant. |
| Popup | `popup.js` 256, `popup.css` 96 KiB | Also guarded by the e2e step "popup first render < 100 ms". |
| Service worker | `background.js` 208 KiB | Restarts often (MV3). |
| Offscreen | `offscreen.js` 32, `worker.js` 128 KiB | Loaded when the offscreen document starts (`worker.js` includes `core-wasm` JS glue). |
| WASM | `core_wasm_bg.wasm` 1.5 MiB | Instantiated once; grows with sdk-internal. |
| Data | `psl.json` 256, `common-words.json` 160, `totp-sites.json` 64, `identity-data.json` 96, `messages.json` 96 KiB | Grow with upstream lists and strings. |

A change that goes over a ceiling raises it in the same commit and says why in the commit message. A new shipped
file over 8 KiB gets a ceiling from its role.

### Modules, by concern

`src/shared/settings.ts` holds the defaults used by both popup and worker. The sign-in storage
restriction has its own authenticated route because changing it has side effects. Keep it out of
`DIRECT_SETTING_KEYS`. Use `updateSettings(manualFillSettings)` to apply the preset to the latest
settings inside the write queue. A popup or side panel can have an older snapshot.
Classify new UI reads in `src/background/reply.ts` as parallel or queued. Both get a final epoch
check before the reply. Keep the guards at each sensitive operation inside the handler too. `sync` runs beside the
queue on purpose: queued, a server that never answers would hold up every fill and save.

| Concern | Go to | Notes |
|---|---|---|
| Message types, validation, caps | `src/shared/messages.ts`, `src/shared/validate.ts`, `src/shared/page-limits.ts` | Parse every message, never cast it (invariant 2). |
| Request routing | `src/background/index.ts` `handle()` | Vault ops go in the unlocked branch. |
| Login, 2FA, SSO, PIN/biometric unlock | `src/background/account.ts`, `account-core.ts`, `account-extra.ts`, `kdf.ts`, `account-pins.ts` | Every path ends in `afterUnlock` (invariant 8b) and passes `guardAccountKeys` (10c). |
| Lock, epochs, auto-lock | `src/background/lock.ts` | Lock only through `lockNow()`. |
| Sync, save, import/export, attachments, clipboard | `src/background/vault.ts` | |
| Fill from popup / shortcut / context menu, badge, toolbar icon | `src/background/autofill.ts` | `updateTabUi` for the icon and badge. |
| Inline menu and save bar logic | `src/background/inline.ts`, `save-bar.ts`; the generator panel: `inline-generator.ts`, `src/ui/menu-generator.ts` | Frame nonces and tokens (invariant 4). |
| Autofill engine (no values, no keys) | `src/background/engine.ts` → `src/autofill/{clues,classify,plan,safe-regex}.ts` | Pure TS in the SW; sees names, never values. |
| Merging duplicate logins | `src/ui/vault-duplicates.ts`, `src/background/merge.ts`, `src/offscreen/merge.ts`; groups: `duplicateGroups` in `src/shared/search.ts` | Merged in the worker (passkey keys). The copies are trashed only after the server took the merged login. |
| "Pick from page" | `src/background/picker.ts`, `src/autofill/picker.ts` | |
| Passkeys | `src/background/passkey.ts`, `src/offscreen/fido2.ts`, `passkey-keys.ts` | `checkRpId` (invariant 11). |
| Reprompt (master password re-ask) | `src/background/reprompt.ts` | Every secret-returning request passes `repromptPending`. |
| Push notifications, log in with device | `src/background/push.ts`, `src/transport/hub.ts` | |
| In-app notices (bell), background checks | `src/background/notices.ts`, `watch.ts`, `src/ui/notices.ts` | A notice holds ids, never a decrypted name. |
| Email aliases | `src/background/alias.ts`, `src/shared/alias.ts` | |
| Typed storage | `src/background/store.ts`, `seal.ts`, `private.ts` | `storage.local` holds ciphertext only. |
| Offscreen bridge | `src/background/core.ts` (`coreCall`) | |
| HTTP, auth, server API | `src/transport/http.ts` (bounded bodies), `auth.ts`, `vault.ts`, `config.ts` | Read JSON through the `ci` helpers. |
| Decrypted vault in memory | `src/offscreen/{store-state,vault,io,passkeys}.ts` | Keys normalized once on ingress. |
| Worker op dispatch | `src/offscreen/worker.ts` | |
| URL matching, PSL | `src/autofill/match.ts`, `src/shared/uri-tools.ts`, `url.ts` | PSL comes from `tools/fetch-psl.mjs`. |
| Field collection | `src/autofill/collector/*` | Shadow DOM, tree walker, field watcher. |
| Writing values into fields | `src/autofill/executor/fill.ts` | Re-checks origin and visibility (invariant 3). |
| Shared helpers | `src/shared/{csv,card,qr,search,strength,markdown,linked-fields,pageload,digest}.ts` | All unit-tested. |
| Constants, server-facing ids | `src/shared/constants.ts` | `CLIENT_NAME`, `DEVICE_TYPE` stay Bitwarden's. |
| UI shell, auth screens | `src/ui/popup.ts` | Owns `ui`, `act`, `render`, `stateRequest`; `settings.ts` imports them. |
| Settings tab, settings search, export, import | `src/ui/settings.ts` (the `PAGES` list, in order of use, and the security, autofill, watchdog and saving rows), `settings-general.ts` (appearance, vault, account, about), `settings-data.ts` (row helpers, search, export/import, login passkeys) | A new block goes into one page's `sections`; the Settings list renders every page's blocks hidden so the search finds them. |
| Vault tab | `src/ui/vault.ts` picks the screen; `vault-list.ts` list, search, quick actions, "this site"; `vault-filters.ts` filter bar, `vault-locations.ts` folder and organization pickers, `vault-scope.ts` hierarchy and matching, `shared/filter-memory.ts` session history schema; `vault-item.ts` item view and the per-type field `SCHEMA`; `vault-edit.ts` editor; `vault-tools.ts` folders, organizations, security report; `vault-shared.ts` the shared state `st`, toast, popover menu, list loading | Each 250-800 lines. Cross-file state goes through `st` or a setter (`setCurrentCtx`, `timers`): a module never assigns another module's variable. |
| Generator, Send, biometric setup | `src/ui/generator.ts`, `send.ts`, `biometric.ts` | |
| DOM helper, messaging, i18n | `src/ui/dom.ts` (`h`, `send`, `t`, `enter`/`leave` row motion) | No `innerHTML` (invariant 12). |
| Screen motion | `src/ui/motion.ts` (`navMotion`), `render` in `popup.ts` | View transitions; locks never animate (invariant 8b). |
| Icons | `src/ui/icons.ts` (Lucide glyphs) | |
| Theme tokens, all CSS | `src/ui/popup.css` | |
| Strings | `src/_locales/{en,tr}/messages.json` | Every locale has every key with the same placeholders (`src/shared/locales.test.ts`). Service-worker errors use `msg()` (`background/errors.ts`). |
| Manifest, permissions, CSP | `src/manifest.json` | |

### Rust (`crates/`)

| Crate | Role | Tests |
|---|---|---|
| `core-wasm` (`warren-core-wasm`) | Crypto and vault: `api.rs` (ops), `cipher.rs`, `send.rs`, `totp.rs`, `generator.rs`; `lib.rs` is the wasm_bindgen surface. Uses `bitwarden-crypto` at the rev in `upstream.lock`. | `tests/vectors.rs` (sdk-internal test vectors) + unit tests |

### Tooling, dev and tests

| Path | What |
|---|---|
| `tools/verify.mjs` | **The one entry point for every check**, locally and in CI: stages `quick` (default), `rust`, `ext`, `lint`, `e2e`, `push` (the change's CI scope), `full`, `all`, or single tasks. Puts the rustup toolchain and Helium (`CHROME_PATH`) in front for every child, fetches the PSL once and the test vectors once per sdk-internal rev. |
| `tools/scope.mjs` | Which CI jobs a change needs (`rust`, `ext`, `e2e`) from its paths; ci.yml's `changes` job and `verify push` both use it. Unknown paths count as code. Test: `tools/scope.test.mjs`. |
| `tools/release.sh` | `bash tools/release.sh X.Y.Z`: starts a full `ci` run on main's HEAD (or reuses a passed one) and waits for it, signs the tag with the CHANGELOG section, verifies and pushes it. |
| `tools/build.mjs` | Extension bundle → `dist/ext`; `--e2e` (test hooks, optional permissions granted) builds into `dist/ext-e2e`, so `dist/ext` is always a real build; `--watch`. |
| `tools/build-wasm.sh` | Both WASM modules → `dist/wasm` (`--simd`; `--features register --out dist/wasm-register` for the biometric smoke and e2e). Uses the rustup toolchain even when a Homebrew cargo is first on PATH. Skips the build when `<out>/inputs.sha256` matches its sources and flags (ci.yml's wasm cache key names the same files). |
| `tools/fetch-psl.mjs` | Downloads the Public Suffix List once (needed before typecheck and build). |
| `tools/fetch-test-vectors.sh` | sdk-internal test vectors → `target/test-vectors` (GNU tar or macOS bsdtar). Used by `crates/core-wasm/tests/vectors.rs` and the e2e `vectors` group. |
| `tools/size-report.mjs`, `size-budget.json` | Size report; fails over budget and says by how much. |
| `tools/check-contrast.mjs` | WCAG contrast of every token pair, both themes. |
| `tools/smoke-fill.mjs`, `smoke-biometric.mjs` | Browser smoke tests without a server (`HEADED=1` to watch). |
| `tools/mutate.mjs` | Mutation check for SECURITY.md invariants (docs/VERIFICATION.md). |
| `tools/icons.mjs` | PNG icons from `brand/*.svg`. |
| `tools/identity-data.mjs` | Builds `src/ui/identity-data.json` for the identity generator. |
| `tools/totp-sites.mjs` | Builds `src/shared/totp-sites.json` (domains that offer TOTP, from 2fa.directory) for the security report; the release workflow refreshes it before every build. |
| `tools/common-words.mjs` | Builds `src/shared/common-words.json` (base words of the 10 000 most common passwords) for the strength check. |
| `tools/sync-upstream.mjs` | Read-only diff report of upstream since the pins. |
| `tools/pack-crx.mjs`, `verify-tag.sh` | Release signing and tag verification. |
| `dev/vaultwarden/` | Local Vaultwarden + mock IdP for e2e. `up.sh` starts both with docker compose or Apple `container` (recreated each run, `--pull` for a newer image); `VW_TAG` picks `testing` (default) or `latest`. |
| `dev/preview/` | Renders popup/menu/bar against a stubbed worker (`stub.ts`) for screenshots and UI audits (`shot.mjs --only <scene,...>` for one screen). |
| `tests/e2e/` | The e2e suite against Vaultwarden. `run.ts` runs the groups in order (`--only` picks some); `harness.ts` holds the browser, test site, cached fixtures (`register`, `apiSession`, `frameOf`, `ensureSignedIn`) and `step`; `vault-fixture.ts` seeds the shared vault user. Groups: `auth`, `webauthn`, `send`, `vault`, `vault-collab`, `autofill`, `inline`, `passkeys`, `vectors`, `sso`. |
| `src/**/*.test.ts` | Unit tests (`node --test`, type stripping, no `@types/node`). They sit next to the module they test. |

## 3. How to make a change

### 3.1 Loop for every change

1. **Find it.** Use the tables above, then `grep`. Read the function and its callers, not the whole file.
2. **Check the invariants.** If the change touches messages, storage, fill, frames, KDF, passkeys, lock, clipboard
   or URLs, read the matching invariant in `docs/SECURITY.md` first.
3. **Change it** in the layer that owns the concern (section 2). Do not copy a guard into a second place.
4. **Test it.** Add or extend a `*.test.ts` next to the module (or a Rust `#[test]`). A new security check also gets a
   mutant in `tools/mutate.mjs`.
5. **Prove it** with the smallest sufficient run (section 4).
6. **Reflect it** in the docs (section 5) and in `CHANGELOG.md` if a user would notice.
7. **Commit** in the house style (section 6).

### 3.2 Recipes

**New UI → background request**
1. Add the variant to `Request` and a validator to `requestValidators` in `src/shared/messages.ts`, with caps for any
   free-form or page-controlled field.
2. Add a `case` in `handle()` in `src/background/index.ts`. Vault operations go in the unlocked branch.
3. Call it with `send({ type: … })` from `src/ui/*`.
4. If it returns item secrets, it must pass `repromptPending` (`src/background/reprompt.ts`).
5. Add a test in `src/shared/messages.test.ts` (accepted and rejected shapes).
6. If the popup calls it on a screen that `dev/preview` renders, add a `case` to `dev/preview/stub.ts`.

**New crypto or vault operation**
1. Add the variant once in `coreRequestSchema` (`src/shared/messages.ts`).
2. Add a handler entry in `ops` (`src/offscreen/worker.ts`).
3. Write the function in `crates/core-wasm/src/api.rs` and export it in `lib.rs`.
4. Call it from the service worker through `coreCall` (`src/background/core.ts`).
5. `node tools/verify.mjs wasm vectors size` (and `e2e --only vectors` if the change touches what a vault decrypts to).
6. A check that needs no secrets uses `cipherSummary`, not `getCipher`.

**New page ↔ extension message**
`PageRequest` (content script) or `FrameRequest` (menu/bar frames) in `messages.ts`, handled in
`src/background/inline.ts` and `save-bar.ts`. Origin, URL, tab and frame come from `sender`, never from the payload (invariant 1).
Frame requests carry the nonce or token (invariant 4).

**Autofill detection change**
1. Clues and weights: `src/autofill/clues.ts`; classification and form designation: `src/autofill/classify.ts`; fill
   plan, custom fields, card formats and autosubmit: `src/autofill/plan.ts` + `safe-regex.ts`.
2. Unit and invariant tests: `src/autofill/plan.test.ts` (`npm run check`).
3. `node tools/verify.mjs build fill`. Add a fixture page to `tools/smoke-fill.mjs` for the
   site shape you fixed.
4. The engine never receives a value or a key. Page details are capped in `parsePageDetails`.

**UI change**
1. Build DOM with `h()` from `src/ui/dom.ts`; text goes in as text (invariant 12).
2. Strings: add the key to `src/_locales/en/messages.json` and `tr/messages.json` (same placeholders) and use `t("key")` in the UI, `msg("key")` in the service worker. `PREVIEW_LOCALE=tr node dev/preview/build.mjs` previews another locale.
3. Colors: add or reuse a token in `src/ui/popup.css`, in the light block and in **both** dark blocks, then
   `npm run check` (contrast).
4. Icons: add a Lucide glyph to `src/ui/icons.ts` (ISC; keep the credit in NOTICE).
5. Look at it: `node dev/preview/build.mjs && node dev/preview/shot.mjs [dir] --only <scene>` (stubbed, no server), or
   load `dist/ext` in Helium.
6. If the screenshots in `docs/screenshots/` show the changed screen, regenerate them.

**New permission**
Add it to `src/manifest.json` and write the reason in `docs/SECURITY.md` (with the invariant it touches). If it is
optional, `--e2e` builds grant it: check that the e2e suite still covers the path where the permission is missing.

**Server API change or a new Vaultwarden quirk**
1. The code goes in `src/transport/*`. Read the JSON with the `ci` helpers (Vaultwarden mixes PascalCase and camelCase).
2. Server-supplied URLs stay on the configured server; `http` only for loopback (invariant 7).
3. Record the quirk in `docs/COMPATIBILITY.md` under the Vaultwarden version it was verified on, and say how
   (e2e, source reading).
4. Add or extend an e2e `step` in the matching group of `tests/e2e/`, then `node tools/verify.mjs e2e --only <group>`.

**Dependency change**
No new dependency without a written reason (CLAUDE.md). Versions are pinned (`rangeStrategy: pin`); Renovate
waits 14 days. npm install scripts are off (`.npmrc`). A new Rust crate must pass `cargo deny`; a new git source
must go in `deny.toml` `allow-git`. A new license goes in `NOTICE` and `docs/LICENSING.md`.

**Upstream bump (sdk-internal, Vaultwarden, toolchain)**
- sdk-internal: Renovate moves the rev in `upstream.lock` and `crates/core-wasm/Cargo.toml` together; CI fails if they
  differ. wasm-bindgen-cli must equal the `wasm-bindgen` version in `upstream.lock`.
- Vaultwarden: `upstream.lock` `version` is the last release reviewed. e2e runs `latest` (supported) and `testing` (main, the next release, which
  development targets; CI runs it daily too). A `testing` failure is a server change to follow before it ships. Read the
  `node tools/sync-upstream.mjs` report and record what changed in `docs/COMPATIBILITY.md`.
- Rust toolchain: `rust-toolchain.toml` (Renovate). Node: `.nvmrc`.

**Container images in workflows**
Write `docker run … image:tag@sha256:<digest>`. Renovate's regex only updates images written that way.

### 3.3 Traps

- The service worker can die between any two awaits: no state in globals except caches you can rebuild; lock state
  lives in `storage.session`.
- `tools/mutate.mjs` finds its targets by exact text. Edit or move one of those lines and its mutant stops matching:
  update the search string in the same change, then run `node tools/mutate.mjs <id>`.
- `dev/preview/stub.ts` hard-codes the version and the request types the preview needs.
- Run Rust and browser checks through `tools/verify.mjs`: a bare `cargo` may be Homebrew's (no wasm target) and a bare
  Playwright launch is not Helium.
- An e2e group that runs alone must not lean on state from a group it does not import: start it with
  `ensureSignedIn()`, or import the group that makes the fixture. Check with `verify e2e --only <group>`.
- Locally the e2e `sso` group is skipped when the mock IdP is down (`up.sh` warns); in CI (`CI=true`) a skip fails.
- `docs/SECURITY.md` and `tests/e2e/inline.ts` are long: search them, read only the part you need.
- The shell is zsh: an unquoted glob such as `--include=*.ts` fails with "no matches found"; quote it or use `rg -g`.
- A screen change in the popup lands a frame later (view transition): code that reads the new screen's DOM right
  after `open()`/`goto()` must run in `ctx.afterRender()`.

## 4. Which proof to run

Every row is a `node tools/verify.mjs …` call; CI runs the same tasks (`ci.yml`: `rust`, `wasm quick ext`, `e2e`, and
the container lint that `lint` runs locally). A push or PR runs only the jobs its files need (`tools/scope.mjs`: docs,
site, brand and non-ci workflows need only the lint; TypeScript skips `rust`; unit tests and smoke tools skip `e2e`); the
nightly run and the dispatched run a release requires run every job. Before a push, `node tools/verify.mjs push` runs
what CI will run for the change, except e2e (`full` runs the standard non-E2E stages). Scoped runs use affected shards on `testing`.
Full runs also test `latest` and run `guards` in a temporary copy. Locally run only the groups the change touches.
Use `verify e2e --only` with those groups. Reserve `--all` for a change spanning every group.
A push or rebase alone needs no local E2E run. Rerun only a flaky group once. Popup-only UI needs no e2e; the inline
menu and save bar (`menu.html`, `bar.html`, and the `popup.css` rules they share) run `--only inline`.

| Changed | Run |
|---|---|
| Security gates | `quick fill` then `guards`. The temporary copy must pass its unit baseline. Each selected mutation must fail the expected test. |
| Release packaging | `build size rebuild` compares unpacked files with the same inputs. |
| TS outside autofill/crypto, docs-adjacent code | `npm run check` |
| `src/ui/popup.css` tokens | `npm run check` (contrast is part of it) |
| `src/autofill/*` | `npm run check`, `verify build fill` |
| `crates/core-wasm` | `verify wasm vectors size`, plus `e2e --only vectors` |
| Passkeys | `npm run check` (`fido2.test.ts`, `vault-race.test.ts`), `e2e --only passkeys` |
| Biometric unlock | `verify biometric` |
| Transport, account, sync, server behavior | `bash dev/vaultwarden/up.sh`, then `verify e2e --only <group>` (login/2FA/unlock: `auth`; sync/save/import/export: `vault`; Send: `send`; SSO: `sso`) |
| Inline menu, save bar, picker | `e2e --only inline` (runs `vault`, `autofill` first) |
| A security check | its unit test + `node tools/mutate.mjs <id>` |
| Anything that grows a bundle | `verify build size` |
| Rust style | `verify fmt clippy` |
| Workflows | `verify lint` (actionlint, zizmor, gitleaks in ci.yml's images); keep `permissions: {}` at the top and per-job least privilege |

Only the `ci` fan-in job is required: a new job must be added to its `needs`. A new check goes into
`tools/verify.mjs` as a task, and ci.yml calls it there, so local and CI runs stay the same.

## 5. Reflecting code in the docs

A change is finished when the docs say what the code does. Update docs in the same commit as the code.

| If you changed… | Update |
|---|---|
| A security property, a trust boundary, a cap, a new guard | `docs/SECURITY.md`: the invariant's text and the file/function it names. A gap you leave goes to "Known gaps". |
| A check listed in `docs/VERIFICATION.md` or `tools/mutate.mjs` | Both, so the mutant still matches and the verdict still holds. |
| A permission | `src/manifest.json` + its reason in `docs/SECURITY.md`. |
| Process model, a new context, storage or lock model, push, aliases | `docs/ARCHITECTURE.md`, the matching section. |
| Server behavior or a quirk | `docs/COMPATIBILITY.md`, under the Vaultwarden version and with how it was verified. |
| A feature the official extension has | `docs/PARITY_REPORT.md` "Still missing" / "Done". |
| Release, signing, update flow | `docs/UPDATES.md` and `.github/workflows/release.yml` comments. |
| Pins, upstream mapping | `upstream.lock`, `upstream-map.yaml`, `docs/UPSTREAM_SYNC.md`. |
| Licenses, third-party code or assets | `NOTICE`, `docs/LICENSING.md`. |
| A command, a script, a tool | The `CLAUDE.md` commands table, `package.json` scripts, the README if users run it. |
| A file's role, a new module | `CLAUDE.md` Layout (one line) and section 2 of this file. |
| User-visible features | `README.md` feature list. |
| Brand, logo, palette | `brand/README.md`, then `node tools/icons.mjs`. |
| Anything a user notices | `CHANGELOG.md` (section 6). |

How to write docs here: plain English, present tense, describe what the code does, not what it used to do. Name the
file and function that enforces a claim. No marketing words. Do not invent claims: if it is not verified, say
"not yet verified" (as `docs/COMPATIBILITY.md` does).

## 6. Commits, changelog, versions, releases

**Commits.** One subject line in the form `Area: what changed, in user terms`, for example
`Passkeys: an abort before the request is registered cancels it` or `CSV export: defuse a formula in the username`.
Areas used so far: `Security`, `Core`, `Parity`, `Docs`, `CI`, `Release`, `README`, a feature name. Docs-only commits need no `[skip ci]`:
CI runs only the lint for them. Commit only when the owner asks; end with the attribution lines the session gives.

**CHANGELOG.md.** Changes go in under the next version, with the headings `### Security`, `### Added`, `### Changed`,
`### Fixed` (in that order, only those that apply). One bullet per change, written for users, naming the visible
effect; mention a new permission or dependency explicitly.

**Version bump** (commit `Version X.Y.Z`): `src/manifest.json`, `package.json`, `package-lock.json` (the root
`version` fields), `dev/preview/stub.ts` (`getManifest`), and the dated `## X.Y.Z — YYYY-MM-DD` section in
`CHANGELOG.md`. A small follow-up to a release may be `X.Y.Z.N`: Chrome orders it after `X.Y.Z`, but npm refuses a
fourth part, so `package.json` and `package-lock.json` stay at `X.Y.Z`.

**Release.** Only when the owner asks. After the `Version X.Y.Z` commit is pushed to `main`:
`bash tools/release.sh X.Y.Z`. It starts a full `ci` run on that commit (every job, whatever the change; a passed
one is reused), stops if it is red, then makes the signed, annotated tag whose message is the version's CHANGELOG
section, checks it with `tools/verify-tag.sh` and pushes it. Run `node tools/verify.mjs full` before pushing the version
commit, so the wait does not end red. Never touch
`CRX_KEY` or the extension id. Details in `docs/UPDATES.md`.

## 7. Never

- Put keys, decrypted items or values in the service worker, the autofill engine, `storage.*` or a log.
- Trust a URL, origin, tab or frame id from a message payload.
- Cast a message instead of parsing it, or let a page-controlled size through without a cap.
- Use `innerHTML`, or render server/page text as markup.
- Lock any way other than `lockNow()`.
- Follow a server-supplied URL off the configured server, or allow `http` other than loopback.
- Rename the server-facing ids (`Bitwarden-Client-*`, `CLIENT_NAME`, `DEVICE_TYPE`).
- Copy code, text or assets from another password manager.
- Install or point anything at Google Chrome.
- Regenerate the CRX signing key.

## Keeping this map true

This file describes the repository; it does not enforce anything. When a change moves a concern, adds a context,
a tool, a script or a doc, update section 2 here and the one-line Layout entry in `CLAUDE.md` in the same commit.
When a recipe was wrong or a trap cost you time, add it here.

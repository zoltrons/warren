# Security verification

## 2026-12-29 passkey Immediate UI, stale reconciliation, and login passkey metadata

- Immediate UI (`uiMode: "immediate"`, with legacy `mediation: "immediate"` fallback) enforces transient user activation
  in both `src/autofill/passkey-page.ts` and the isolated relay (`src/autofill/passkey-relay.ts`), hands calls with
  `allowCredentials` or `AbortSignal` to the browser, and reports `immediateGet: true` in `getClientCapabilities()`.
  `src/autofill/passkey-relay.test.ts` verifies that forged immediate requests without user activation are refused.
- Combined password + passkey selection (`password: true` with Immediate UI) is restricted to top-level / same-origin
  contexts and direct (`isDirect`) login matches (`src/background/passkey-rp.ts:passwordCandidates`), enforcing reprompt
  and `lockEpoch` before returning a `PasswordCredential`. Covered by `src/background/vault-race.test.ts` and the
  `passkeys` E2E group.
- Stale passkey reconciliation (`src/offscreen/passkeys.ts:passkeyStale`, `src/background/passkey-rp.ts:handleStaleSignal`,
  `markStaleCandidates`, `src/background/notices.ts:clearStaleNotices`) flags disowned credentials without deleting or
  hiding them, deprioritizes flagged candidates in the chooser, surfaces a remove/keep banner on the item view, and
  clears notices when `signalAllAcceptedCredentials` re-accepts the credential or the passkey is used/replaced/removed.
  Covered by `src/offscreen/vault.test.ts`, `src/background/vault-race.test.ts`, and the `passkeys` E2E group.
- Login passkey backup eligibility (`BE`) and `credentialId` are stored inside the encrypted `private` record
  (`src/background/private.ts:sanitizeLoginPasskeys`, tested in `src/background/private.test.ts` and
  `src/background/vault-race.test.ts`), shown as Synced / Device-bound in Settings, and used for best-effort
  `PublicKeyCredential.signalUnknownCredential` after removal.

## 2026-12-29 generator animation

- The animation tracks a start time in the generator state. It no longer stores the previous password
  in a separate module variable. On lock, `resetVault` calls `resetGenerator`, which clears the value
  and the timestamp together.
- The Helium preview audit generates the same test password twice and checks that both animations finish.

## 2026-12-20 vault filter memory

- The popup and side panel keep separate search and filter histories in the offscreen worker.
  The worker stores up to 32 views per surface in memory. Lock destroys the worker and clears UI state.
  The extension writes no filter history to browser storage.
- The vault E2E step "filter memory survives reopening the popup and is cleared on lock" checks both
  restoration and removal after unlock. The vault-collab tests cover switching between personal and
  organization views, narrowing to a collection, and combining a read-only collection with another vault.
- `src/ui/vault-scope.test.ts` checks separation of same-named paths in different organizations, parent
  counts for items in multiple collections, and removal of invalid IDs after a sync.

## 2026-12-19 generator strength

- `shared/gen-bits.test.ts` checks the generator's bit count against a brute-force count over every class split
  (121.1 bits for the default 20-character password, 94.6 for the 16-character suggestion), and passphrase bits
  for the built-in and a custom list. Before this change the strength meter rated a 5-word passphrase from a
  100-word list (about 39 bits) "Very strong" (172 bits by pattern guess).
- `shared/wordlists.test.ts` checks that a suggested list is refused unless its SHA-256 is the pinned one, and the
  "Avoid letters outside a–z" fold (accents off, ı → i, other words dropped, folded twins once). The pinned Turkish
  list folds to 2,048 distinct words (checked once by hand against the downloaded file), so it keeps 11 bits a word.

## 2026-12-13 collection and Send access

- The lock reply test in `background/vault-race.test.ts` covers Send saves and deletes. Their replies contain
  all Send links, so a lock must discard them even when the server has already accepted the write.
- `offscreen/vault.test.ts` covers independent delete and restore grants and the legacy fallback.
  `background/vault-race.test.ts` checks that a revoked cipher leaves storage and the worker even if sync fails.
- `shared/send-access.test.ts` checks recipient validation, role exemptions, domain boundaries and overlapping
  organization policies. The Send E2E group checks rejection with mail disabled. Its successful email-restricted
  create, recipient edit and concurrent change use mocked Send endpoints. A text-only edit also stops after a
  recipient change. The file Send step creates a second Send outside the popup and checks the copied link
  by decrypting its file. Delivery of codes is outside this test.

## 2026-12-12 targeted regression pass

Working tree based on `7c3cd08` (0.1.4), Node 24.24.0, Helium 159.0.8154.58,
local Vaultwarden `testing`. The checks below cover selected properties. They do not establish
full coverage or replace independent review.

The local run passed 315 unit tests, type checking, type-aware lint, contrast, build, size,
the DOM smoke suite and the fixed-input rebuild. The auth group passed 17 steps, including
cancellation of a two-step challenge and preserving Never when another window changes settings.
The earlier combined vault and inline run passed 76 steps. During review a rerun timed out
waiting for the blocked site to appear. The inline test now forces a settings refresh while
the URL is being edited and checks the value before submission. A later Create account check
did not observe the popup opening. Its probe now reports browser errors and restores the original
method in a finally block. The final inline run passed 51 steps with none skipped. The cause
of the earlier popup failure was not reproduced.
These runs used the testing image only. The release workflow itself
was linted locally and was not dispatched.

| Rule | Evidence on this tree |
|---|---|
| 2, 5 | `src/offscreen/offscreen.test.ts` checks the sender ID, worker URL, absence of a tab and envelope target, with a positive control. |
| 3 | `tools/smoke-fill.mjs` covers disabled fieldsets, focus-time hiding, cancelled input, rejected passwords on blur, non-destructive `allEmpty` change fills, same-URL `new-password` dynamic watching, hidden `autocomplete="username"` matching, client/async password rejection suppression and a separate form's email at save time. `src/autofill/plan.test.ts` covers login scope, single-form change-password planning, custom fields and suppressed registration and change-password submits. `src/background/change-password.test.ts` covers well-known URL probing and homepage fallback, hidden-username account matching, single-frame targeting, foreign/downgraded form-action refusal, website rules with org policy, dynamic triggers and duplicate-attempt serialization. |
| 4 | `tests/e2e/inline.ts` checks a fresh menu URL on reopening and a combined email step beside a separate login form. It also unlocks from the menu, checks both fields are still empty and selects an account to fill them. `src/background/inline-auth.test.ts` covers a pending fill from an earlier gesture. |
| 3, 4 | `src/background/inline-auth.test.ts` checks that opening a menu generates nothing and that login and suspicious-action forms omit one-click generation. `tests/e2e/inline.ts` checks both registration password fields, the unchanged email, explicit saving and a subsequent sign-in fill. |
| 3, 4 | `src/autofill/plan.test.ts` checks code-only plans and rejects mixed cells. `src/background/fill-race.test.ts` verifies that no write reaches a shorter challenge or a replacement login. `tests/e2e/inline.ts` selects a matching TOTP account from a middle cell and compares the complete result with the fixture code. |
| 3, 4 | `tools/smoke-fill.mjs` runs the production click guard in an iframe. An immediate click is blocked, a visible click succeeds, opacity zero blocks it, and restoring visibility lets it work again after the delay. Parent-driven movement and all possible overlays remain outside this check. |
| 6, 8 | `src/background/account.test.ts` checks persistent PIN rejection, session PIN setup, token cleanup across accounts, a failed preference write and an unsolicited token. `tests/e2e/auth.ts` checks remembered-device login, opting out and the next two-step login. |
| 8b | `src/background/vault-race.test.ts` checks delayed parallel and queued reads across a lock and preserves the outcome of a completed write. Item and TOTP reads stop at a protected summary. `src/ui/dom.test.ts` checks a passive retry after a lock during the first popup snapshot. |
| Data integrity | The vault and inline E2E groups passed 76 steps including independent decryption, stale edits, password history, attachment round trips, re-prompt and lock during a slow request. |
| Release | `rebuild` compares unpacked extension files with fixed inputs. See `UPDATES.md` for its limits. |

After `quick` and `fill`, run `node tools/verify.mjs guards`. It copies sources into a temporary directory,
requires a clean unit baseline there and runs `node tools/mutate.mjs --named`: every mutation that names its
expected test, so a new one joins without another list to edit. On this pass all nine triggered only their
expected regression. CI runs them on scheduled and dispatched builds.

| Mutation | Expected test |
|---|---|
| `storage-pin`, `storage-token`, `storage-forget` | limited sign-in storage clears every remembered login and rejects persistent PINs |
| `queued-lock` | a lock cancels queued reads before the handler starts |
| `reply-lock` | a lock suppresses delayed read replies but preserves committed write outcomes |
| `item-confirm` | item and TOTP reads stop at the summary until confirmation |
| `offscreen-sender` | offscreen accepts only the background worker and the correct envelope |
| `origin-collect` | a frame on another origin is refused |
| `origin-execute` | a write for another origin is refused, even with a plan made in this frame |

### Next verification targets

For rules 1 and 7 use `inline-auth.test.ts`, `url.test.ts` and `http.test.ts`. For 6a and 7a use
`private.test.ts`, `seal.test.ts`, `kdf.test.ts` and `account.test.ts`. Use device approval and
emergency flows for 8c and 8d; for 8e `outbox.test.ts`, the offline test in `vault-race.test.ts` and the logout test in `account.test.ts`. For the
device key (Known gaps, `cookies`) use `device-key.test.ts` (sealing, purpose binding, loss, the single `chrome.cookies`
caller) and the PIN-only device-key test in `account.test.ts`. Review 9 through 10b with Rust vectors and malformed-item cases.
For 11 through 11d use `fido2.test.ts` (PRF), `vault.test.ts` (site signals), `vault-race.test.ts` and the
passkeys group. Revisit
12 through 15 with DOM, clipboard, frame teardown and hidden-password tests. These are starting
points for further verification. Record the precise test and revision before marking a rule verified.

### Dependency exceptions

Review `deny.toml` at the next SDK update or by 2027-01-31, whichever comes first.
For RUSTSEC-2023-0071, check the locked RSA version, upstream fix status and private-operation
call sites. For RUSTSEC-2026-0543, check whether the SDK still includes chrono and review its use.
Remove each exception when its dependency is gone or the advisory no longer applies. Record the
review evidence and next date for any exception that remains. No upstream fix is assumed here.

## Historical verification of SECURITY.md invariants

Date: 2026-11-07, against `e60272b` (0.0.12). Node 26.13.0, Helium for `test:fill`. Scope: invariants 1, 2, 3 (origin
re-check only), 4, 7a, 8b and 11 (`checkRpId` only). The pass itself changed only tests. The fix for F1 came after it (see F1).

Method, per claim: find the code, find the test, then **mutate** the check (remove or invert it), run the suite
(`npm test`, or `npm run test:fill` for page code) and restore the file. A mutation that leaves every test green means
nothing would notice if the check were lost. For each such gap a test was written, and the mutation run again to show
that the new test fails on the mutant and passes on the real code. The runner is `tools/mutate.mjs`: it does a textual replace, runs the suite and restores the file.
`node tools/mutate.mjs` runs every mutation in this report, and `node tools/mutate.mjs <id>...` runs only the ones
named. This historical pass counted a timeout as KILLED. The current runner reports an inconclusive failure instead.

Verdicts: **VERIFIED** = in the code, a test catches its removal, and no bypass was found. **PARTIAL** = in the code,
but a gap remains (a bypass, or a check whose removal no test notices). **UNPROTECTED** = no test notices its removal.
**NOT IN CODE** = the document claims it but the code does not do it.

## Results

| Invariant | Location | Existing test | Mutation result | Verdict |
|---|---|---|---|---|
| 7a fixed minimum ("Anything below OWASP's Password Storage minimums … is refused outright, also on a first login") | `src/background/kdf.ts:18-21` (`PBKDF2_MIN`, `ARGON2_MIN`, `tooWeak`), `src/background/account.ts:77` | `account.test.ts` "a server that lowers the KDF gets no password hash"; `kdf.test.ts` | `kdf-floorMin`, `kdf-pbkdf2Min`: KILLED | VERIFIED |
| 7a per-account floor ("the strongest KDF an account was seen with on this browser is kept per SHA-256 of `kdf\|<server>\|<email>` (also after logout), and a weaker one is refused unless it is still a safe setting") | `account.ts:82-86` (`rememberKey`, `kdfDowngrade`, `raiseFloor`); `kdf.ts:31-34` | before: only the pure `kdf.test.ts`. **Added:** `account.test.ts` "KDF floor: a server that lowers it below what this account used here gets no hash, also after a logout" | before: `kdf-downgrade`, `kdf-noPersist` SURVIVED. After: both KILLED | PARTIAL at `e60272b` (F1); VERIFIED after the F1 fix |
| 7a token response ("It chooses the account's KDF (prelogin and token response) … Every KDF from the server passes `guardKdf`") | `account.ts:121` (password, device and 2FA logins via `completeLogin`), `account.ts:790` (SSO), `account.ts:188` (prelogin) | before: none. **Added:** "KDF floor: a token response that lowers the KDF stores no account", "KDF floor: an SSO login whose server lowers the KDF stores no account" | before: `kdf-tokenUnguarded`, `kdf-ssoUnguarded` SURVIVED. After: both KILLED | VERIFIED |
| 7a stored account ("before a hash made with it is sent", re-prompt) | `account.ts:544` | "an account stored with a too weak KDF sends no hash to confirm the master password" | `kdf-reverifyMin`: KILLED | VERIFIED |
| 4 frame secret (the worker requires the current menu nonce or save bar token) | `src/background/inline.ts:220` (menu nonce), `inline.ts:197` (bar token) | before: only the parser test "frame requests: inline actions need the nonce…" (shape, not value). **Added:** `src/background/inline-auth.test.ts` "frame secret: …" ×2 | before: `frame-nonce`, `frame-barToken` SURVIVED. After: both KILLED | VERIFIED |
| 4 `guardClicks` ("A click counts only after the frame has been really visible for 300 ms, and the wait starts again whenever the menu moves") | `src/ui/dom.ts:49-71`; called by `src/ui/menu.ts:68`, `src/ui/bar.ts:10`; move signal `src/autofill/content.ts:51` | before: none. **Added:** `src/ui/dom.test.ts` (4 tests, with a stubbed IntersectionObserver v2) | before: `clicks-300to0`, `clicks-ignoreVisible`, `clicks-moveNoReset` SURVIVED. After: all KILLED | **PARTIAL**: "whenever the menu moves" is narrower than stated (F2, not reproduced in a browser) |
| 8b `lockNow` ("`lockNow` bumps `lockEpoch` first") | `src/background/lock.ts:58` | before: none. **Added:** `fill-race.test.ts` "a lock counts from its first tick…" | before: `epoch-lockFirst` (bump moved after one `await`) SURVIVED. After: KILLED | VERIFIED |
| 8b `assertEpoch` / `checkEpoch` ("checks it synchronously right before each write or send") | `lock.ts:46-48`, `account.ts:111-115` | `account.test.ts` races; `fill-race.test.ts` | `epoch-assertNoop`, `epoch-checkNoop`: KILLED | VERIFIED |
| 8b `ownerEpoch` ("a refresh, the push hub and an SSO callback check it before they send or store") | `lock.ts:51-53` (`assertOwner`) | "a refresh answer for an account that was replaced meanwhile is dropped", "a server and a token are only handed out together…" | `epoch-ownerNoop`: KILLED | VERIFIED |
| 8b per call site: login/unlock, re-prompt grant, fill, save bar, `putCipher` | `account.ts:364`, `account.ts:559`, `src/background/engine.ts:125`, `inline.ts:140`, `inline.ts:170`, `src/background/vault.ts:174` | account / fill-race / vault-race tests. **Added:** `inline-auth.test.ts` "epoch: a lock while a submitted login is matched…" | `epoch-afterUnlock`, `epoch-reprompt`, `epoch-engineGuard`, `epoch-saveBar`, `epoch-vaultPut`: KILLED. `epoch-loginSubmitted` SURVIVED before the added test, KILLED after | VERIFIED |
| 8b popup render ("a change a newer render overtook is dropped") | `src/ui/popup.ts` (`render`, `renderSeq`) | **Added:** `dev/preview/shot.mjs` "lock during a screen change"; `src/ui/motion.test.ts` (locks never animate) | `render-staleSwap`: KILLED (the item view lands over the lock screen without the check) | VERIFIED |
| 8b per call site: field picker, passkey save, vault cache write ("every … field picker, passkey save and vault cache write takes the epoch…") | `src/background/picker.ts:43`, `picker.ts:56`, `src/background/passkey.ts:355`, `vault.ts:68` (`commit`), `vault.ts:55` (`load`) | before: none. **Added:** `src/background/picker-race.test.ts` ×2; `vault-race.test.ts` "a sync a lock overtook while the server answered writes no cache", "a vault load a lock overtook never reaches the new worker", "a passkey a lock overtook while the worker made it is never saved" | before: `epoch-pickerStart`, `epoch-pickerFinish`, `epoch-passkeySave`, `epoch-vaultCommit`, `epoch-vaultLoad` SURVIVED. After: all KILLED | VERIFIED |
| 10a equivalent domains ("a login matched only through an equivalent domain … never" fills automatically; public suffixes never join a group) | `src/offscreen/vault.ts` (`loginMatch`, `equivOnly`), `src/autofill/match.ts` (`buildEquivMap`) | **Added:** `src/offscreen/vault.test.ts` "a login matched only through an equivalent domain is flagged, and a regex hit does not clear the flag"; `match.test.ts` "equivalent domains match under Domain strategy only…" | `equiv-onlyFlag`, `equiv-publicSuffix`: KILLED | VERIFIED |
| 1 page/frame sender ("`handlePage`/`handleFrame` derive the URL from `sender.url` and the tab and frame from `sender.tab`/`sender.frameId`") | `inline.ts:82-84`, `inline.ts:93`; router `src/background/index.ts:385-413` (tabId from `sender.tab`) | before: none. **Added:** `inline-auth.test.ts` "sender: the inline menu belongs to the frame the browser reports, not to the page's claim or the tab" | before: `sender-frameUrlFromTab` (URL taken from `sender.tab` instead of the frame) SURVIVED. After: KILLED | VERIFIED |
| 1 passkey port ("The passkey port uses `port.sender.origin`") | `src/background/passkey.ts:79-84` | before: none for the refusal path. **Added:** `vault-race.test.ts` "passkeys: only our content script in a web page's top frame gets a port served" | before: `sender-passkeyAnyFrame` (drop `frameId !== 0`) SURVIVED. After: KILLED | VERIFIED |
| 2 `parseRequest` ("Unknown types are refused") | `src/shared/messages.ts:298-302` | "popup requests: unknown types, and new organization items without a collection, are refused" | `parse-unknownPopup`: KILLED | VERIFIED |
| 2 `parsePageRequest` / `parseFrameRequest` | `messages.ts:851-860` (`parseBy`, `Object.hasOwn`) | before: shape tests only. **Added:** `messages.test.ts` "page and frame requests: unknown types are refused, also inherited names" (`toString`, `__proto__`, `constructor`) | before: `parse-unknownPage` SURVIVED. After: KILLED | VERIFIED |
| 2 size caps ("form values, challenges, credential-id lists … capped at the boundary") | `messages.ts:602-610` (challenge 64 KiB, 64 ids), `messages.ts:730` (`pageString`) | "passkey calls: page-supplied options are bounded", "inlineFocus carries bounded page details", "page requests: a submitted login is size-capped" | `parse-credIds64`, `parse-challengeCap`, `parse-pageString`: KILLED | VERIFIED |
| 2 `parsePasskeyCall` | `messages.ts:714-722` | "passkey calls: page-supplied options are bounded" | covered by `parse-credIds64`, `parse-challengeCap` | VERIFIED |
| 3 origin re-check on collect ("`page.js` re-checks `location.origin` … when it collects") | `src/autofill/page.ts:45` | `tools/smoke-fill.mjs` "a frame on another origin is refused" | `origin-collect`: KILLED (`test:fill`) | VERIFIED |
| 3 origin re-check on write ("… and when it writes") | `src/autofill/executor/fill.ts:105` | before: none (every smoke `execute` passed `location.origin`). **Added:** smoke scenario "a write for another origin is refused, even with a plan made in this frame" | before: `origin-execute` SURVIVED. After: KILLED (`test:fill`, 53 scenarios) | VERIFIED |
| 11 `checkRpId` ("the origin's host or a registrable parent, on a secure origin, and never a public suffix — including when the page's own host *is* the public suffix") | `src/offscreen/fido2.ts:25-38` | `fido2.test.ts` "passkey RP ID: …" ×2. **Added:** `evilexample.com` vs `example.com` | `rp-noSuffix`, `rp-noSecure`, `rp-noLabelled`: KILLED. `rp-noDot` (`endsWith(id)` without the dot) SURVIVED before the added case, KILLED after | VERIFIED |
| 11 `checkRpId` is applied by the worker ops | `src/offscreen/vault.ts:497-500`, `vault.ts:513`, `vault.ts:533`, `vault.ts:547` | before: none. **Added:** `vault.test.ts` "passkeys: the worker checks the RP ID against the origin before it signs or creates" | before: `rp-assertUnchecked`, `rp-createUnchecked` SURVIVED. After: both KILLED. `passkeyCandidates` is not covered (it needs a loaded vault) | VERIFIED (assert/create), candidates untested |

Final state: `npm run check` passes (typecheck, 136/136 tests), `npm run test:fill` passes 53/53.

## Findings

### F1: the KDF floor key was not normalized on SSO (invariant 7a), FIXED

`login()` lowercases and trims the email before `guardKdf` (`account.ts:184`). `finishSso` passes the email claim of the
server-issued token as it is (`account.ts:787`, `jwtClaim`). The floor key is `SHA-256(kdf|<server>|<email>)`
(`account.ts:54-56`), so `Floor@b.test` gets a different floor from `floor@b.test`. The master-key salt is the
same, because bitwarden-crypto lowercases it (`crates/bitwarden-crypto/src/keys/kdf.rs:97` at `d7ab996`:
`email.trim().to_lowercase()`). A hostile server can therefore have an account with an Argon2id 64 MiB x 3 floor
accept and store Argon2id 19 MiB x 2. That is above the fixed minimum and below the floor.

Evidence before the fix: the test in `src/background/account.test.ts`, then marked `todo` ("KDF floor: kept per account whatever case the server
writes the email in"):

```
$ node --test --experimental-strip-types src/background/account.test.ts
⚠ KDF floor: kept per account whatever case the server writes the email in # docs/VERIFICATION.md: …
  AssertionError [ERR_ASSERTION]: an Argon2id 19 MiB x 2 KDF was stored for an account seen with 64 MiB x 3
  + { email: 'Floor@b.test', kdf: { iterations: 2, memory: 19, parallelism: 4, type: 1 }, … }
```

Control: the same test with `floor@b.test` passes (the floor refuses it).

Fix: `finishSso` trims and lowercases the claim like `login()` does (`account.ts:787-788`). The test is now a regular
test, and it uses `" Floor@b.test"`, with a leading space and a capital. It fails with the old line and passes with
the new one.

Limits of the finding: an SSO login sends no master-password hash. The weaker KDF is only stored in `account.kdf`,
and a later hash with it would come from `verifyMasterPassword` (`account.ts:546`), which runs only after an unlock.
The unlock derives with the stored (wrong) KDF and should fail to decrypt the real user key. No path that sends a
hash was found, but none was ruled out by a test either. The window only exists for Argon2id between 19 MiB x 2 and
64 MiB x 3: for PBKDF2 the minimum (600 000) is also the safe setting, so the floor adds nothing there. This is by
design and documented, but worth knowing.

After the fix, an account that only ever used SSO, on a server that writes its email with capitals, had its floor
stored under the mixed-case hash. Its first SSO login after the update finds no floor, so only the fixed minimum
applies, and that login stores the floor under the new key. That one login sends no password hash, so nothing leaks.
No migration was added for it.

### F2: guardClicks restarts only on moves made by content.js (invariant 4), FIXED 2026-12-24

The 300 ms wait restarts on any `message` event in the frame (`dom.ts:59-61`). The only sender is `place()` in
`content.ts:51`, and only when it changes `top`/`left` itself. A page that moves the menu some other way, for
example by translating or scrolling an ancestor of the host, sends no message. IntersectionObserver v2 counts a 2D
translation as visible (W3C IntersectionObserver v2: only transforms other than 2D translation or proportional
upscaling make a target not visible). So "the wait starts again whenever the menu moves" holds for moves by Warren,
not for every move. This was **not reproduced in a browser**. The evidence is the code above. The impact is limited:
the fill still goes only to the frame and site that opened the menu. Not changed in code: the frame cannot see its
own position in the parent, and polling the host position from `content.js` costs more than the risk is worth.
SECURITY.md invariant 4 now states the narrower claim.

Fixed: `mountOverlay` (`src/autofill/inline-trigger.ts`) closes the menu or bar on any change the page makes to its host,
and the frame shows only in the top layer, where no ancestor moves it. Proof: the scenario "a menu the page restyles or
takes out of the top layer closes or stops showing" in `tools/smoke-fill.mjs`.

## Bypass attempts that failed (the claim held)

- Prelogin with PBKDF2 5000: refused before `prepareKey` (existing test).
- A token response with a lower KDF than prelogin: refused, no account stored (added tests, password and SSO).
- Floor reset on a second login: the floor survives `logout()` (`account.ts:628` does not remove `kdfFloors`, and no
  `storage.local.clear` exists in `src/`). Covered by the added test.
- Device login (`account.ts:443`) passes the prelogin KDF to `passwordLogin` without `guardKdf`. It sends the access
  code, not a password hash, and `completeLogin` guards the token's KDF before anything is stored. No bypass.
- A lock between awaits: with `lockNow` called mid-login, mid-unlock, mid-re-prompt, mid-fill, mid-save-bar and
  mid-`loginSubmitted`, the existing and added tests show no unlock, grant, value or pending save survives.
  `updateSession` is serialized (`store.ts:174-184`), so a late `unlocked: true` cannot land after the lock's `false`.
- Page claims: `details.origin` in `inlineFocus` is ignored, and the context takes `sender.url` (added test).
  Popup `fill` / `readPageLogin` carry `tabId`/`origin` in the payload, but `fillShownTab` (`autofill.ts:147-150`)
  only uses them to refuse a changed tab. The decision is made on `chrome.tabs.get`.
- Message type `__proto__` / `toString` / `constructor`: refused by `Object.hasOwn` (added test).
- RP ID `example.com` on `evilexample.com`: refused (added case).

## Claimed in the document but not in the code

- **7a** "a weaker one is refused … per SHA-256 of `kdf|<server>|<email>`": true for password login, but on SSO the
  email was not normalized, so the same account could have two floors (F1, fixed).
- **4** "the wait starts again whenever the menu moves": only moves made by `content.ts` `place()` restart it (F2).
  The wording in SECURITY.md is now narrowed to match.
- Nothing in scope was found to be entirely missing (no NOT IN CODE).

## Invariants left untested in the historical pass

- **8b** the remaining call sites that were not mutated one by one: `sync`'s other `commit`, `thenSync`, attachments,
  import/export and the clipboard (`vault.ts:193-388`), and `autofill.ts:48`, `autofill.ts:101`, `autofill.ts:136`.
  Their checks exist, but no test was confirmed to fail without each one.
- **11** `passkeyCandidates` calls `checkRp` (`vault.ts:513`), but testing it needs a loaded vault.
- **4** the real IntersectionObserver v2 behaviour (covering, opacity, transforms) is not exercised in a browser.
  `dom.test.ts` stubs the observer and tests only `guardClicks`' own logic.
- Out of this pass's scope and not checked: 5, 6, 6a, 7, 8, 8c, 9, 10, 10a, 11a, 12, 13, 14, and invariant 3's
  matching, "Fill anyway" and visibility rules.

## Tests added

`src/ui/dom.test.ts`, `src/background/inline-auth.test.ts` and `src/background/picker-race.test.ts` (new), plus cases in `src/background/account.test.ts`,
`fill-race.test.ts`, `vault-race.test.ts`, `src/shared/messages.test.ts`, `src/offscreen/fido2.test.ts`,
`src/offscreen/vault.test.ts` and `tools/smoke-fill.mjs`.

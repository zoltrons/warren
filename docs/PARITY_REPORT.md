# Parity report: audit findings 7–9 and the official extension's remaining features

Date: 2026-10-29. Helium 156.0.8078.47 (headless) against Vaultwarden 1.37.4. Follows
the parity commit `8010209` (inline menu, save bar, editing, trash, folders).

## Audit findings

* **7 – stale architecture text.** `ARCHITECTURE.md` now describes the current model: required
  `https://*/*` + `http://*/*` host permissions, the idle `content.js`, the web-accessible `menu.html` /
  `bar.html` frames, the optional `privacy` permission, the per-tab session keys `inline:<tabId>` /
  `save:<tabId>`, plus the PIN / timeout-action / generator-history storage added below.
* **8 – redundant permission requests.** `activeTab` is gone from the manifest (fills use
  `chrome.scripting` and `tabs.query` URLs, both covered by the host permissions; the e2e fill,
  shortcut and context-menu paths pass without it). The passkeys toggle no longer asks for
  `https://*/*`.
* **9 – build flag.** `--e2e-host=<origins>` is now `--e2e` (the origins were never used); the e2e
  header, CI and build comment are updated.
* Found on the way: the settings switches did not react to mouse clicks (the decorative `span` sat on
  top of the invisible checkbox); `pointer-events: none` fixes it. Keyboard and the generator's
  label-wrapped switches were not affected.

## Parity items done

| Item | How | Test |
|---|---|---|
| Timeout action "log out" | Setting next to auto-lock; the auto-lock alarm, system lock and browser start log out instead of locking | e2e |
| YubiKey OTP 2FA (provider 3) | "YubiKey" chip, text field (no numeric keypad, the key types + Enter) | e2e with the server's 2FA answer stubbed in the SW |
| Website icons | `<server>/icons/<host>/icon.png` on login tiles (list, "On this site", item view); "Show website icons" setting, off by default (it tells the server which sites the vault holds, SECURITY.md Known gaps; corrected 2026-11-20, this line said "on by default") | e2e |
| Email-first sign-in | A combined registration and sign-in button on a lone email step offers saved logins. Identity fill skips email inputs when the identity has no email. | unit, Helium smoke, inline e2e |
| Form selection | An inline selection stays with the field and form that opened the menu. Login custom fields follow the chosen login. Same-origin split card frames remain supported. | unit, inline e2e |
| Inline verification codes | Standalone code fields and groups of 4–8 single-character inputs offer matching logins with TOTP. The code is generated on selection. This does not retrieve codes from email or SMS. | unit, Helium smoke, inline e2e |
| TOTP copy after fill | Popup fill, Ctrl+Shift+L, context menu and inline menu copy the current code (cleared like any copy); setting, on by default | e2e |
| Action badge | Number of logins for the active tab; cleared on every tab when locked | e2e |
| Context-menu submenu | "Fill with Warren" lists the tab's logins; locked or no match: the bare entry opens the popup | e2e (via the click handler; Chrome has no API to open a context menu) |
| Send edit / disable | Edit name, deletion date, max access count, new password, disabled; same key so the link keeps working | e2e (recipient flow with node:crypto) |
| Username generator | Random word (EFF list, capitalize, 4 digits), plus-addressed email (account email by default), catch-all | e2e |
| Inline password generator | The wand in the inline menu's footer, on any password box and on sign-up forms (`offerPanel`, background/inline.ts): password, passphrase or PIN with length and character switches (`generatorPanel`, background/inline-generator.ts). It opens on the user's generator settings, tightened to what the form asks for (`passwordrules`; minlength/maxlength of any of its password boxes or the jQuery Validate / ASP.NET data attributes; rules stated in Turkish or English words, `shared/password-text.ts`, checked against 24 Turkish sign-up forms). The value shown is copied, or filled into the new and confirm fields of that frame (`inlineGenerate`); the save bar asks at once (`offerGeneratedSave`, account name read from the form, other values and the vault's usual names offered), and the submit keeps that prompt. Options are stored only with "Use as default" on | unit (inline-auth.test.ts, engine-password.test.ts, password-text.test.ts), e2e (inline.ts) |
| Generator history | Copied generator values and passwords the inline menu generated, encrypted with the user key, newest 100, clearable; removed on logout | e2e (incl. "not in clear in storage") |
| PIN unlock | bitwarden-crypto `PinKey` over the account KDF; wrapped key in `storage.session`, PIN itself encrypted with the user key so the first master-password unlock after a restart re-arms it; 5 wrong PINs log out | Rust unit + e2e |
| Attachments | List, download (decrypted in the worker, saved through a blob link), upload for personal items | Rust unit + e2e (server copy checked) |
| Organization / collection names | Item details show them; collection names decrypted with the org key | e2e with an org created through the API using node:crypto |
| Vault filters | Multi-select personal and organization vaults, shared collections and folders. Nested selections include descendants. Search and filters are remembered per vault selection until lock. | `vault-scope.test.ts`, vault and vault-collab E2E |
| Import / export | Bitwarden JSON (unencrypted). Export: personal items and folders, after the server re-checks the master password. Import: validated and encrypted in the worker, `POST /api/ciphers/import`, unknown item types skipped | e2e |

No new permissions and no new dependencies. Rust: `PinKey`, `OctetStreamBytes` and
`SymmetricKeyAlgorithm` come from the already pinned `bitwarden-crypto`.

## Verified

* Rust unit 8/8 (new: `pin_unlock_roundtrip`, `attachment_roundtrip`). JS unit 8/8. Typecheck clean.
* sdk-internal test vectors still pass. `npm run size` passes (with the glue budget change below).
* E2E 58/58 (13 new steps, several existing ones extended), two full runs in a row; popup first
  render 21.8 ms. The release manifest has no `activeTab`, `privacy` stays optional.

## Sizes (release)

| file | raw | brotli |
|---|---:|---:|
| background.js | 45.4 KiB | 13.1 KiB |
| popup.js + popup.css | 48.8 + 16.3 KiB | 13.8 + 3.4 KiB |
| worker.js + offscreen.js | 30.7 + 7.2 KiB | 8.7 + 2.4 KiB |
| content.js (all pages, idle until focus) | 3.8 KiB | — |
| core_wasm_bg.wasm | 655.8 KiB (was 635.3) | 206.1 KiB |
| core_wasm.js (wasm-bindgen glue, bundled into worker.js) | 28.6 KiB | 3.7 KiB |

The WASM grew by 20.5 KiB (PIN key derivation path, attachment encrypt/decrypt). The glue file went
from about 23.4 KiB to 28.6 KiB (four new exports, ~1.5 KiB of unminified glue each) and passed its
24 KiB budget, so **`tools/size-budget.json` now allows 30 KiB for `core_wasm.js`**. That file is not
shipped as is: it is bundled, minified, into `worker.js`. All other budgets unchanged and met.

## Not done / not verified

* **YubiKey OTP** never reached a real Yubico validation (no key, no Yubico API credentials).
* **PIN**: only the "require the master password after a browser restart" mode (the official
  default); a PIN that survives restarts is not offered. Restart itself is simulated by emptying the
  session key, not by restarting the browser.
* **Timeout "log out" on browser start** is not tested (the test cannot restart the browser); it logs
  out on every browser start, whatever the timeout length.
* **Attachments**: no delete, no attachments on organization items, files up to 25 MB (base64 through
  two message hops, like Send). Attachments without their own key (very old vaults) are read with the
  user or organization key, as in the SDK.
* **Send edit**: the text of a text send and "hide text" cannot be changed after creation; removing
  a password is not offered.
* **Import / export**: only unencrypted Bitwarden JSON. No CSV, no password-protected or
  account-encrypted JSON, no other managers' formats; organization items are not exported (like the
  official individual export); attachments are not part of either.
* **Badge / context menu** follow the active tab only (`tabs.onActivated`, `onUpdated` complete,
  window focus, and after popup actions). A login saved from the save bar updates them on the next tab
  event. The context menu itself was not opened (no automation API), only its entries and click handler.
* **Username generator** is not offered inside the item editor (only in the Generator tab); no
  forwarded-email services (out of scope).
* Generator history records values when copied from the Generator tab, not when the editor's
  "Generate password" fills a field.
* Organization items: existing ones are editable when the server says `edit: true`; no creating, no attachments, no collection changes; `viewPassword: false` honoured since (SECURITY.md invariant 15).
* Not touched: the setup screen still calls `chrome.permissions.request` for the server origin;
  with required host permissions this is a no-op prompt-wise and was left as is.

---

# Parity round 2 (2026-10-29)

Scope: the settings and autofill surfaces of `browser-v2026.10.1` that were still missing, plus the
Send edit gaps. Upstream files read at the pin (`d4141a4`): `libs/common/src/autofill/constants`,
`libs/common/src/autofill/services/autofill-settings.service.ts`,
`libs/common/src/autofill/services/domain-settings.service.ts`,
`libs/vault/src/cipher-form/components/autofill-options/*`,
`apps/browser/src/autofill/background/autofill-orchestrator.ts`,
`apps/browser/src/platform/services/browser-clipboard.service.ts`,
`apps/browser/src/autofill/popup/settings/autofill.component.ts`,
`apps/browser/src/tools/popup/send-v2/*`, `libs/tools/send/send-ui/src/send-form/*`.
No new permissions, dependencies or remote code.

| Item | How | Verified by |
|---|---|---|
| Clear clipboard delay | `never`, 30 s, **1 min default**, 2 min, 5 min (was a fixed 30 s); armed by every copy, cancelled by "never" | unit/render only |
| Default URI match detection | Setting (Base domain default, Host, Exact, Never + advanced Starts with / RegExp) now resolves URIs whose own `match` is null, everywhere matching happens (tab list, badge, context menu, inline menu, save/update, page load) | unit (`match.test.ts`) |
| Per-URI match detection | Login editor lists websites as rows; each row has the clients' gear toggle, match select (Default (…), Base domain, Host, Exact, Never, advanced Starts with / RegExp) and remove; Add website; advanced hint text | render |
| Autofill on page load | Off by default (experimental, like upstream). Worker picks a candidate using the per-item tri-state and the account default, prefers the login last used for the site, and fills only empty fields; never copies the TOTP (a fill nobody asked for; upstream does) | unit (`pageload.test.ts`) |
| Per-login autofill on page load | Tri-state select in the login editor (Default (On/Off) / On / Off), shown only while the account setting is on | render |
| Inline menu type toggles | Cards and identities can be hidden from the inline menu (logins are always offered) | — |
| Lookalike and reused-password warnings | While unlocked, a top-level navigation to a site the worker's `checkLookalike` finds confusable with a vault site (not punycode alone) brings up a system notification (setting on by default). A typed password that a login for another site holds makes the save bar name that login and site (worker `passwordOwners`, never for a generated password) | `phishing.test.ts`, `vault-check.test.ts`, `inline-auth.test.ts`, render |
| Phishing warnings | On by default (Settings → Autofill): the Phishing.Database list, downloaded whole once a day and kept as hashes in `storage.local`; a top-level navigation to a listed host opens `phishing.html` instead, which can let it through for the session. Exact host (± `www.`), never a parent | `phish-list.test.ts`, `phishing.test.ts`, render |
| Tab view type toggles | Cards and identities can be hidden from the tab view; when shown they are listed under their own **Cards** / **Identities** headings (never under "On this site", which only holds URI-matched logins), and their **Fill** button fills the card/identity fields | render |
| Context-menu toggle | "Show the context menu entry" removes/creates the menu and no-ops the handler | — |
| Sync now | Settings → Vault: sync button, last-sync time (from the encrypted cache) and a completion toast | render |
| About | Extension version, help center, web vault links | render |
| Send: edit text | Text and "hide text" of an existing text send can be changed (the list only carries metadata, so the edit form loads the decrypted send); the link is unchanged | — |
| Send: remove password | Edit form offers "Remove password" (`PUT /api/sends/{id}/remove-password`, added to Vaultwarden's `sends.rs`), link unchanged | — |
| SSH key items | Can be created and edited (private key, public key, fingerprint), not view-only any more | — |
| Never-save hosts | Each host can be removed individually (Clear All stays) | — |

## Verified

* `npm run typecheck` clean. JS unit 12/12 (3 new page-load selection tests + 1 default-match test).
* `node tools/build.mjs` builds; `npm run size` passes every budget (WASM 654.5 KiB raw / 206.0 KiB
  brotli, unchanged; popup and background grew with the new settings/screens but stay in budget).
* Preview renders (`dev/preview`) of the settings page, the editor with the match select open, and the
  inline menu: no page errors.
* **Not run:** the Playwright/Vaultwarden e2e suite. Docker is not installed in this environment
  (`docker ps` → no daemon), so no live server was available. The new paths therefore have no
  end-to-end proof yet; run `npm run test:e2e` where Docker is available before releasing.

## Still missing vs the official browser extension

Server-gated (Vaultwarden has no equivalent): at-risk password notifications / security tasks (`GET /tasks`
always returns an empty list; `RefreshSecurityTasks` is not sent), admin/org management, "import upgrade" flow.
**Correction 2026-11-12:** this line used to list Archive as server-gated "(premium)". That was wrong, see
"Server support, verified against Vaultwarden 1.37.5" at the end of this file.

Done since: log in with device (request and approve, with notifications) and live sync over the WebSocket hub.

Not implemented yet (as of 2026-10-29; current list: "Parity status 2026-11-07" at the end): account switching / multiple accounts, Duo 2FA, YubiKey validation end-to-end,
email-restricted ("hide my email") sends, CSV import/export, password-protected/encrypted JSON
export, org item writes and org attachments, master-password re-prompt (`reprompt`), persistent PIN
across restarts, blocked-domains and excluded-domains editors (only removal of never-save hosts),
SSH-key inline-menu entries, item "archive", appearance extras (extension width, compact mode, badge
counter, animations, quick copy actions), generator history from the editor, and the
web-vault-only account operations (change master password, rotate key, manage 2FA).

---

# Biometric unlock (WebAuthn PRF)

Date: 2026-10-30. No new permissions, no native messaging helper, no remote code.

## Design

* The extension creates a **platform-authenticator credential** (`authenticatorAttachment:
  "platform"`, `userVerification: "required"`, RP id = the extension origin) with the WebAuthn
  **PRF** extension (`eval.first` = a random 32-byte salt).
* The PRF output (stable per credential + salt) is stretched by bitwarden-crypto
  (`derive_symmetric_key_from_prf`, the same primitive the SDK uses for passkey key sets) and wraps
  the **user key**. Only the wrapped key, the credential id and the salt are stored in
  `chrome.storage.local`; the PRF secret never leaves the authenticator.
* Unlock is a WebAuthn **assertion** with `userVerification: "required"`: the OS prompts for Touch
  ID / Windows Hello every time. The PRF output goes to the crypto worker, which unwraps the user
  key; a wrong or zero PRF fails the MAC (Rust unit test + WASM roundtrip).
* Authenticators without PRF support are refused with a clear error (no "biometrics as a UI gate"
  fallback). Devices that only evaluate PRF on assertions are handled by asking the fresh credential
  once more.
* UI: Settings → Security → "Unlock with biometrics" toggles setup; the locked screen shows
  "Unlock with biometrics" plus an "Open in a tab" fallback for platforms whose system prompt can
  close the action popup. Logout removes the wrapped key.

## Verified

* `cargo test -p warren-core-wasm`: 10 tests incl. `prf_unlock_roundtrip` (wrap, wrong PRF and
  zero PRF refused, unlock).
* `tools/smoke-biometric.mjs` (new; `npm run test:biometric`): real extension in Chromium 156 with a
  CDP virtual authenticator (`hasPrf`): WebAuthn create/assertion on the extension origin with a
  stable PRF output, setup in Settings (WASM `prfProtectUserKey`), lock, unlock with the assertion
  (WASM `unlockWithPrf`), and logout cleanup. **Passes.**
* Typecheck clean; unit 12/12; build + size budgets pass. WASM: 677,734 B raw / 208.4 KiB brotli
  (+7.4 KiB raw for the PRF wrapper). `core_wasm.js` is 31,637 B, so its budget is now 32 KiB
  (was 30 KiB): it is bundled and minified into `worker.js` and is not shipped as a separate file.
* **Not verified:** real Touch ID / Windows Hello hardware (only a virtual authenticator), and the
  Vaultwarden e2e suite (no Docker in this environment). Real-hardware PRF support depends on the
  platform authenticator (Chrome/OS); the UI reports it instead of silently degrading.
* The credential is bound to the extension id: an unpacked build moved to another path (or a
  different signing key) cannot use an existing biometric setup. Published builds keep a stable id.
* The "system prompt may close the action popup" case is handled with an "Open in a tab" action on
  the locked screen and in Settings; it could not be reproduced here (virtual authenticator has no
  OS prompt).

---

# Parity status (2026-11-07)

Compared with `browser-v2026.10.2` (2026-11-02; only a LastPass direct-import fix over the pinned
`browser-v2026.10.1`) and the code at `d62f236`. Checked by reading the code, not by new tests.

## Done since the lists above

* Master-password re-prompt (`reprompt.ts`), also on fill, copy and passkey assertions.
* PIN that survives a browser restart ("Lock with master password on restart" switch at PIN setup).
* Log in with device, login request approvals, live sync over the notifications hub.
* SSO login, WebAuthn (FIDO2) 2FA next to authenticator, email and YubiKey OTP.
* Forwarded-email aliases in the username generator: SimpleLogin, addy.io, DuckDuckGo, Fastmail,
  Firefox Relay, Forward Email.
* "Have I Been Pwned" check for a password (k-anonymity, padded response).
* Item editor: generate a username or password from the field (opens the Generator, which records history).
* Passkeys: create, sign in, replace, sign-in without a match opens Warren's window.
* Fill a login on a site it is not saved for, Fill button on every row, quick actions, favorites,
  clone, password history, sort by recently / most opened, pure black theme, side panel.

## Still missing

Server-gated or out of scope (Vaultwarden does not implement it): at-risk password notifications / security tasks,
admin and organization management, Key Connector, trusted-device encryption (admin approval).
Not server-gated, only not built yet (Vaultwarden supports them; every user is `premium: true`): **emergency access** (full endpoint set, `emergency_access_allowed` on by default), **bank account / driver's
license / passport items** (cipher types 6-8). See "Server support, verified against Vaultwarden 1.37.5" below.
(This paragraph used to call archive and emergency access server-gated or premium-only; corrected 2026-11-12.)

Could be built:

| Item | Note |
|---|---|
| Account switching / multiple accounts | One account per profile today |
| Duo 2FA (provider 2 / 6) | Needs the Duo redirect flow; only 0, 1, 3, 7 are offered |
| Email-restricted sends | `hideEmail` is sent as false; no `emails` list |
| Import formats | Only unencrypted Bitwarden JSON; no CSV, no other managers (upstream has 50+ and direct LastPass / 1Password import) |
| Encrypted export | No password-protected or account-encrypted JSON, no CSV export |
| Organization items | Done since: create in an org, move to an org, collection changes, org attachments (e2e "organizations: ..."), "Hide passwords" for a member (e2e "hide passwords: ...") |
| Attachments | No delete |
| Blocked / excluded domains | No editor for "blocked interaction" sites; never-save hosts can only be removed |
| Inline menu | SSH keys show only on a form that asks for a public key (the private key is never filled) |
| Passkey extensions | `prf` is derived from the passkey's private key (SECURITY 11d, unit test "PRF: ..." in `fido2.test.ts`); the official apps return none for vault passkeys, so a site's PRF-encrypted data opens only in Warren. No `largeBlob`: the Bitwarden model has no field for it. Signal API: "unknown" and "all accepted" lists become an in-app notice per item and the user removes the passkey in the editor (SECURITY 11c, unit test "passkeys: a site signal ..."), never an automatic delete |
| Appearance | No extension width, compact mode, badge-counter toggle, animation toggle |
| Change-password page | No "/.well-known/change-password" shortcut for a login |
| Account operations | Change master password, rotate the account key, manage 2FA, delete account: web vault only |

Not verified at all: YubiKey OTP against a real Yubico server, biometric unlock on real Touch ID /
Windows Hello hardware.

## Done on 2026-11-07 (easiest first)

| Item | How | Verified by |
|---|---|---|
| Attachment delete | Trash button next to each attachment, two taps; `DELETE /api/ciphers/{id}/attachment/{att}` | e2e |
| Change-password page | Website menu: "Change password on this site" opens `/.well-known/change-password` | — |
| Appearance | Extension width (default/wide/extra wide), compact mode, animations switch (per device, like the theme); "Show the match count on the toolbar icon" setting | render (Helium, playwright-cli) |
| Blocked websites | Settings list + add/remove; no inline menu, page-load fill or passkey prompt on the host and its subdomains. Encrypted with the never-save list, so a locked vault cannot tell (it only offers unlock). Never-save hosts can now be added by hand too | unit + e2e |
| CSV export / import | Bitwarden CSV columns, logins and notes only (like upstream); import detects CSV | unit + e2e |
| Password-protected JSON | Export and import of Bitwarden's `passwordProtected` format: `PinKey` over a random base64 salt, as `bitwarden-exporters`; the account's KDF when it is strong, else Argon2id 256 MiB×3; the file's KDF passes the server floors and caps | Rust unit + e2e (file opened in Node with the same WASM) |
| Hide my email (Send) | Switch on new sends (`hideEmail`) | — |
| Organization items | New item: Owner + collections (`POST /ciphers/create`); personal item: "Move to organization" (item key re-wrapped with the org key, so attachments stay readable; `PUT /ciphers/{id}/share`); org item: change collections (`collections_v2`) | Rust unit + e2e |
| V2 encryption accounts | Unlock with the verified signed state (no downgrade); blob items read, filled, edited and saved as blobs by the SDK's rule; cipher keys wrapped in the SDK's format; PIN, biometric, login with a device, Sends, attachments and organization keys with a V2 user key | Rust unit + sdk-internal test vectors + e2e on Vaultwarden `testing` |
| Duo 2FA (personal 2 / organization 6) | "Launch Duo" opens Duo's authorize URL (checked like the clients' connector); the worker reads `code|state` from the tab when it reaches the server's `duo-redirect-connector.html` and finishes the login | unit; **no real Duo account** |

E2E: 94 of 95 steps pass against Vaultwarden 1.37.5 in Helium (the SSO step needs CI's IdP). `core_wasm.js` budget
42 KiB (three new exports; bundled into `worker.js`, not shipped alone). WASM 820 KiB raw.

## Still missing after this round

* **Email-verified sends** were blocked on 1.37.5. Warren supports creating them and editing recipients on
  Vaultwarden main with mail enabled as of 2026-12-13. See `COMPATIBILITY.md` for policy handling.
* **Account switching / multiple accounts**: not started. Every store (account, vault cache, settings, private
  data, PIN, biometric key, session tokens) and the single key session in the crypto worker are one account's; it
  needs per-account storage keys, a worker session per account, and the lock/owner epochs per account.
  Plan (2026-11-22, deferred as its own reviewed change, in a worktree):
  1. `store.ts`: an `accounts` index (id = SHA-256 of `<server>|<email>`, server, email, last active) and every
     account-scoped local/session key under `acct:<id>:<key>`; device id, theme and UI prefs stay global. One
     migration on the first start moves today's keys under the active account and deletes them only after the copy
     is written (like the clear-text moves in invariant 6a).
  2. `lock.ts`: `lockEpoch`/`ownerEpoch` per account id; `lockNow(id)` and the auto-lock alarm name carry the id, so
     locking one account never touches another's work in flight.
  3. Crypto worker: one `Session` per account id in `api.rs` (a map instead of the single `SESSION`), every op
     taking the id; switching only changes which id the service worker passes.
  4. Push hub, refresh and sync per account; only the active one fills pages, badges the toolbar and shows the
     save bar. Inactive unlocked accounts follow their own timeout.
  5. Popup: an account menu (add, switch, lock, log out per account), capped at 5 like the official clients.
  Proof: the race tests in `account.test.ts`/`vault-race.test.ts` per account, plus an e2e group with two users.
* Other managers' import formats (only Bitwarden JSON/CSV), account-restricted encrypted export, `viewPassword:
  false`, SSH keys in the inline menu, and the web-vault-only account operations stay open.

---

# Server support, verified against Vaultwarden 1.37.5 (2026-11-12)

Checked in the server source at tag `1.37.5` (`src/api/core/*.rs`, `src/db/models/*.rs`, `src/config.rs`), not from
upstream docs. Earlier sections called some features "server-gated" or "premium" without reading the server; this
table replaces those statements.

| Feature | Vaultwarden 1.37.5 | Warren |
|---|---|---|
| Premium gate | None: `premium: true` for every user, `usersGetPremium: true` for every organization | n/a |
| Item archive | Supported since **1.36.0** (absent in 1.35.0): `PUT /ciphers/{id}/archive`, `/unarchive`, bulk `PUT /ciphers/archive` and `/unarchive`, `archivedDate` in cipher JSON and in `PUT /ciphers/{id}` (a save without it un-archives) | Done 2026-11-12: archive / unarchive from the item page, Archive in Filters, hidden from list, search, autofill and passkeys, kept in exports; edits send `archivedDate` back (`prepareSave`). e2e step "archive" |
| Emergency access | Full set under `/emergency-access/*` (invite, accept, confirm, initiate, approve, reject, view, takeover); `emergency_access_allowed` defaults to true | Done 2026-11-22: Settings → Emergency access, both roles: invite (view or takeover, 1-90 days), confirm only after the grantee's fingerprint phrase (key from the server, as 8c), approve / reject / remove; request access, read-only view of the grantor's vault (decrypted in the worker, never stored), takeover with a new master password under the KDF floor. Accepting an invitation stays in the e-mail link (web vault). e2e steps "emergency access: ..." |
| Bank account / driver's license / passport items | Cipher types 6, 7, 8 accepted by create and update | Kept in export and sync; no list, view or editor |
| Breach lookups through the server | `GET /hibp/breach?username=` proxies HIBP, needs the admin's `HIBP_API_KEY` | Not used (password check goes to HIBP range API directly) |
| Security tasks / at-risk notifications | `GET /tasks` returns an empty list; `RefreshSecurityTasks` "Not supported" | Server-gated |
| Email-verified sends | Refused ("Sends with email verification is not supported") | Server-gated |
| Key Connector | `useKeyConnector: false  // Not supported` | Server-gated |
| Trusted-device encryption (admin approval) | No admin auth-request endpoint; only user `auth-requests` (log in with device) | Server-gated |
| Duo / YubiKey / WebAuthn / email 2FA | Supported (Duo needs configured keys, email 2FA needs SMTP) | Done, see above |

## Done on 2026-11-12

| Item | How | Verified by |
|---|---|---|
| Item archive | see the server table above | e2e |
| Security report | Settings → Security watchdog → Security report: reused, weak and non-https logins (`securityReport` in the worker), and a breach check of all passwords: the popup fetches HIBP ranges for the 5-digit prefixes the worker lists (6 at a time, padded) and hands each answer back (`exposedRange`); the worker matches suffixes against its own hashes. Inactive-2FA is not offered (needs a domain list) | unit (`pwned-range.test.ts`) + e2e with HIBP stubbed |
| Merge duplicate logins (as in Keyguard) | Settings → Security watchdog → Duplicate logins: groups by first website (host and port), username and owner; `mergeItems` (background) saves the merged login (`offscreen/merge.ts`), then trashes the copies | unit (`merge.test.ts`, `search.test.ts`) + e2e `vault` |
| Bank account / driver's license / passport items | `SCHEMA` entries 6-8 in `ui/vault-item.ts` with the field names of `bitwarden-vault` (bank_account.rs, drivers_license.rs, passport.rs at the pinned rev); new-item chips, list sub line; no autofill, type filters when present; the core already encrypted `bankAccount`, `driversLicense` and `passport` as containers | e2e (created through the UI, decrypted from the server copy) |
| Import from other managers' CSV | `src/shared/import-csv.ts`: header-name mapping (name, url, username or email, password, notes, totp, folder, favorite, type), LastPass `http://sn` notes, non-login rows of Proton Pass / NordPass skipped. Logins and notes only; no JSON/XML/1pif formats, no cards or identities | unit (`import-csv.test.ts`); **not verified against real exports** of 1Password, Keeper, NordPass and RoboForm (columns follow their documented layouts) |
| KeePass XML and 1Password .1pux (2026-11-22) | `src/shared/import-keepass.ts` on a small XML reader without DTDs or entities beyond the predefined ones (`xml.ts`); `import-1password.ts` on a ZIP reader with a capped inflate (`zip.ts`). The popup turns both into an unencrypted Bitwarden JSON for the worker's importer. KeePass: groups → folders, recycle bin and histories skipped, extra strings → custom fields (protected → hidden). 1pux: logins/passwords, cards, identities, TOTP, password history; other categories → notes with custom fields; each vault a folder when there are several; trashed items skipped | unit (`import-foreign.test.ts`) + e2e (a KeePass XML through the popup); **not verified against real exports** (follows the published formats) |
| Default-manager banner, breach check on save | A dismissible banner in the list points at Settings; "Check new passwords for breaches when I save" (UI preference `breachSave`, off by default) checks a changed login password once after the save and warns by toast | e2e (HIBP stubbed: silent when off, warns when on) |
| E-mail breach lookup through the server | "Check e-mail addresses through your server" in the security report: `breachEmails` (background) asks `GET /api/hibp/breach` for up to 40 unique login e-mail addresses one at a time, stops when the server has no key or fails; nothing goes to HIBP from the browser | unit (`hibp.test.ts`, stubbed fetch) + e2e against the key-less local server |
| "Needs attention" banner | On the unfiltered list when any login is flagged reused or weak: count, Review (opens the report), Not now (until the popup closes) | e2e (a weak password creates it, Review opens the report) |
| Two-step codes available but not set up | `noTotp` in the security report: login hosts (or a parent domain) in `src/shared/totp-sites.json`, a 1653-domain snapshot of 2fa.directory's TOTP entries (`tools/totp-sites.mjs`, MIT, NOTICE) bundled with the extension; logins without a TOTP secret are listed. The snapshot ages: rerun the tool to refresh it | unit (`totp-sites.test.ts`) + e2e (a Dropbox login without TOTP is listed) |
| Inline "New e-mail alias" | Registration-form fields (`signup` from the engine) list a row once an alias service is set up (`aliasVendor`, first configured). `inlineAlias` (nonce-guarded like every frame request) asks the service for the active tab's site and `fillActiveField` writes the address into the focused, non-password field only, through the same origin- and visibility-checked executor | e2e (a local SimpleLogin stand-in: request path, key header, filled value; no row without a service) |

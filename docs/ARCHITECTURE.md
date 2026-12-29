# Warren architecture

Warren is a Manifest V3 Chrome extension (Chromium 156+) that talks to a self-hosted
**Vaultwarden** server using the Bitwarden client protocol. Priorities, in order:

1. Protocol compatibility with Vaultwarden (pinned in `upstream.lock`; the server is the source of truth).
2. Security (minimal permissions, plaintext only in memory, auto-lock).
3. Size and speed (no UI framework, esbuild, small pruned WASM, a content script that only reacts to a focus and a first password field).
4. Easy upstream sync (pinned revs, upstream map, diff reports, contract tests).

## Process model

```
 ┌─────────────┐  typed msgs   ┌──────────────────────────┐  typed msgs  ┌─────────────────────────┐
 │ popup (ui)  │ ────────────► │ service worker            │ ───────────► │ offscreen document      │
 └─────────────┘               │ (background, stateless)   │              │ - core-wasm (lazy)      │
 ┌─────────────┐  typed msgs   │ - message router          │ ◄─────────── │ - unlocked user key     │
 │ content     │ ────────────► │ - transport (fetch)       │              │ - decrypted vault index │
 │ script      │               │ - alarms / idle / commands│              │ - closes when idle/lock │
 │ (autofill)  │ ◄──────────── │ - chrome.scripting fill   │              └─────────────────────────┘
 └─────────────┘               └──────────────────────────┘
        chrome.storage.local:   encrypted vault cache, refresh token, settings
        chrome.storage.session: lock state, timestamps (TRUSTED_CONTEXTS only)
```

* **Service worker** (`src/background`): stateless and event driven. Every handler re-reads what it
  needs from `chrome.storage.*`; nothing important lives in globals (the SW can be killed at any time).
  Owns network I/O (`src/transport`), alarms (auto-lock, token refresh, periodic sync), `idle`,
  `commands`, context menu, and on-demand `chrome.scripting.executeScript` for fill.
* **Offscreen document** (`src/offscreen`, reasons `WORKERS` + `CLIPBOARD`): spawns one dedicated crypto
  worker (`worker.ts`) that holds `core-wasm`, the master key during login/2FA, the unlocked user key, and
  the decrypted vault off the extension renderer's main thread (so Argon2id never freezes the popup). Lock
  terminates the worker immediately and closes the document, which also frees the 64+ MiB Argon2id grew the
  WASM memory to. The SW never holds the user key, only encrypted blobs it passes through.
* **Popup** (`src/ui`): vanilla TS, no components framework. Asks the SW for data; never sees keys, never calls
  `fetch`. First paint must not wait for WASM.
* **Autofill** (`src/autofill`): two static content scripts (`page.js`, `content.js`, all
  http(s) pages and frames, `document_start`). `content.js` watches for the frame's first password field, however
  late a single-page app renders it, and reacts when the user focuses an input. "Autofill on page load" (off by
  default) asks the worker to fill the frame's best login once per document: the per-item tri-state decides who
  takes part, the login last used for the site wins, and only empty fields are written.
  The pure-TS engine (`src/autofill/{clues,classify,plan,safe-regex}.ts`, run in the service worker through
  `background/engine.ts`) decides what fields are. `collector/` reports a frame as `CollectedPageDetails`, without
  any field value; `classify.ts` scores fields, designates forms, handles hidden/avoided/two-step fields and
  `autocomplete="off"` overrides; `plan.ts` turns that into a plan of field ids, value *names*, card formats,
  custom fields (with a non-backtracking Thompson NFA for `regex=`), and autosubmit choices. The worker fills in
  the values and `executor/fill.ts` writes
  them, checking origin, visibility and emptiness again: the page has had time to change. Invisible/zero-size
  decoys are skipped, a login form beats a registration form, `current-password` beats `new-password`, the
  username must be in the same form (or block, when there is no form), and labels/`aria-labelledby`/`data-label`/
  placeholders count as names, else the visible text around the field. A hidden password of a two-step form is
  recognised and never filled while hidden. `autocomplete="off"` is overridden in login contexts. Values are
  written through the prototype setter with the events
  typing produces, and a filled field carries `data-warren-autofilled="light|dark"` and an outline until it is edited.
  An item's custom fields go first, matched by name like the official clients (id, name, labels, placeholder; the
  `id=`, `name=`, `label=`, `placeholder=`, `regex=` and `csv=` forms), linked ones resolved in the offscreen worker;
  on page load, or in a frame tried for its password form, only together with a login.
  "Pick from page" in the item editor adds a custom field by pointing at it (`autofill/picker.ts`, `background/picker.ts`).
  Its draft waits in the offscreen worker (`stashDraft`), as do the popup editor's unsaved edits when the popup closes
  (`ui/vault-edit.ts` `stashEdits`); the next open takes it back (`takeFieldPick`), a lock drops it.
  `readLogin` is the exception that decides in the page: a submit navigates away too soon to ask anyone.
  For login, card and identity fields `content.js` frames the inline menu (`menu.html`) under the field, for a lone
  one-time-code box too; after a login form is submitted it asks the SW whether to show the save/update bar
  (`bar.html`, top frame only). Both are extension pages (web-accessible resources), so the site cannot read their
  contents; they ask the SW for data and the SW fills. Fills (inline menu, popup "Fill", Ctrl+Shift+L, context menu)
  call `page.js` with `chrome.scripting`, injecting it first into a frame opened before the extension was installed.
  "Submit after filling" (off by default) presses the engine's best-ranked login button, else Enter in the password
  field, after a fill the user asked for. The popup/gesture path tries the top frame first and then every
  frame, because the form is often in a (same-origin) iframe; each frame re-checks `location.origin`
  and refuses a foreign one. Matching always uses the URL the browser reports (`sender.url` /
  `tab.url`), never one the page supplies.

## Modules and boundaries

| Path | Responsibility | May import |
|---|---|---|
| `crates/core-wasm` | Rust cdylib: KDF, auth hash, unlock, batch decrypt/encrypt, TOTP, generator | `bitwarden-crypto` (pinned git rev) |
| `src/shared` | Message schemas + validators, constants, tiny utils | nothing |
| `src/transport` | Typed `fetch` client: prelogin, token (+refresh, 2FA), sync, ciphers/folders CRUD, profile, revision-date, config | `shared` |
| `src/vault` | Encrypted cache, lock state machine, incremental sync, in-memory search index | `shared`, `transport` (SW side), core-wasm (offscreen side) |
| `src/background` | SW entry, router, alarms, commands, context menu | `shared`, `transport`, `vault` |
| `src/offscreen` | WASM host + decrypted state | `shared`, core-wasm |
| `src/autofill` | Field collection, pure-TS engine (`clues/classify/plan/safe-regex.ts`, no keys/values), writing a fill plan, reading a typed login (`page.js`), URI matching (+ Public Suffix List) | `shared/page-limits.ts` and types |
| `src/ui` | Popup | `shared` |

Rule: **UI and autofill never touch crypto or the network.** All cross-context calls go through the
message bus (`src/shared/messages.ts`); every message type has a hand-written validator and unknown or
malformed messages are dropped. Senders are checked (`sender.id === chrome.runtime.id`; content
scripts may only send a whitelisted subset of message types).

## Crypto core (`crates/core-wasm`)

* Depends on `bitwarden-crypto` from `bitwarden/sdk-internal` by **git dependency pinned to the exact
  rev in `upstream.lock`** (no vendoring/copying; see `docs/LICENSING.md`).
* `bitwarden-vault` / `bitwarden-generators` are not used: both depend on `bitwarden-core`,
  `bitwarden-api-api`, `reqwest` and (vault) `bitwarden-ssh`/`bitwarden-state`/`zxcvbn`, so Warren takes
  "crypto only": cipher field walking, TOTP and the generator are small local Rust modules, kept honest by upstream test
  vectors and tracked in `upstream-map.yaml`.
* JS API is batch oriented (one call decrypts the whole vault): `deriveMasterKey`, `makeAuthHash`,
  `unlockUserKey`, `decryptCipherList`, `decryptCipher`, `encryptCipher`, `totp`, `generatePassword`,
  and the PIN / biometric wrappers (`pinProtectUserKey`, `unlockWithPin`, `prfProtectUserKey`,
  `unlockWithPrf`).
* Release profile: `opt-level="z"`, `lto`, `codegen-units=1`, `panic="abort"`, `strip`, then
  `wasm-opt -Oz`. Size budget enforced in CI (`tools/size-budget`).
* Keys live in a WASM-side keystore addressed by opaque handles; JS never receives raw key bytes after
  unlock. Secrets are zeroized on drop (`zeroize` + bitwarden-crypto's zeroizing allocator).

## Transport

* Endpoints: `/identity/accounts/prelogin` (+ `/prelogin/password`), `/identity/connect/token`
  (password, refresh_token; 2FA via `twoFactorProvider`/`twoFactorToken`), `/api/sync`,
  `/api/ciphers*`, `/api/folders*`, `/api/accounts/profile`, `/api/accounts/revision-date`, `/api/config`.
* Headers: `Bitwarden-Client-Name`, `Bitwarden-Client-Version` (semver; Vaultwarden parses it with
  `semver` on some routes), `Device-Type: 2` (ChromeExtension in Vaultwarden's `DeviceType`; read as
  the lowercase `device-type` header). Exact values tracked in `docs/COMPATIBILITY.md`.
* Responses are validated by small hand-written validators that tolerate unknown fields and accept both
  camelCase and PascalCase keys (Vaultwarden mixes them, e.g. `Kdf`/`KdfIterations` in the token response).
* Capability detection: `/api/config` → `version` (Bitwarden-compat level, `2026.6.0` on Vaultwarden
  1.37.4) and `server.name`; features are gated on that rather than hardcoded.

## Forwarded email aliases

The generator's "Forwarded email alias" type does not use the crypto worker: it asks a third-party
forwarding service for an address. The request shapes (URL, auth header, JSON body, which response
field carries the address) are ported from the official clients into `src/shared/alias.ts` — pure,
unit tested, no fetch — and `src/background/alias.ts` performs the call from the service worker, only
after a click, never from the popup. Supported: SimpleLogin, Addy.io, DuckDuckGo, Fastmail, Firefox
Relay and Forward Email; SimpleLogin and Addy.io also take a self-hosted base URL. API tokens are kept
per service in `chrome.storage.local`, encrypted with the user key and removed on logout, so a token can
only ever be sent to the service it belongs to.

## Permissions

`storage`, `alarms`, `idle`, `offscreen`, `clipboardWrite` and `clipboardRead` (clearing copied secrets, and only
while the clipboard still holds them), `unlimitedStorage` (the encrypted vault cache is one `storage.local`
value; without it a vault over 10 MB could not be stored and would not load), `scripting`,
`contextMenus`, `sidePanel` (the popup UI also opens in the side panel: `sidepanel.html`, same bundle),
`notifications` (another device's "log in with device" request arrives by push while the popup is closed),
`cookies` (one cookie of Warren's own on `warren.invalid`, the OS-encrypted device key that seals the PIN-only key and
2FA remember tokens on disk: `background/device-key.ts`, SECURITY.md).

## Push and log in with device

`src/background/push.ts` keeps a WebSocket to Vaultwarden's `/notifications/hub` (SignalR, MessagePack;
decoder in `src/transport/hub.ts`) while an account is logged in, locked or not. The access token goes in the
query (browsers cannot set WebSocket headers). A SignalR ping every 20 s, echoed by the server, counts as
service-worker activity, so the worker stays up. No echo for two pings (45 s) means a dead link (a half-open TCP
connection after sleep or a network change stays "open" for minutes): the socket is dropped. A drop or a close
reconnects at once (at most every 30 s); `PUSH_ALARM` (1 min) covers a failed attempt and a worker restart.
Updates caused by our own device id are ignored. Vault, folder, send and settings updates run `sync(false)` once
per burst, only while unlocked (the popup syncs on open anyway). Updates sent while the socket was down are lost,
so every (re)connect queues the same `sync(false)` (a revision-date call when nothing changed), and `PUSH_ALARM`
also syncs an unlocked vault last synced over 30 minutes ago, which covers servers without WebSockets; `LogOut` logs out; `AuthRequest` stores the id in
`storage.session` (`loginRequests`) and shows a notification whose click opens the popup, where a heads-up leads to
the approval screen.

### In-app notices

`src/background/notices.ts` keeps what happened while the popup was closed in `storage.session` (`notices`,
newest first, at most 30, dropped at logout): a passkey added by a site's automatic upgrade, passwords newly found
in a data breach, a trusted contact's emergency access request. `getState` counts them with the login requests,
and the vault list shows a bell with that count. The newest one also slides down over the top of the popup
(a heads-up, `headsUp`): a login request, with its device, address and phrase, Approve
and Review, until it is answered (it no longer takes the whole screen); else a notice not seen yet, which goes by
itself after 8 s, not while the pointer or focus is on it ("seen" is a per-device time stamp, `noticeSeen`). It is a
manual popover (top layer) in a region named "Notifications", said once by `ariaNotify()` as it appears. The bell also lists "logins need attention" (weak or reused passwords, counted in the popup from its list) while
more of them need it than when it was last dismissed (`attentionSeen`); the vault list has no banner for it. The bell's screen (`src/ui/notices.ts`) opens the item, the security
report (which then runs the breach check) or the emergency access screen, and dismisses one notice or all. The
checks behind the last two run from `PUSH_ALARM` while unlocked (`src/background/watch.ts`): emergency access every
6 hours, the breach check weekly and only with "Watch for leaked passwords" on; a failed one retries in an hour.
Each notice names only what is new since the last check (`watch` in the encrypted private record).

Log in with device (Bitwarden auth requests): the WASM makes a one-off RSA-2048 key and keeps its private half
(about 88 KiB of WASM for RSA key generation; the fingerprint phrase avoids the SDK's bignum crate); `POST /api/auth-requests`
sends its public key and a random access code; the popup polls `GET /api/auth-requests/<id>/response` every 3 s.
Once approved, the token is granted with `password = access code` plus `authRequest = <id>` (2FA applies as usual)
and the user key the other device wrapped for us opens the vault (`authRequestUnlock`). Approving here wraps the
user key for the public key the *server* stores for that request, after the user compared the fingerprint phrase, and
only if that key still gives the phrase the popup showed.

Host permissions `https://*/*` and `http://*/*` are **required at install**, like the official
extension: Vaultwarden's CORS only allows its own origin, so the server needs one; the content script,
the inline menu and the save bar need every site; fills and the side panel's "On this site" use
`chrome.scripting` and `tabs.query` URLs on any tab. `activeTab` (no install warning) is there for one thing:
`tabs.captureVisibleTab`, which host permissions do not cover, so the editor's QR button can read a two-step setup
QR code off the page the user opened the popup on (`scanPageQr`, ui/vault-edit-parts.ts). The screenshot stays in
the popup: decoded by the platform's BarcodeDetector and dropped.

Well-known site pages (background/change-password.ts): "Change this password on the site" probes
`/.well-known/change-password` without cookies (falling back to the site homepage without arming guided fill on
404/soft-404/catch-all shells or unsafe redirects) and remembers the tab for 10 minutes (tab state `change`, no
secret); when one unambiguous change form appears on that origin (on load or dynamically via the field watcher),
matches the login's account if the form carries a hidden or visible username, and submits to the same site without
downgrading https, its empty `new-password` boxes get a fresh password shaped by the form's rules (within organization
policy), its `current-password` box in that same form gets the login's current password, and the save bar's update
waits for a non-rejected submit. "Add a passkey on this site" fetches `/.well-known/passkey-endpoints` only on that
click (no cookies, 16 KiB, redirects followed) and opens its `enroll` page only when it is on the login's own site.

`privacy` is **optional**: requested inside the click on "Make Warren the default password
manager" (it turns off the browser's own password saving and autofill through `chrome.privacy`) and
removed when that setting is turned off.

Static content scripts `page.js` and `content.js` (see Autofill above) plus the web-accessible `menu.html` and
`bar.html`. Its per-tab state lives in `chrome.storage.session`, one key per tab, removed when the tab
closes: `inline:<tabId>` (frame, URL and kind of the field the open menu belongs to), `save:<tabId>`
(a submitted login waiting in the save bar, 5 minute TTL), `filled:<tabId>` (the login last filled, for a passkey
upgrade) and `ident:<tabId>` (the username a two-step sign-in's first page took, used by its password page on the same
origin, 5 minute TTL).

Other content scripts are registered at runtime (`chrome.scripting.registerContentScripts`):

* **Passkeys** (always on, no setting): registers a MAIN-world shim (`passkey-page.js`, wraps
  `navigator.credentials.create/get`) and an isolated relay (`passkey-relay.js`) on every secure
  origin (`https`, `localhost`), top frames only. A `create` and a plain `get` open an approval window
  (`popup.html?passkey=<id>`), like the official clients: a `get` with no matching passkey syncs once and,
  if there is still none, the window says so next to "Use another device or browser". Handed straight
  back to the browser without a window: not logged in, an `allowCredentials` list of security keys only
  (every entry names transports, none `internal`), and passkey autofill with nothing to offer. Conditional mediation (passkey autofill) is
  raced against the browser's native UI, and while such a request waits the inline menu offers
  "Sign in with passkey" (the request is continued, not restarted). The origin comes from
  `port.sender.origin`, the RP ID is checked against it (with the PSL) in the worker, and keys are
  signed there (WebCrypto ES256, or ES384 for a P-384 passkey: made when the server turns on `p384-passkeys`). Closing the window or "use another device" hands the call back to
  the browser; an `AbortSignal` from the page drops the pending request.
* **SSO**: `sso-callback.js` is registered for `<server>/sso-connector.html*` only while a login is in
  progress and reports `sender.url` (code + state) back; the SW checks the state and the PKCE verifier.

## Storage and lock model

* `chrome.storage.local`: server URL, device id, encrypted vault (as returned by `/api/sync`), saves made
  while the server was out of reach (`outbox`, `background/outbox.ts`: encrypted like the vault, shown in it at
  once, sent by the next sync before it fetches; an edit the server finds stale is kept as a new item instead; kept through a
  logout the user did not choose, for that account's next login),
  protected user key, KDF parameters, settings and encrypted history. A persisted refresh token is sealed
  with the user key. Legacy plaintext tokens migrate on unlock. Two-step remember tokens are plaintext
  unless disabled. `account.ts:setSignInStorage` clears them and refuses to enable the restriction while
  a persistent PIN exists. The restriction applies across accounts in this profile.
* `chrome.storage.session` holds lock state, access tokens, pending two-step login and the PIN-wrapped
  user key for session PINs. A persistent PIN also stores a wrapped key locally. New PIN keys use
  `PIN_KDF`. The encrypted PIN can arm a new session after unlock. Five incorrect attempts log out.
* `shared/settings.ts` supplies defaults to the popup and worker. `background/reply.ts` checks the
  lock epoch immediately before returning a parallel or queued UI read or a concurrent page or frame read.
* Settings live in `chrome.storage.local` too: lock/timeout, inline menu (all/cards/identities),
  save prompt + never-save hosts, default password manager, favicons, TOTP copy, context-menu entry,
  default URI match strategy, clear-clipboard delay (30 s … 5 min, or never), autofill on page load
  + its default, and cards/identities in the tab view. `lastUsed` (cipher id → ms) is the only other
  local state: it decides which login page-load autofill prefers.
* `chrome.storage.local` also holds biometric unlock: the user key wrapped with a key derived from
  the platform authenticator's WebAuthn PRF output (bitwarden-crypto
  `derive_symmetric_key_from_prf`), plus the credential id and salt. No permission and no native
  helper: the credential is bound to the extension origin (`authenticatorAttachment: platform`,
  `userVerification: required`), the PRF secret never leaves the authenticator, and a wrong or
  missing PRF fails the MAC in the WASM core. Unlike the official extension (which asks the desktop
  app over native messaging), this needs no companion app; devices whose authenticator lacks PRF are
  refused instead of falling back to a weaker UI-only gate. The wrapped key is removed on logout.
* Lock = close offscreen document (drops WASM memory) + clear session state. Auto-lock via
  `chrome.idle` and `chrome.alarms`; the timeout action can instead log out (forget the account and
  the cache), also on browser start. Clipboard clearing via alarm + offscreen document.

## Upstream sync

`upstream.lock` (pins) → `upstream-map.yaml` (upstream path → local module) → `tools/sync-upstream`
(Markdown diff report; never edits code) → CI job (bump Cargo rev, run test vectors + e2e on
Vaultwarden `latest` and `testing`, report WASM size delta). Details in `docs/UPSTREAM_SYNC.md`.

## Repository layout

File by file, with the recipes for each kind of change: `docs/AGENT_MAP.md`.

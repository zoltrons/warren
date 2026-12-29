# Compatibility notes

Warren supports **only the latest Vaultwarden release**. CI runs affected shards against
`ghcr.io/dani-garcia/vaultwarden:testing` on pushes and pull requests. Full nightly and dispatched runs
cover every shard on both `latest` and `testing` (see `tools/scope.mjs`).
Older releases are neither tested nor supported. The notes below record what was verified and on which release.

Facts verified against **Vaultwarden 1.37.4** (`vaultwarden/server@sha256:efb3cde9…`, local Docker)
on 2026-10-29, unless marked otherwise.

## Server identity / capability detection

* `GET /api/config` → `version: "2026.6.0"` (the Bitwarden-server level Vaultwarden claims),
  `server.name: "Vaultwarden"`, `settings.disableUserRegistration`, `featureStates{...}`.
  Use `version` for capability gating (e.g. cipher key encryption needs ≥ 2024.2.0).
* `featureStates["p384-passkeys"]` (#8068, `EXPERIMENTAL_CLIENT_FEATURE_FLAGS`): new passkeys are ES384 (P-384) on
  sites that accept it. Read fresh at each create whose site offers ES384 (`withChosenAlg`, `background/passkey-rp.ts`),
  for an automatic upgrade only once Warren would make it (no gesture: a page must not trigger requests at will);
  an unreachable server means ES256. P-384 passkeys are used for sign-in with or without the flag, as upstream.

## Headers

* `Device-Type: 2` (ChromeExtension). Vaultwarden reads the lowercase `device-type` header and
  falls back to UnknownBrowser.
* `Bitwarden-Client-Version` must parse as semver on routes that use the `ClientVersion` guard.
  We send `2026.10.1` (browser-v2026.10.1 pin). `Bitwarden-Client-Name: browser`.
  The official client (`libs/common/src/services/api.service.ts` at the `clients` pin) sends the same three, plus
  `Bitwarden-Package-Type` when it has a package type, and `Cache-Control: no-store` / `Pragma: no-cache` on GET;
  Warren gets the same effect on its requests to the server from `fetch(..., { cache: "no-store" })`
  (`src/transport/http.ts`, `src/transport/vault.ts`).

## Registration (test harness only)

* `POST /identity/accounts/register/send-verification-email {email, name}` returns the
  verification token directly (JSON string) when mail is disabled.
* `POST /identity/accounts/register/finish` accepts the "old" flat shape:
  `email, emailVerificationToken, masterPasswordHash, key, kdf, kdfIterations, kdfMemory,
  kdfParallelism, userAsymmetricKeys{publicKey, encryptedPrivateKey}`. The newer
  `masterPasswordAuthentication/masterPasswordUnlock` shape is also accepted (not tested yet).

## Prelogin

* `POST /identity/accounts/prelogin {email}` → camelCase:
  `kdf, kdfIterations, kdfMemory, kdfParallelism, kdfSettings, salt`.

## Token

* `POST /identity/connect/token` (form-encoded). Password grant fields used:
  `grant_type=password, username, password=<ServerAuthorization hash>, scope="api offline_access",
  client_id=browser, deviceType=2, deviceIdentifier=<uuid>, deviceName`.
* Response keys are **PascalCase** except the OAuth ones:
  `AccountKeys, ForcePasswordReset, Kdf, KdfIterations, KdfMemory, KdfParallelism, Key,
  MasterPasswordPolicy, PrivateKey, UserDecryptionOptions, access_token, expires_in,
  refresh_token, scope, token_type`.
* `UserDecryptionOptions.MasterPasswordUnlock` = `{Kdf{KdfType,Iterations,Memory,Parallelism},
  MasterKeyEncryptedUserKey, MasterKeyWrappedUserKey, Salt}` (PascalCase, nested).
* Refresh grant: `grant_type=refresh_token, client_id, refresh_token` → only
  `access_token, expires_in, refresh_token, scope, token_type`.
* JWT `sub` is the user id (needed for `encryptedFor`, below).

## Transport: TLS, HTTP version, compression (read from the 1.37.5 source)

The extension does not pick any of these, and cannot: its `fetch` and `WebSocket` go through Chromium's network
stack, which negotiates them with whatever answers at the server address (usually the reverse proxy).

* **TLS**: Chromium offers TLS 1.3 first, 1.2 as fallback (1.0 and 1.1 are gone). An extension can pin neither a
  version nor a certificate; a TLS 1.3-only proxy is the server-side way to require it.
* **HTTP/2 and HTTP/3 (QUIC)**: Vaultwarden builds Rocket without its `http2` feature, so on its own it speaks
  HTTP/1.1. Behind a proxy, HTTP/2 comes from ALPN and HTTP/3 once the proxy advertises it (`Alt-Svc: h3=":443"`),
  after which Chromium races QUIC against TCP (Caddy does both by default). The hub WebSocket uses HTTP/1.1, or
  HTTP/2 where the proxy enables extended CONNECT (RFC 8441).
* **Compression**: Chromium sends `Accept-Encoding` itself (`gzip, deflate, br, zstd` over https; `fetch` cannot
  change it). Vaultwarden compresses nothing it serves (its `brotli`/`gzip`/`zstd` features are for its own outgoing
  `reqwest` calls), so `/api/sync`, the largest answer, arrives uncompressed unless the proxy compresses it (Caddy
  `encode zstd gzip`, nginx `gzip on; gzip_types application/json;`). Request bodies stay uncompressed: Vaultwarden
  does not decode a `Content-Encoding` on a request.
* Every request: `credentials: "omit"`, `cache: "no-store"`, `redirect: "error"`, `referrerPolicy: "no-referrer"`
  (`src/transport/http.ts`). It gives up once nothing has arrived for 30 s (`STALL_MS`), not after a fixed total
  time, so a large sync on a slow link completes.

## Sync

* `GET /api/sync?excludeDomains=true` → camelCase: `ciphers, collections, domains, folders, object,
  policies, policiesNew, profile, sends, userDecryption`.
* `userDecryption.masterPasswordUnlock` is the camelCase twin of the token's
  `UserDecryptionOptions.MasterPasswordUnlock` (`kdf{kdfType,iterations,memory,parallelism}`).
  → Validators must be case-insensitive.

## Breach lookups

* `GET /api/hibp/breach?username=<email>` proxies Have I Been Pwned with the admin's `HIBP_API_KEY`. 404 means no
  breach. **Without a key it answers 200 with one stand-in entry** whose `dataClasses` is
  `["Error - No API key set!"]`; `emailBreaches` (`src/transport/vault.ts`) turns that into "unconfigured".
  Verified on 1.37.5 by reading `src/api/core/mod.rs` and by an e2e step against a server without a key (the found
  and 404 paths are unit tested with a stubbed fetch).

## Ciphers

* Cipher JSON is camelCase and already includes new item types:
  `bankAccount, driversLicense, passport, sshKey, archivedDate, permissions`.
* **No premium gate.** Vaultwarden returns `premium: true` for every user and `usersGetPremium: true` for every
  organization, so features that are premium upstream (archive, TOTP, attachments, reports) are all open.
  What Vaultwarden does not implement is listed in PARITY_REPORT.md, "Server support, verified against 1.37.5".
* **`POST /api/ciphers` and `PUT /api/ciphers/{id}` require `encryptedFor` (user id)**; without it
  the request fails with 422 (`missing field encryptedFor`). Added in the web-v2025.6.0 protocol.
* `DELETE /api/ciphers/{id}` hard-deletes; `PUT /api/ciphers/{id}/delete` moves to trash (sets
  `deletedDate`, verified). Warren only uses the trash.
* `PUT /api/ciphers/{id}` with `lastKnownRevisionDate` (ISO 8601) is refused with "The client copy of
  this cipher is out of date" when the server copy is more than 1 s newer (verified).
* Folders: `POST /api/folders {name: EncString}`; sync returns them encrypted under the user key.
* `GET /api/accounts/revision-date` → integer (ms since epoch).

## CORS and two-step login (verified in Phase 1)

* **CORS allows only `DOMAIN`, `file://` and the desktop origin**, never `chrome-extension://`
  (`src/util.rs` `Cors::get_allowed_origin`). The extension therefore needs a host permission for the
  server; since the parity work the `https://*/*` / `http://*/*` host permissions are required at
  install, which covers it.
* 2FA challenge: HTTP 400 `{"error":"invalid_grant","TwoFactorProviders":["0"],
  "TwoFactorProviders2":{"0":null,"1":{"Email":"a***@x"}}}`. Provider ids arrive as strings.
* Retry with form fields `twoFactorProvider`, `twoFactorToken`, `twoFactorRemember=1`; success adds
  `TwoFactorToken`, which later logins send as provider `5` (Remember) instead of a code.
* A wrong code returns Vaultwarden's generic error body: `error_description` is `""`, the text is in
  `message` / `ErrorModel.Message`.
* A TOTP code cannot be reused within its step (also across enable → login).
* Email 2FA code request: `POST /api/two-factor/send-email-login {email, masterPasswordHash,
  deviceIdentifier}` (no bearer). Implemented, **not covered by e2e** (needs SMTP).
* Unauthenticated endpoints (register, prelogin, send-email-login) share
  `UNAUTHENTICATED_RATELIMIT_*` (default burst 50 / 60 s); the test compose relaxes it.

## Phase 4 (verified against 1.37.4, web vault 2026.7.0)

* **WebAuthn 2FA** (provider `7`): the challenge is `TwoFactorProviders2["7"]` (webauthn-rs request
  options, base64url). Vaultwarden deletes it on every attempt, so a failed try needs a fresh password
  grant to get a new one. The assertion is produced by the server's own
  `webauthn-connector.html` in an iframe (v2 `data` param, `parent` = our page): `*connector.html`
  is served without CSP/X-Frame-Options, so an extension may frame it. The token is the connector's
  JSON (`clientDataJson` spelling). The legacy U2F `appid` extension must be https: on plain-http
  servers browsers reject the whole request ("invalid domain"), so we drop it there.
* **Send**: secret = 16 random bytes, wrapped with the user key in `key`; content key =
  `derive_shareable_key(secret, "send", Some("send"))`; link = `<server>/#/send/<accessId>/<base64url
  secret>`; password = base64 PBKDF2-SHA256(password, secret, 100000). File sends:
  `POST /api/sends/file/v2` (with `fileLength` of the ciphertext) then multipart
  `POST /api/sends/<id>/file/<fileId>`, field `data`, filename = the **encrypted** file name.
  Recipients use `grant_type=send_access` (`send_id` = accessId, `password_hash_b64`) and then
  `POST /api/sends/access` with that bearer token. The web vault refuses plain-http servers
  ("Insecure URL not allowed"), so it cannot open links on the http test server.
* **Passkeys**: always on (no setting), like the official extension. Stored in
  `login.fido2Credentials[]` with the SDK's `CipherFido2CredentialModel` field names (all fields
  EncStrings except `creationDate`; GUID credential ids; base64url PKCS#8 `keyValue`; base64url
  `userHandle`; counter `"0"`; an imported one with a higher counter is raised by one and saved before each assertion,
  as the official clients do). Saved through the normal cipher PUT/POST; Vaultwarden keeps them.
  WebAuthn calls are intercepted on every secure origin and in every frame the page's permissions policy allows
  (clientDataJSON then carries `crossOrigin: true` and `topOrigin`): a call a stored passkey can answer opens
  Warren's approval window, anything else goes straight to the browser. Conditional mediation
  (passkey autofill) is raced against the browser and additionally shows "Sign in with passkey" in
  the inline menu. Immediate UI (`uiMode: "immediate"`, with legacy `mediation: "immediate"` fallback)
  requires transient user activation, hands calls with `allowCredentials` or an `AbortSignal` to the browser,
  fails fast when nothing matches, and supports unified passkey + direct saved-password selection
  (`password: true`, returning a `PasswordCredential`) in top-level and same-origin contexts.
  `getClientCapabilities()` reports `conditionalCreate`, `conditionalGet`, `extension:credProps`,
  `extension:prf`, `immediateGet`, `passkeyPlatformAuthenticator`, `relatedOrigins` and
  `userVerifyingPlatformAuthenticator` on top of the browser's answer.
  Conditional create (automatic upgrade) is answered only within 5 minutes of a user-picked fill of that login in
  that tab (SECURITY.md 11b), else NotAllowedError.
  `signalCurrentUserDetails` renames matching passkeys (after the browser's own handling). `signalUnknownCredential`
  and `signalAllAcceptedCredentials` raise in-app notices for disowned passkeys without deleting or hiding them
  (SECURITY.md 11c), deprioritize flagged passkeys in the chooser with a warning label, show a review banner on the
  item view, and reconcile (clear) notices when `signalAllAcceptedCredentials` re-accepts the credential or when the
  passkey is used, replaced, or removed. Related Origin Requests are verified via `https://<rpId>/.well-known/webauthn`
  (`resolveRpId` in `src/background/passkey-rp.ts`, SECURITY.md 11); a call whose RP ID fails both checks goes to the
  browser before any window opens. New passkeys carry Bitwarden's AAGUID (`d548826e-79b4-db40-a3d8-11116f7e8349`) with `none`
  attestation, as the official extension does.
* **SSO** (`SSO_ENABLED`): `GET /identity/sso/prevalidate` fails when off. `/identity/connect/authorize`
  with `client_id=browser` always redirects to `<DOMAIN>/sso-connector.html` (any `redirect_uri` is
  ignored) and needs the `VW_SSO_BINDING` cookie from the same browser. Code + PKCE verifier go to
  `grant_type=authorization_code`; the response matches the password grant (Key, KDF,
  `UserDecryptionOptions.HasMasterPassword`). An existing password user is linked by email on first
  SSO login (`SSO_SIGNUPS_MATCH_EMAIL` default). A `:clientId=browser` suffix on `state` keeps the
  connector page from starting a web vault login.

## Parity work (verified against 1.37.4 by the e2e suite unless marked otherwise)

* **YubiKey OTP 2FA** (provider `3`): a typed 44-character code sent as `twoFactorToken`. Vaultwarden
  checks it with Yubico's servers (`YUBICO_CLIENT_ID`/`YUBICO_SECRET_KEY`), so the e2e test stands in
  for the server's 2FA answer and only checks what we send. **Not verified with a real key.**
* **Send edit**: `PUT /api/sends/<id>` takes the full `SendData` again with the same `key` (the link
  stays valid). A missing `password` keeps the current one; removing it is
  `PUT /api/sends/<id>/remove-password` (read in 1.37.4 `sends.rs#put_remove_password`, used by the
  edit form; **not yet exercised by the e2e suite**). Text sends must carry `text` (so text and
  `hidden` are editable); a file send's `file` is ignored (immutable). `disabled: true` makes
  `send_access` fail.
* **Website icons**: `GET <server>/icons/<host>/icon.png` answers 200 `image/png` for any host,
  falling back to a generic icon (also for `localhost`).
* **Attachments**: `GET /api/ciphers/<id>/attachment/<attId>` → `{url}` (signed, absolute, no bearer
  needed); the body is an EncArrayBuffer under the attachment's own key (`attachments[].key`, wrapped
  with the cipher key, else the org/user key); `fileName` uses the cipher's field key. Upload:
  `POST /api/ciphers/<id>/attachment/v2 {key, fileName, fileSize}` → `{attachmentId, …}`, then
  multipart `POST /api/ciphers/<id>/attachment/<attachmentId>` with field `data`.
* **Organizations**: `profile.organizations[]` carries `key` (type 4, RSA-OAEP-SHA1 to the user's
  public key) and the plain `name`; `collections[]` names are EncStrings under the org key. The test
  harness creates an org with `POST /api/organizations {name, billingEmail, planType: 0,
  collectionName, key, keys{publicKey, encryptedPrivateKey}}` and an org item with
  `POST /api/ciphers/create {cipher (with encryptedFor), collectionIds}`; the extension decrypts both.
* **Import**: `POST /api/ciphers/import {ciphers[] (each with encryptedFor), folders[{name}],
  folderRelationships[{key: cipherIndex, value: folderIndex}]}`; folder ids the user does not own
  become new folders. The server validates every item first and imports none when one fails: an encrypted
  `notes` over 10 000 characters (100 000 with `INCREASE_NOTE_SIZE_LIMIT`) answers 400 with
  `validationErrors{"Ciphers[i].Notes"}`, which Warren turns into the names of those items. **Export** re-checks the master password with
  `POST /api/accounts/verify-password {masterPasswordHash}` (400 when wrong).
* **PIN**: client-only (bitwarden-crypto `PinKey`: the PIN through the account KDF with the email as
  salt, stretched; wraps the user key). Nothing goes to the server.

## 1.37.5 (verified by the full e2e suite on 2026-11-03, SSO steps excepted)

* Enabling two-step methods needs a verification token: `POST /api/two-factor/get-authenticator` (or
  `get-webauthn`, `get-email`) with `masterPasswordHash` returns `userVerificationToken`, which the enable call
  (and `get-webauthn-challenge`) must send instead of the hash. The authenticator token is bound to the key the
  server picked, so the client cannot choose its own key. Warren never enables 2FA; only the e2e setup does.
* `get-webauthn-challenge` wraps the creation options: `{ "options": { …, "status": "ok" } }`.
* `send-email-login` without an auth request now needs a pending login (`TwoFactorIncomplete`) for the sent
  `deviceIdentifier`: request it only after the password step answered "two-step required", with the same device id
  (Warren already does).
* Updating a cipher whose organization differs from the server's copy fails with "Organization mismatch. Please
  resync the client": sync before retrying.

## Push and auth requests (read from the 1.37.5 source, not yet covered by e2e)

* `/notifications/hub?access_token=<jwt>`: SignalR MessagePack only (`{"protocol":"messagepack","version":1}\x1e`,
  answered with `{}\x1e`). Updates are `[1, {}, nil, "ReceiveMessage", [{ContextId, Type, Payload}]]`, length-prefixed.
  The server pings every 15 s and drops a client silent for 30 s; it echoes any binary frame we send (our SignalR ping).
* `POST /api/auth-requests` answers 400 unless the `deviceIdentifier` is already a device of that account with the
  same `Device-Type`: log in with device works only in a browser that logged in with the master password before.
* `GET /api/auth-requests/<id>/response?code=` must come from the requesting IP and device type. A denied request is
  deleted (400 afterwards). The token grant must happen within 5 minutes of the request and runs 2FA;
  `send-email-login` takes `authRequestId` + `authRequestAccessCode` instead of `masterPasswordHash`.
* `PUT /api/auth-requests/<id>` needs `key` even to deny (we send `""`).

## V2 encryption (Vaultwarden main after 1.37.5; verified on `testing` 1.37.5-baff1cab, 2026-11-20)

Unit and vector tests (`crates/core-wasm/tests/vectors.rs`: the `v2-*-blob` accounts unlock, every item decrypts and
writes back, and PIN, PRF, login with a device, Sends, attachments and organization keys work with a V2 user key) plus
the e2e `vectors` group (registration, login, list, edit) on every server that can register V2 accounts.

* V2 "blob" ciphers (`data` = `{"format_version":1,"wrapped_cek":...,"envelope":...}`): Vaultwarden main after 1.37.5
  stores and returns them (dani-garcia/vaultwarden#7764): `data` is the blob as a JSON string, `name` is null and the
  typed fields are absent. The SDK writes every personal item this way once the account's security version is 2 (a V2
  account; organization items stay legacy). Warren reads them (`crates/core-wasm/src/blob.rs`): the content-encryption
  key is unwrapped with the cipher key (or the user/organization key), the `VaultItem` data envelope is opened, and
  `CipherBlobV1` is mapped onto the legacy field names; attachment names stay field-encrypted. Covered by the
  `v2-*-blob` test vectors (`tests/vectors.rs`) and the SDK's recorded envelopes (`blob.rs` tests). Warren writes them
  by the SDK's rule too (`cipher.rs` `encrypt`): a personal item with its own key, on an account whose verified security
  version is 2 or higher, goes out as `data` (the blob) with `name: null` and no typed fields; Vaultwarden then stores
  only the blob. Organization items and folder names stay field-encrypted, and so does a keyless item with
  attachments; any other keyless item gets a key at its next edit, as in the SDK. Cipher keys are wrapped and unwrapped through the SDK's key store, so under a V2 user key
  they carry the content format its clients expect (`7.` with `legacy-key`). e2e `vectors` edits each V2 vector's
  items in the popup and checks that the server still holds blobs. (Cipher key encryption, a `key` on new, cloned and imported items,
  is covered by the e2e suite.)
* V2 encryption accounts (Vaultwarden main after 1.37.5): `POST /identity/accounts/register/finish` takes
  `accountKeys {userKeyEncryptedAccountPrivateKey, accountPublicKey, publicKeyEncryptionKeyPair{wrappedPrivateKey,
  publicKey, signedPublicKey}, signatureKeyPair{signatureAlgorithm: "ed25519", wrappedSigningKey, verifyingKey},
  securityState{securityState, securityVersion}}` in place of `keys` / `userAsymmetricKeys`, with no server flag (the
  `pm-27278-v2-password-registration` / `enable-account-encryption-v2-jit-password-registration` flags only tell the
  clients to create V2 accounts). The token's `PrivateKey` is then a COSE `7.` string and `AccountKeys` carries the
  signature key pair and the security state. Every login needs `Bitwarden-Client-Version`, and a V2 account at least
  2026.10.1 (`version_header_missing` / an outdated-client error otherwise). Warren sends exactly 2026.10.1, so this
  constant must not fall behind the server's minimum. e2e `vectors` registers the `v2-*-blob` vectors this way and
  logs in, lists and opens their blob items on every server that can (`testing` today; checked 2026-11-20 on
  1.37.5-baff1cab).
* Attachments in sync and cipher responses (Vaultwarden main after 1.37.5, #7963) carry an unsigned `url` that is not
  served without a token. Warren never reads it: it downloads through `GET /api/ciphers/<id>/attachment/<attId>`,
  which returns a signed URL.

## Vaultwarden main after 1.37.5-baff1cab (reviewed up to 37b3da1b, 2026-12-13)

* Collection permissions (#8075). Warren reads `permissions.delete` for trash and permanent deletion and
  `permissions.restore` for restoring, falling back independently to `edit` when absent. A read-only manager
  can have both grants. The server resolves overlapping assignments and still supplies `viewPassword`.
  A successful `PUT /api/ciphers/<id>/collections_v2` can return `unavailable: true` with a null cipher.
  Warren removes the cached item before refreshing and returns to the list.
* Send controls (#8043). Warren reads enabled policies from `policiesNew` or `policies` at sync, excluding owners
  and admins. Policy 21 uses `whoCanAccess` 0 for any, 1 for password and 2 for specific people. The strongest
  requirement wins. Each recipient must match a domain or subdomain in every applicable `allowedDomains` list.
  The server enforces the current policies on save, including Send type and lifetime limits.
  An admin saves policy 21 with `PUT /api/organizations/<id>/policies/21` and `{ policy: { enabled, data } }`
  (1.37.5 takes the same body, has no type 21 and keeps Send Options in type 7; both pass the e2e step). The
  server mirrors it into types 6 and 7, and sync lists all three in both `policies` and `policiesNew`. With
  `disableSend` false, 6 stays disabled and 7 carries `disableHideEmail`. With mail disabled it refuses `whoCanAccess` 2,
  and `allowedDomains` requires 2. The `vault-collab` e2e group checks a member under a password and shown-email
  policy, from the controls after sync to the Send screen's refusals.

* Sends (#7363): `POST /api/sends`, `/api/sends/file/v2` and `PUT /api/sends/<id>` require `authType` (0 email codes,
  1 password, 2 none; a missing one is a 422) and apply it on every save: `2` drops a stored password, `1` without a
  stored or a new password is refused. Warren sends it (`withAuthType`, offscreen `io.ts`). Selecting email codes
  sends a comma-separated `emails` list with 0 and replaces a previous password. Replacing email codes
  requires a new password (1) and drops the list. Edits can also change `hideEmail` to meet a new policy.
  An edit first reads the Send (`GET /api/sends/<id>`). A change to the recipient list or password presence
  since the editor opened stops the save, even for a text-only edit. The server has no Send revision check,
  so access can still change between the read and write. Older servers
  ignore the field. Vaultwarden 1.37.5 rejects `emails`, as does main with mail disabled. Warren surfaces
  the refusal and never retries as an open link.
* My Items (#7776): a collection with `type: 1` is the user's own default collection of the organization. Warren lists it first under the label "My Items", like the official apps; the server refuses
  adding items to another member's. One that outlived its owner's membership turns shared (`type: 0`) and carries
  `defaultUserCollectionEmail`, which Warren shows as its name, like the official apps.
* Auth requests (#8001) answer `requestApproved: false` instead of `null` while pending, and add
  `requestDeviceIdentifier` / `requestDeviceTypeValue`; Warren treats both as not approved. A move into an
  organization (`/ciphers/<id>/share`) now counts the moved attachments against the organization's storage and can
  fail with "Attachment storage limit exceeded with this file".
* Log in with a passkey (#7968): `GET /identity/accounts/webauthn/assertion-options` → `{options, token}` (webauthn-rs
  JSON with `null` members, which Warren drops before `PublicKeyCredential.parseRequestOptionsFromJSON`), then
  `POST /identity/connect/token` with `grant_type=webauthn`, `token`, `deviceResponse` (the assertion as JSON:
  `id`, `rawId`, `type`, `response.{authenticatorData, clientDataJSON, signature, userHandle}`, base64url) and the
  usual device fields. The answer carries `UserDecryptionOptions.WebAuthnPrfOption {EncryptedPrivateKey,
  EncryptedUserKey}` for a passkey with a key set, and the email only in the access token's `email` claim. The
  server only accepts origins it knows: the official extensions' and `PASSKEY_LOGIN_EXTRA_ORIGINS`, so a server
  for Warren needs `PASSKEY_LOGIN_EXTRA_ORIGINS=chrome-extension://nkaabaakdmjjoplnpijkcnpmenphaikf` (the e2e
  build's id is `dohmhofkhlkcdphkpjfnljokmonbdiio`, `dev/vaultwarden/docker-compose.yml`); otherwise every
  assertion is "Invalid credential". The RP ID is the host of the server's `DOMAIN`, so an IP address cannot work.
  Managing them: `GET /api/webauthn` (`prfStatus` 0 enabled, 1 supported, 2 unsupported; Vaultwarden's response does not
  include `credentialId` or backup eligibility flags, so Warren stores `credentialId` and the authenticator's `BE`
  flag locally in encrypted `private` storage for passkeys added here, displays Synced/Device-bound status in Settings,
  and sends a best-effort `PublicKeyCredential.signalUnknownCredential` when removing a passkey whose `credentialId` is
  known), `POST
  /api/webauthn/attestation-options {masterPasswordHash}`, `POST /api/webauthn {deviceResponse, name, token,
  supportsPrf, encryptedUserKey, encryptedPublicKey, encryptedPrivateKey}` (at most 5, names up to 50), `POST
  /api/webauthn/<id>/delete {masterPasswordHash}`. e2e `webauthn` adds one in the settings and logs in with it
  (`testing`; `latest` has no such routes and the step is left out).
* KDF change (#8046): `POST /api/accounts/kdf` no longer resets the security stamp, so every session survives it
  (a refresh no longer fails with 400). Instead the server pushes `LogOut` with `Payload.Reason = 0` (KdfChange)
  to every device, the one that made the change included, then a settings sync. Warren logs out on that push as on
  any `LogOut`; if it missed it, the next sync compares `userDecryption.masterPasswordUnlock.kdf` with the stored
  KDF and logs out on a difference (`endIfKdfChanged`, `background/vault.ts`), since a master password hash made
  with the stale KDF is refused.
* SSO refresh (#7785): when the identity provider cannot be reached, `/identity/connect/token` with a refresh token
  answers 503 (or the provider's own 5xx) instead of 400 `invalid_grant`. Warren logs out only on 400/401 and keeps
  the session on a 5xx.
* Trusted device encryption (#7769): the token response's `UserDecryptionOptions` is now camelCase
  (`hasMasterPassword`, `masterPasswordUnlock.kdf.kdfType`, …, also `userKeyId`, `v2UpgradeToken`,
  `webAuthnPrfOptions`), and after an SSO login with `SSO_TRUSTED_DEVICE_ENCRYPTION` it carries `trustedDeviceOption`
  for accounts with a master password. A passkey login still adds `WebAuthnPrfOption` in PascalCase, the only member
  Warren reads. Warren doesn't trust devices (no `PUT /api/devices/<id>/keys`) and unlocks with the master password.
* Sends (#8066): a send that isn't the user's (`GET`, `PUT`, `DELETE /api/sends/<id>`, file upload, remove password)
  is a 404 "Resource not found." instead of a 400.
* Server side only: registration can no longer claim an SSO-linked account without a master password (security fix,
  edcbb6a2); Custom members' limits on groups and account recovery (#8027, #8059); WebSocket connections that stop
  reading are closed (Warren's hub always reads).
* Not used by Warren: the organization key id and the V2 upgrade token in account recovery details (#8068), the
  `ssh-ecdsa` feature flag (#8053), `lastActivityDate` on devices (#8030), the events continuation token (#8058).
* Not used by Warren: the `shared-folders` cipher routes (#8025), which only rename the `collections` routes Warren
  uses (and `latest` lacks them); turning on encryption for an existing passkey (`PUT /api/webauthn`);
  the server-side KDF iteration upgrade (#7855); the sync-unlock flags.

## Not yet verified

* Organization custom roles and overlapping group assignments. The `vault-collab` group covers an owner,
  a member with hidden passwords, a read-only member and a read-only collection manager.
* Delivery and redemption of Send email codes, and Send policies that require recipients or allowed domains.
  The local server has mail disabled.
* Round-trip with the official `bw` CLI (contract test b): not done.

## Chromium 156 (verified in Playwright Chromium 156.0.8078.4)

* MV3 extension with `minimum_chrome_version: "156"`, module service worker, CSP
  `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'` loads and instantiates WASM in an
  offscreen document. The shipped CSP is stricter (`object-src 'none'` plus Trusted Types, `src/manifest.json`).
* `chrome.offscreen.hasDocument()` exists (docs: Chrome 150+), used by `src/background/core.ts`.
* Offscreen reasons: no reason fits "hold secrets in memory"; Warren opens the document with `WORKERS` (the crypto
  worker) and `CLIPBOARD` (the timed clear), `src/background/core.ts`.

# Security model and invariants

What has to stay true for Warren to be safe, and where each rule is enforced. Read this before
changing the message bus, the autofill path or the transport: most of these rules are one small edit
away from being silently undone, and several are covered by unit tests.

## Trust boundaries

| Context | Trust | Holds |
| --- | --- | --- |
| Web page (any origin, http and https) | **untrusted** | nothing of ours; can read anything we inject into its DOM |
| Content scripts (`page.js`, `content.js`, `passkey-relay.js`) | semi-trusted, page-adjacent | the browser-reported URL and a fresh nonce for each menu opening |
| MAIN-world shim (`passkey-page.js`) | **untrusted** — it *is* page code | nothing; it only forwards `navigator.credentials` calls |
| `menu.html` / `bar.html` frames | trusted extension page, but framed by a page | item names/usernames for the current origin only |
| Service worker | trusted | encrypted cache, tokens, policy |
| Offscreen document + crypto worker | trusted | master key handles, user key, org keys, decrypted vault |
| Popup / side panel | trusted | decrypted data while open |

The only place keys and plaintext live is the crypto worker (`src/offscreen/worker.ts` + `vault.ts`).
Locking terminates the worker immediately (even mid-Argon2id) and closes the offscreen document, so the
WASM memory that held Argon2id's 64+ MiB and the user key is freed rather than zeroed in place.

## Invariants

1. **Origin, URL, tab and frame always come from `sender`, never from the message.**
   `handlePage`/`handleFrame` (`src/background/inline.ts`) derive the URL from `sender.url` and the tab
   and frame from `sender.tab`/`sender.frameId`. The passkey port uses `port.sender.origin`
   (`src/background/passkey.ts`). Never accept a URL/origin/id from the payload for a security decision.

2. **Every cross-context message is parsed, never cast.** `parseRequest`, `parseCoreRequest`,
   `parsePageRequest`, `parseFrameRequest`, `parsePasskeyCall` (`src/shared/messages.ts`) validate
   shape *and* size. Unknown types are refused; anything a page or a server can make arbitrarily large
   (form values, challenges, credential-id lists, imports) is capped at the boundary.

3. **Filling is triple-checked.** For a login the item must match the site's URL (the one exception: a login
   picked in the popup for another site fills only after the user accepts the "Fill anyway" dialog, as in the
   official client; `fill` with `anyway`, sent by extension pages only; the site is saved to the login only when the
   user picks "Fill and add this site" there). A popup fill names the tab and origin
   the popup showed and is refused once either changed, dialog or not. `page.js` re-checks
   `location.origin` inside the frame both when it collects and when it writes (`src/autofill/page.ts`,
   `executor/fill.ts`). An inline pick rechecks the active field id, form owner, menu kind and
   registration and code status. Login and identity fills stay in that frame and form. For fields
   without a form, the planner uses shared ancestor blocks. Split card checkouts (explicit user-initiated
   card fills only, never logins, identities or custom fields) may fill the iframes of a known payment provider
   (`src/autofill/payment-frames.ts`: Stripe, Adyen, Braintree, ...) scoped to `cc-*` fields only, binding each frame's
   `collect` and `execute` to its own `documentId` and `location.origin`; every other cross-origin frame is refused,
   except those of the origin the user picked the card in (still `cc-*` fields only).
   A sandboxed document keeps the site's address but not its origin (`self.origin` is "null"): it gets no menu and no
   fill. Page-load autofill also refuses any login form that can submit to another site or downgrades `https:` to
   `http:`. The frame reports every origin a form can submit to, its `action` and the `formaction` of each button that
   belongs to it wherever it stands, and a form missing from the report counts as foreign (`submitsElsewhere`,
   `src/background/engine.ts`). A fill the user asked for writes into such a form but never submits it, whatever
   "Submit after filling" says.
   A same-tab navigation or a tab switch between the click and the fill therefore cannot fill another
   site. Popup and gesture fills try the top frame first and, only when it has no form, every frame of the
   tab: the same origin check runs in each one, so a cross-origin iframe returns before it reads a single
   field. A write also re-checks that its field is still on screen, so a field hidden after collection
   gets nothing; a hidden password of a two-step form is only recognised, never filled.

   Before writing text, the executor rechecks editability, visibility, input type and form ownership
   after focus and keyboard events. Cancelling `beforeinput` prevents the write. Autosubmit requires
   a single visible password field, a successful write for each operation and the expected password
   still present after blur. A new-password or registration flow is never submitted by the planner.

   **The autofill engine is separate from the keys.** `src/autofill/{clues,classify,otp,plan,safe-regex}.ts` parses
   page-controlled text in pure TypeScript inside the service worker, never in the offscreen worker. It
   receives field details and the *names* of the values an item has (custom field names included, where `regex=`
   patterns run through the non-backtracking, budget-capped linear-time Thompson NFA in `safe-regex.ts`), and
   answers with field ids and those names; the service worker substitutes the values afterwards. A frame's report
   contains no field value at all. Page details are capped at the boundary (`parsePageDetails`,
   `shared/page-limits.ts`), also when they come back from `chrome.scripting`, and a report the engine cannot use
   fills nothing.

   **"Pick from page" trusts nothing but a real click.** While it runs, content.js swallows the user's clicks in that
   tab, and only trusted events count; it ends on a pick, Escape, a lock, the popup opening again or after 2 minutes. The
   unsaved editor waits in the offscreen worker's memory, never in `storage.*`, and a lock drops it. What
   comes back from the page is a name and an input type, both capped; only a picker the worker started in
   that tab can receive one, and it lands in an editor the user still has to save.

   **Inline unlock.** Opening the locked vault from the inline menu clears any pending fill and
   opens the popup. Filling requires a separate selection. An explicit fill shortcut or context
   menu request can still resume after unlock.

   **Inline verification codes.** A code selection requests only a TOTP after the normal item and reprompt
   checks. The newly collected plan must still target a focused standalone code. A split code requires as
   many characters as there are cells. No custom fields or submit action accompany it.

   **Rules that change what a page can trigger.** A password field a page adds later offers the page-load fill
   as well, once per document: a page's script could already have added it before load. The page-load fill goes
   into the top frame or a frame of the tab's own origin only: any page can frame another site's login form and hide
   it from outside, where the frame's own visibility checks cannot see it. A blocked host is compared without a
   trailing dot (`example.com.` is `example.com`, as for the URI matcher). "Submit after
   filling" is off by default, needs a fill the user asked for (never page load, never a lone code), goes to
   one frame at most, and clicks only a submit button or one that says it logs in. Nothing about autofill is
   downloaded. `data-warren-autofilled` tells a page that a field was filled, which it
   can see anyway from the value appearing.

   **HTTP authentication** (opt-in, `src/background/basic-auth.ts`) answers with nobody watching, so it is narrower
   than any other fill: a login saved for the challenge's exact host and port whatever the match setting, on HTTPS or
   loopback, for a request the site itself made or a navigation no page started (`initiator`). One another site started,
   and one in a frame of another site's page, gets the browser's own dialog. Not covered: a navigation the user did
   start whose server redirects to the device.

4. **An iframe of ours is not an authority.** `menu.html`/`bar.html` are web-accessible, so any site can
   frame them. Each menu opening gets a fresh nonce from `content.js` in the URL fragment inside a
   closed shadow root. A previous menu cannot act on the next field. Each save bar has its own
   token from `showBar`. The worker rejects requests without the current secret. The shadow root's host is a `<div>`
   (`overlayHost`, `src/autofill/inline-trigger.ts`): a page can define a custom element of any other name first, and
   its class would reach the closed root. Resource Timing, which shows a page the full URL of an http frame even there,
   does not list extension frames (checked by hand in Helium, 2026-12-24).

   A frame too small for the menu (a payment form's one-field iframe) has the top frame draw it (`inlineRemote`,
   `src/background/inline.ts`). The nonce goes from the worker to the top frame's content script over
   `chrome.tabs.sendMessage`, never through the page. The top frame finds the asking `<iframe>` by a one-time token
   the field's frame posts to it (exactly one window must have sent it), and keeps the field's box (where the menu hangs) inside
   that iframe's box, so a framed page cannot hang the menu anywhere else on the page. Only the frame the current menu context belongs to may
   ask (`ctx.frameId`); what it lists is still matched to that frame's own URL.

   **Neither frame takes a click it was not seen for (clickjacking).** A page can lay its own element over the
   menu, or make the menu transparent, and have the user click "through" it into a fill. `guardClicks`
   (`src/ui/dom.ts`) watches each frame with IntersectionObserver v2 (`trackVisibility`): the browser itself reports
   whether the frame is covered, transparent or transformed, also from a cross-origin parent. A click counts only
   after the frame has been really visible for 300 ms, and the wait starts again whenever `content.js` moves the menu.
   IntersectionObserver v2 does not see everything: a mask, a clip-path, a narrower host or a 2D translation still count
   as visible. So the host answers for its own shape (`mountOverlay`): any change the page makes to its `style` or
   `popover` closes the menu or the bar, and out of the top layer, where an ancestor could move or cut it, the frame is
   not displayed at all. `tools/smoke-fill.mjs` tries each of these. This is
   what makes listing cards and identities on every site safe (Known gaps).

5. **Only the service worker may talk to the offscreen document.** `sender.url === background.js`,
   `sender.tab` absent (`src/offscreen/offscreen.ts`). Conversely the worker answers only its parent.

6. **Vault secrets are never written unencrypted to disk.** `storage.local` holds the encrypted cache (with saves made
   while the server was out of reach: `outbox`, the cipher request exactly as it would have been sent, see 8e), the
   protected user key, the wrapped PIN, an encrypted generator history, encrypted alias settings and the refresh token
   sealed with the user key (`storeRefreshToken`). The 2FA remember tokens are the exception, see Known gaps. Access tokens, and a typed password waiting in the
   save bar until it expires (5 minutes; 30 for one Warren generated into the page) or the vault locks (one typed while
   locked waits for the unlock the same way, and is matched against the vault only after it), a submitted payment card
   (number and security code) or address waiting in the same save bar (`save:<tabId>`, 5 minutes, offered only while
   unlocked, `src/background/save-form.ts`), and the
   username the open inline menu suggests (`suggest:<tabId>`, tied to that menu's nonce, used once, cleared by a lock) live in
   `storage.session` (memory only), as does the username a
   two-step sign-in's first page took (`ident:<tabId>`, 5 minutes, also while locked; no password); the decrypted
   vault lives in the crypto worker. Both stores are set to `TRUSTED_CONTEXTS` on *every* worker start, so
   content scripts cannot read them.

6a. **What the user does is encrypted too.** Never-save and blocked hosts, last-fill and last-open stamps, generator options,
    the username generator's address and domain, and local login-passkey metadata (credential IDs and backup flags for
    Vaultwarden login passkeys added from this browser) sit in one EncString (`storage.local` "private",
    `src/background/private.ts`); a custom passphrase list in another ("wordlist"), which never goes back to the
    popup. They are read and written only while unlocked (so a locked vault cannot tell a blocked site and offers only an unlock there), writes are serialized, a record that does not decrypt
    is never written over, and logout removes both. Everything we encrypt ourselves (these, generator history,
    alias settings, the stored PIN) is padded to fixed blocks first (`src/background/seal.ts`), like the
    official clients' padded packer, so a ciphertext's length does not give away a password's or PIN's length
    or a record's size; values from older builds are re-padded on the next unlock. Clear text left by older builds moves in on the next unlock
    and is deleted only after the encrypted copy is written. In memory, the service worker caches the decrypted policy
    record (`blocked`, `neverSave`, `generator`) and only the ready alias vendor name (never alias API tokens) keyed by
    `lockEpoch()` and ciphertext, and clears both synchronously on `lockNow()` (`private.ts`, `alias.ts`). The vault list's searches and filter choices stay only in the crypto worker's memory (`vaultFilters`, `src/offscreen/worker.ts`; up to 32 for the popup and 32 for the side panel, each field capped in `src/shared/filter-memory.ts`) and end with the worker on lock; they are never written to storage. Clear text that stays, because it is needed while
    locked or before the first render and says nothing about the vault: `settings` (lock, autofill and UI
    switches), server URL, account email, device id, and in the extension's `localStorage` only the theme, popup width, compact and animation switches, the
    list's sort order, the notes formatting switch and whether "Recently opened" is shown.

7. **The server is not trusted with URLs.** `http://` is refused except for loopback
   (`src/shared/url.ts`), the API client sends `credentials: "omit"`, `redirect: "error"`, and an
   attachment download URL must be on the configured server (`src/transport/vault.ts`). Response bodies
   are bounded (`readBytes` in `src/transport/http.ts`). The one server-supplied URL that leaves the server is Duo's
   authorize URL: it opens only if it is `https://api-<id>.duosecurity.com|duofederal.com/oauth/v1/authorize` (the
   clients' own check), and the result is read only from the tab Warren opened, on the configured server's
   `duo-redirect-connector.html` (`duoUrl`, `duoTabUpdated` in `src/background/account.ts`). The one server page
   Warren frames, `webauthn-connector.html` for a security-key second factor, is sandboxed without top navigation
   (`webauthnBox` in `src/ui/popup.ts`): it cannot replace the popup or its tab with a page of its own.

7a. **The server cannot weaken the KDF below what this browser has seen, nor below a fixed floor.** It chooses the
    account's KDF (prelogin and token response) and receives the hash the KDF produces, so a hostile server could ask for PBKDF2 at 5000 iterations and crack the master password
    offline. Every KDF from the server passes `guardKdf` (`src/background/account.ts`, rules in `kdf.ts`) before a hash
    made with it is sent or stored: the strongest KDF an account was seen with on this browser is kept per
    SHA-256 of `kdf|<server>|<email>` (also after logout), and a weaker one is refused unless it is still a safe
    setting (PBKDF2 600 000, Argon2id 64 MiB x 3), which lets a user lower a very high KDF on purpose. Anything below
    OWASP's Password Storage minimums (PBKDF2-SHA256 600 000 iterations, Argon2id 19 MiB x 2; `PBKDF2_MIN`,
    `ARGON2_MIN`) is refused outright, also on a first login with no floor yet, and settings flag any KDF below the
    safe setting. On a first login a hostile server can therefore pick nothing weaker than those minimums. The price:
    an account set below them in the web vault (PBKDF2 100 000 from before 2023, Argon2id 16 MiB x 2) cannot log in
    until its KDF is raised.

8. **2FA state is scoped and short-lived.** Remember-device tokens are keyed by a SHA-256 of `<server>|<email>` (no clear-text email left after logout) so
   they are never replayed to another server; a pending 2FA login holds a master-key handle, so an
   abandoned attempt is freed when it expires, by an alarm that needs no open popup (`PENDING_ALARM`).
   `popup-state.ts:setState` drops the two-step code and remember choice on leaving the challenge.
   With Limit sign-in storage enabled, `passwordLogin` ignores stored tokens, `submitTwoFactor`
   declines remember-device and `completeLogin` discards even an unsolicited token. `setSignInStorage`
   checks for a persistent PIN. `updateSettings` saves the preference and empties the remembered
   token map in one storage write. The user must remove any persistent
   PIN first. `setPin` then allows session PINs only. Disabling the setting restores no tokens.

8b. **Every unlock path ends in the same place.** Master password, PIN and biometrics all go through
    `afterUnlock` (`src/background/account.ts`), which sets `unlocked` and arms the auto-lock, so no path
    can unlock without the lock timer. A lock always wins over work in flight (`src/background/lock.ts`): `lockNow`
    bumps `lockEpoch` first, and every login, unlock, re-prompt grant, fill, save bar, field picker, editor draft, passkey save and
    vault cache write takes the epoch before its first await and checks it synchronously right before each write or
    send (`assertEpoch`, `checkEpoch`), so no lock slips in between; an unlock a lock overtook locks again instead.
    `replyToRequest` captures the epoch on arrival and checks it before a read starts and before
    replying. This includes exports queued behind another request. `readItemSecret` uses the same
    `requireReprompt` check as edits and attachments before fetching an item or TOTP.
    Account changes (login, SSO, logout, server change) bump a second counter, `ownerEpoch`: server credentials and
    caches outlive a lock but not their account, so a refresh, the push hub and an SSO callback check it before they
    send or store. Every server call takes the server and the access token together from `auth()`, read under one
    owner, so a token never goes to a server or account it was not issued for. A logout or login also ends an SSO
    login still waiting for its callback. PIN and biometric material is stored only as a *wrapped* user key
    (`storage.local`, removed on logout); the PIN is additionally limited to 5 attempts per session.
    Re-arming or migrating the PIN's Argon2id key after unlock runs in the background behind vault loading under the
    same `lockEpoch` guard, so a lock drops it immediately without ever disturbing a newer session.
    Biometric unlock uses WebAuthn's PRF extension with `userVerification: "required"`, an RP ID of the
    extension origin and a random salt, and refuses authenticators without PRF instead of degrading to
    "biometrics as a UI gate".
    Log in with a passkey (Vaultwarden after 1.37.5) is the server's `webauthn` grant: the RP ID is the server's
    domain, which the popup may claim through its host permission (Chromium 122+), and the server accepts the
    assertion only from an origin its admin listed in `PASSKEY_LOGIN_EXTRA_ORIGINS`. Warren may claim every host it
    reaches, so options naming any RP ID but the server's own hostname are refused (`ownRp`, `account.ts`), and a
    login assertion goes only to the server that issued its challenge. It opens the vault only with a
    passkey's PRF output (`userVerification: "required"`, the Bitwarden salt SHA-256("passwordless-login")): that
    output goes from the popup to the crypto worker and is never sent anywhere; the assertion sent to the server is
    rebuilt field by field without the extension results, at the message boundary too (`passkeyAssertion` and
    `passkeyAttestation` in `messages.ts`). The worker unwraps the
    passkey's key set as the SDK's `RotateableKeySet` (RSA private key under the PRF key, user key under its public
    key, `unlock_with_passkey` in `api.rs`) and ends in `completeLogin` like every other login. A passkey without a key
    set is refused, not half-logged in. Adding one asks for the master password (the server checks its hash) and
    stores only the wrapped key set on the server; adding and removing one take the lock epoch before the unlocked
    check and send nothing after a lock.
    The popup follows the same rule on screen: a screen change lands a frame later (a view transition), so each
    render carries a sequence number and a change a newer render (a lock) overtook is dropped instead of drawing
    the vault over the lock screen (`render` in `src/ui/popup.ts`). A lock or login screen never animates.

8c. **Device approvals show the phrase and use the server's key.** "Log in with device" sends the user key to
    whoever holds the request's private key, so approving needs the unlocked vault and an explicit click on a
    screen that shows the fingerprint phrase (account email over the requester's public key, the same phrase the
    requesting device shows): the approval screen, or the heads-up card at the top of the popup, whose Approve
    answers the one request whose phrase it shows (`src/ui/notices.ts`). That request stays on the card whatever the
    server lists before it; one that takes its place unanswered offers only Review. The key is wrapped for the public key fetched from the server for that request id,
    never one supplied by a message, and only if that key gives the phrase the popup showed (`answerLoginRequest`),
    so a server cannot display one key and swap in its own for the approval. A push notification only announces a
    request; it never approves one. The requesting side keeps its RSA private key in the WASM only (RustCrypto, not
    WebCrypto), single use, dropped by the lock and when the request is cancelled or expires (`cancelTwoFactor`).
    Hub messages are capped at 64 KiB.

8d. **Emergency access follows the same rules.** Confirming a trusted contact sends the user key wrapped for their
    public key, so it needs the unlocked vault and a click on a screen that shows their fingerprint phrase (their user
    id over the key); the key is fetched from the server for that grant and must give the phrase shown
    (`emergencyConfirm`, `src/background/emergency.ts`). As grantee, a grantor's vault is decrypted in the crypto
    worker with their key wrapped for this account, kept only for that view and dropped by the lock; their key never
    joins this account's session (`emergency_view`, `crates/core-wasm/src/api.rs`); a key that opens none of their items
    is refused. A takeover derives the new master
    key with the KDF the server reports, which must pass the same floor as a login (invariant 7a).

8e. **An offline save never overwrites a newer copy and never goes to another account.** A save of a personal item
    whose request found no server (no answer, or a proxy's 502/503/504) waits in `storage.local` `outbox` as the
    ciphertext request it was, and the vault shows it (`background/outbox.ts`). Organization items and new items with
    collections never wait. The next sync sends the queue before storing what it fetched, with the account's own
    token and user id, only while the account that queued it is still the one signed in (`ownerEpoch`). A logout nobody
    chose (the timeout action, a session the server ended, wrong PINs) keeps the queue, still ciphertext and with no key
    left on disk, beside a SHA-256 of `outbox|<server>|<user id>|<wrapped private key>` (`outboxOwner`): the next login
    keeps it only when that matches, so another account, or this one after its user key was rotated, never sends it
    (`dropCache`, `src/background/account-core.ts`). The user's own logout deletes it, and its button says how many
    changes go. An edit keeps its `lastKnownRevisionDate`: the server refuses it if the
    item changed meanwhile, and the save is then kept as a new item with an in-app notice; a later offline edit of
    the same item keeps the first one's revision, so it never overwrites another device's change unseen. A save whose
    name ciphertext the server already holds (an attempt landed after all) is not sent twice, and an earlier one that
    landed is edited instead of created again. Any other server-side change to a waiting item (trash, archive,
    attachments, collections, move to an organization, a passkey) first sends the queue and is refused while the item
    still waits. A save the server refuses outright (4xx, not a conflict) leaves the queue with a notice; a server error
    keeps it for the next sync.

9. **Origin keys are best effort, never fatal.** One undecryptable organization key must not make the
   personal vault unreadable (`crates/core-wasm/src/api.rs` `set_org_keys`, plus the `try/catch` in
   `loadVault`); affected items surface as undecryptable instead.

10. **Decryption failures are isolated per item.** `decrypt_list`/`decrypt_folders`/`decrypt_send_list`
    report per-item failures instead of failing the batch, and a failed item is never matched or filled. An export
    with an undecryptable personal item is refused rather than silently incomplete.

10a. **A login's URIs are bound to it, when it has its own key.** Field MACs do not stop a server from moving one
    ciphertext into another field, or from one item into another: they all share the user key. For an item with its
    own key, a URI whose `uriChecksum` (SHA-256 of the URI, encrypted with the item) does not match is dropped on
    decrypt, as upstream does (`crates/core-wasm/src/cipher.rs`), so a server cannot point that login at another site.
    Every item Warren creates gets a fresh key of its own (`add_key`, used by `prepareSave` for new items, clones and a
    passkey's new login, and by imports), and an item another client made without one gets it at its next edit here,
    unless it has attachments: their keys would have to be wrapped again. Until then its fields stay unbound (Known gaps).
    An edit is refused when the item's owner changed since the editor opened it (`assertWritableOrg`,
    `src/offscreen/vault.ts`), so a personal item is never encrypted for an organization a sync put it in. An item's type
    is not encrypted either: the type each wrapped key was first seen with is kept per account, also over a logout, and
    an item that carries the key with another type is not taken (`dropRetyped`, `src/background/item-types.ts`), so a
    login with a key of its own cannot come back as a card, which is offered on every site. An edited Send keeps its key: the server's copy under another one is refused
    (`refreshSend`, `src/offscreen/io.ts`).
    A URI's match type is not encrypted in the protocol, and the checksum covers only the URI, so a server can turn
    `https://bank.test` into an unanchored regular expression that matches any page containing that text. A login
    matched only through a regular-expression URI is therefore flagged (`regexOnly`, `loginMatch` in
    `src/offscreen/vault.ts`; a null match falls back to the default, so a regular-expression default counts too).
    Server-supplied equivalent domains (`domains` in `/api/sync`) are also sent in plaintext without a MAC, and a login
    matched only through one is flagged too (`equivOnly`). The other match types cannot reach another site (StartsWith
    ends at a URL boundary). A flagged login (`isDirect` in `src/shared/types.ts` is false) is still listed in the popup
    and the context menu, but filling it takes the "Fill anyway" dialog of a login saved for another site
    (`resolveFillTarget`, `src/background/autofill.ts`). The inline menu, which the page opens, never lists a
    regular-expression match; an equivalent-domain one names the site it was saved for and asks before it fills
    (`askSite`, `src/ui/menu.ts`). Page-load autofill, "fill the first match" (shortcut, context menu parent entry), HTTP
    authentication, the save/update bar, "Save login from this page", the logins a new passkey can join, the passkey
    upgrade after a fill and the lookalike warning never count it as a match.
    An address saved without a scheme means https (`uriMatches`, `src/autofill/match.ts`): like an https one it does not
    match a cleartext page, loopback aside, so a network attacker who serves the site over http is not offered the login.

10b. **A V2 account's state is verified, and cannot be downgraded.** As the SDK's `set_to_context`: a V2
    (XAES-256-GCM) user key opens a session only with its signing key, signed public key and signed security state,
    and both signatures must verify with that signing key (`crates/core-wasm/src/api.rs` `open_session`); a V1 user key
    with a V2 state is refused too. A server can therefore neither leave the state out, nor swap in another account's,
    nor lower the security version, which decides how personal items are written. A blob item is authenticated as a
    whole by its data envelope (`blob.rs`), so it needs no URI checksums.

10c. **Keys the server hands out are compared with what was seen here.** The user key of a "log in with device" answer and
    organization keys are wrapped for the account's public key, unsigned, so anyone who knows that key, the server
    first, can make one. `src/background/account-pins.ts` keeps, per account (hashed, over a logout), the SHA-256 of the
    account's RSA public key and its highest security version, from each session a secret of the user's opened (master
    password, PIN, biometrics, passkey). A device login must give the same RSA key, whose private half opens only with
    the real user key; with nothing to compare it asks for a master-password login first. No login or unlock takes the
    account below that version, so an old V1 answer cannot undo an upgrade to V2. An organization keeps the first key it
    was seen with, wrapped by the user key (`set_org_keys`, `crates/core-wasm/src/api.rs`): another one is not used, a
    notice says so, and only the user's own logout makes the next login take it.

11. **Passkeys are bound to the origin.** `checkRpId` requires the RP ID to be the origin's host or a
    registrable parent, on a secure origin, and never a public suffix — including when the page's own
    host *is* the public suffix. An IP address has no parent: it is only ever its own RP ID. For WebAuthn L3 Related
    Origin Requests (`https://` origins only), `resolveRpId` (`src/background/passkey.ts`) fetches
    `https://<rpId>/.well-known/webauthn` with `credentials: "omit"`, `redirect: "error"`, `referrerPolicy: "no-referrer"`
    and a 64 KiB cap, enforcing the 5-distinct-eTLD+1-label limit (`parseRelatedOrigins`); the crypto worker still
    enforces `checkRorRpId` (HTTPS origin, non-IP, non-public-suffix RP ID) before any candidate lookup or signing.
    The service worker runs the check before any window opens and hands a failing call to the browser; the worker
    checks again before it signs. The answers are cached per asking origin, so no site can time what another asked. An
    Immediate UI sign-in (`uiMode: "immediate"`, with legacy `mediation: "immediate"` fallback), which opens no window
    when nothing matches, requires transient user activation (enforced in the isolated relay `passkey-relay.ts`) and goes
    to the browser when it names credential ids or passes an `AbortSignal`: a page cannot probe which credentials the
    vault holds. When Immediate UI also passes `password: true` in a top-level or same-origin context (`!topOrigin`),
    Warren offers direct (`isDirect`, invariant 10a) saved logins alongside passkeys and returns a `PasswordCredential`
    only after the user picks one, enforcing the same reprompt and `lockEpoch` checks. The relay refuses a modal sign-in
    window for a page out of focus, or again within 10 seconds of the last one without a click or key press (`nagging`,
    `src/autofill/passkey-relay.ts`). Passkey scripts are declared statically in `src/manifest.json` (`world: "MAIN"` and
    isolated relay) so early page scripts cannot race registration. Signing happens in the worker, and the private key never leaves it: `getCipher`
    hands out items without `keyValue` and `prepareSave` restores it from the same item only
    (`src/offscreen/passkey-keys.ts`), so a clone does not copy a passkey. A new passkey is put into its item and
    encrypted in the worker (`passkeyCreate` answers with the ciphertext), so its key is never in the service worker.

    A call from an iframe is served only when the page's permissions policy lets that frame use WebAuthn
    (`document.featurePolicy`, read by the relay in the isolated world); otherwise the browser gets it. The RP ID is
    checked against the frame's own origin. The relay reports `location.ancestorOrigins`; the worker accepts them only
    when the last is the tab's origin as the browser reports it, and they decide nothing but `crossOrigin` /
    `topOrigin` in clientDataJSON, which the RP checks. A conditional create from a cross-origin frame is refused.

11a. **The unlocked vault is the user verification.** As in Bitwarden's own clients, a passkey made or used through
    the approval window or the inline menu carries UV: the user verified themselves when they unlocked the vault
    (master password, PIN, biometrics), and Warren asks for nothing more per request, whatever `userVerification` the
    RP sends. A locked vault is unlocked first. An item with master password reprompt still asks for it (the grant is
    per item). The silent upgrade (11b) sets neither UP nor UV (`src/background/passkey.ts`).

11b. **A passkey is saved without asking only as an upgrade of a sign-in Warren just did.** Conditional create
    (`mediation: "conditional"`, the automatic passkey upgrade) is the one WebAuthn call that needs no gesture and opens
    no window, so any page script can make it. `conditionalCreate` (`src/background/passkey.ts`) accepts it only within
    5 minutes of a login fill the user asked for in that tab (popup, shortcut, context menu, inline menu; a page-load
    fill and a "Fill anyway" of another site's login do not count), for the same origin, the same username, into that very login, which must be editable, not
    flagged for re-prompt and without a passkey yet; once per fill. It sets neither UP nor UV, a notification says it
    happened, and every refusal is the same NotAllowedError. Any passkey request that fails inside Warren (locked,
    offline, a server error) answers the page with that same message, never the reason.

11c. **A page's Signal API call changes names only.** `signalCurrentUserDetails` (no gesture, no window) renames
    the passkeys of the page's own RP ID (checked like any call) for that user handle, in editable items of an
    unlocked vault: `userName` and `userDisplayName`, nothing else. `signalUnknownCredential` and
    `signalAllAcceptedCredentials` never delete or hide a passkey (any page script could call them): the worker,
    after the same RP ID check, names the items whose passkey for that RP ID the site disowns (and, for
    `signalAllAcceptedCredentials`, those it still accepts). Warren adds an in-app notice per disowned item (no system
    notification, at most one open notice per item, rate-limited like renames), deprioritizes flagged passkeys in the
    chooser with a warning label without hiding them, and shows a review banner on the item view so the user can remove
    the passkey or dismiss the notice. Notices clear automatically when `signalAllAcceptedCredentials` re-accepts the
    credential or when the passkey is used, replaced, removed, or trashed. Locked: nothing happens.

11d. **PRF output is derived, never stored, and stays Warren's.** The Bitwarden `fido2Credentials` model has no
    per-credential secret, so the `prf` extension's key is HMAC-SHA-256 of the passkey's own private key with a fixed
    label (`offscreen/fido2.ts:prfResults`), then HMAC of SHA-256("WebAuthn PRF" ‖ 0 ‖ input) as the spec's
    hmac-secret salt. The output reveals nothing about the private key, is the same on every Warren install that
    syncs the item, and is only computed for a request that already passed the assertion checks (RP ID, user
    presence, re-prompt). The official Bitwarden apps return no PRF for vault passkeys: a site that encrypts data
    under a Warren PRF result gets no result there (it sees `prf` unsupported, never a wrong key).

12. **Rendered data is text, not markup.** No `innerHTML` anywhere; the `h()` helper sets properties
    from static keys and `textContent` for values, so vault, server and page strings cannot become
    markup. External links are restricted to http(s) (`webUrl`). The extension pages' CSP requires Trusted
    Types, so the browser itself refuses an HTML or script sink; the only policy (`warren`, `src/offscreen/offscreen.ts`)
    creates the crypto worker's URL and refuses any origin but the extension's.

13. **Clipboard copies are cleared on a timer** (1 minute by default), and the clear is armed only when the write
    actually happened — never after a failed copy that would otherwise erase the user's clipboard. The clear
    first reads the clipboard (`clipboardRead`, in the offscreen document, at that moment only) and leaves it
    alone when it holds something else than what Warren copied; the text read is hashed, compared and dropped.
    What is kept to compare is a SHA-256 of the copied value in `storage.session` (memory only), removed by the
    clear. If the clipboard cannot be read or the hash is gone, it is cleared as before.

14. **Locking tears down in-page UI.** Auto-lock, logout and login call `lockNow`, which closes the
    inline menu and save bar in every tab: those frames show decrypted item names, so they must not
    survive the lock. The messages are sent, never waited for: a page that never yields would otherwise stop a logout
    before it wipes the account. For the same reason nothing in the shared request queue waits for a page longer than
    a second to close a menu, or at all to show or hide the save bar. A page going into the back/forward cache, which that message cannot reach, removes both on
    `pagehide` (`src/autofill/content.ts`). The popup/side panel follow the session in `chrome.storage.session` and drop their
    decrypted state on the same event.

15. **A password the organization hides is not shown.** An item in a "Hide passwords" collection (`viewPassword:
    false`) leaves the worker without its password, hidden custom fields and password history (`getCipher`,
    `src/offscreen/hidden-passwords.ts`), and `prepareSave` puts the stored ones back whatever the popup sent, so
    a member can neither read nor change them; the save bar never offers such a login (`src/background/inline.ts`).
    Autofill still writes the password into the page, as in the official clients: the setting keeps it off the
    screen and the clipboard, it cannot keep it from a page the user fills.

## Cryptography direction

Rules for every new or changed piece of cryptography. Within what Vaultwarden can read, they aim to put
password hardness and post-quantum safety first. A change that breaks one of them needs a written reason here.
Post-quantum is a goal, not something Warren provides today: stored data is protected by AES-256 (rule 5), but
organization keys and log in with device rest on RSA-2048, and the only post-quantum protection in transit is
the TLS proxy the server admin runs (rule 8), which Warren cannot see or check.

1. **Argon2id for every secret derived from something a person types.** Keys only Warren reads (today the PIN key,
   `PIN_KDF` in `src/shared/constants.ts`) use Argon2id with our own parameters, never the account's. No new PBKDF2,
   scrypt or bcrypt. Where the protocol fixes the KDF (the account master key, chosen on the server; Send access
   passwords, PBKDF2 by spec) we follow it and steer the user to Argon2id (the PBKDF2 notice in settings).
2. **Parameters are tuned for current hardware and only go up.** Use as much memory as an unlock in the WASM worker
   allows on a current mid-range laptop at about one second, and never less than RFC 9106's second recommended
   setting (64 MiB, 3 passes). Review them once a year against RFC 9106 and OWASP. Set in 2026-11 (`PIN_KDF`
   256 MiB x 3; safe floor 64 MiB x 3 and PBKDF2 600 000, `kdf.ts`); next review due 2027-11. The server-side range
   checks (`kdf_from_params`) follow upstream's floors and are never lowered.
3. **High-entropy inputs need no slow KDF.** Random keys and WebAuthn PRF output go through HKDF. Argon2 adds nothing
   there.
4. **Every stored wrapped secret records how it was made**, for example the `EncString` type or `pinKdf`, so a stronger
   setting can re-wrap it on the next unlock (see `afterUnlock`). No new storage format without a version marker.
5. **Symmetric keys are 256 bits, authenticated** (AES-256 with HMAC-SHA256 or an AEAD). A quantum computer only
   halves them, so they stay safe. No new 128-bit keys.
6. **No new classical-only public-key cryptography.** New key exchange or encryption is hybrid (X25519 + ML-KEM-768,
   FIPS 203) or pure ML-KEM. New signatures are hybrid with ML-DSA (FIPS 204), or pure ML-DSA. RSA-2048 (organization
   and sharing keys, log in with device) and ES256/ES384 (passkeys) remain only because the protocol and relying parties
   require them.
7. **Post-quantum comes through `bitwarden-crypto`, never a scheme of our own.** A private format would cut Warren off
   from Vaultwarden and the other clients. When upstream ships post-quantum account keys (V2 accounts, COSE keys;
   the pinned crate already has ML-DSA-44 signing), adopt them in the first `UPSTREAM_SYNC` that Vaultwarden
   supports.
8. **Transport:** run the server behind a TLS 1.3 proxy that negotiates the hybrid X25519MLKEM768 group. Chromium
   offers it by default. Plain http is allowed only on loopback (invariant 7).
9. **No hand-rolled primitives.** Use `bitwarden-crypto` and RustCrypto crates inside `crates/core-wasm`. WebCrypto
   is used for hashes that involve no key, and for one thing more: passkeys' ES256 (P-256) keys are made, imported
   and used for signing with WebCrypto in the crypto worker (`src/offscreen/fido2.ts`), as are ES384 (P-384) keys (made
   only when the server turns on `p384-passkeys` and the site accepts ES384), and never leave it (invariant 11).

## OWASP Cheat Sheet Series

Checked against the [OWASP Cheat Sheet Series](https://cheatsheetseries.owasp.org/) on 2026-11-07, every sheet that
applies to a client: from the connections Warren makes to how it stores settings. Review it together with the
KDF parameters (Cryptography direction rule 2), next due 2027-11. "Meets" means the rule in the right column is how
Warren meets it. "Partial" means part of the rule is met and the rest is out of Warren's reach. "Gap" means Warren falls
short on purpose. Either way the reason is given here or in Known gaps.

| Cheat sheet | Status | How Warren meets it, or why not |
| --- | --- | --- |
| Browser Extension Vulnerabilities: insecure message passing | Meets | Every listener checks `sender.id === chrome.runtime.id` and takes URL, tab and frame from `sender` (invariant 1). Every message type is allow-listed and validated (invariant 2). Content scripts count as less trusted than extension pages. |
| Browser Extension Vulnerabilities: permissions overreach | Gap | `https://*/*` and `http://*/*` are needed to autofill any site (Known gaps). `privacy` (default manager) and `webRequest` + `webRequestAuthProvider` (opt-in HTTP Basic/Digest auth on HTTPS and loopback only, never proxies, `basic-auth.ts`) are optional permissions requested only when the user enables their setting. `activeTab` only for the QR scan of the visible tab (ARCHITECTURE.md). No `tabs`, no `externally_connectable`. `incognito: spanning`: private windows only once the user turns on "Allow in Incognito", and then they share the one unlocked session (no second copy of the keys). |
| Browser Extension Vulnerabilities: XSS, code injection | Meets | No `innerHTML`, `eval` or remote code. The extension-page CSP is `script-src 'self' 'wasm-unsafe-eval'` with required Trusted Types (invariant 12). DOMPurify is not needed because no HTML is ever built from data. |
| Browser Extension Vulnerabilities: CSP | Meets | `content_security_policy.extension_pages` is `script-src 'self' 'wasm-unsafe-eval'; object-src 'none'` plus required Trusted Types. `'wasm-unsafe-eval'` allows compiling the bundled WASM only, never eval of JS. |
| Browser Extension Vulnerabilities: insecure storage | Meets | Secrets in `storage.local` are encrypted. Short-lived ones are in `storage.session`, restricted to `TRUSTED_CONTEXTS` (invariants 6, 6a). The exceptions are listed in Known gaps. |
| Browser Extension Vulnerabilities: DOM and prototype data skimming | Meets | Nothing secret goes into the page's DOM or main world. The inline menu and save bar are extension iframes, which the page cannot read. The secret in the menu's URL fragment travels inside a closed shadow root and only authenticates the frame (invariant 4). The main-world passkey shim only forwards calls; it holds no keys and makes no decisions. The page gets a fill or a signature, never the vault. |
| Browser Extension Vulnerabilities: malicious updates, dependencies | Meets | Self-update needs a signed CRX and a signed tag. Actions are pinned by SHA, and builds use lockfiles. Dependency checks run on relevant changes, full CI runs and releases, and every release carries signed provenance (Known gaps, `docs/UPDATES.md`). |
| Password Storage, Cryptographic Storage: password KDFs | Meets | No hash of the master password is made below OWASP's minimums (PBKDF2-SHA256 600 000, Argon2id 19 MiB x 2), also on a first login (invariant 7a). Warren's own KDF (`PIN_KDF`, 256 MiB x 3) and the safe setting (Argon2id 64 MiB x 3) are well above them. The algorithm and parameters are stored with every wrapped secret (Cryptography direction rule 4), as OWASP asks. |
| Cryptographic Storage, Key Management: algorithms, keys, randomness | Meets | All symmetric encryption is AES-256 with encrypt-then-MAC, and every key is 256 bits. RSA uses OAEP and is used only where the protocol requires it. Keys are random from a CSPRNG (RustCrypto or WebCrypto) and never hardcoded; `Math.random` is not used. Each key encrypts only keys of equal or lower strength, and each item has a key of its own (invariant 10a). Keys never leave the crypto worker. A lock destroys them by ending the worker, because WASM memory cannot be reliably zeroed (Trust boundaries). |
| WebSocket Security | Gap | The connection uses `wss://` everywhere except loopback, and messages are size-capped at 64 KiB (invariant 8c). The access token is in the query string, against OWASP, because the Bitwarden hub protocol requires it (Known gaps). |
| Clickjacking Defense | Meets, by other means | `menu.html` and `bar.html` must be framable by any site, so `frame-ancestors 'none'` cannot apply. A click counts only after IntersectionObserver v2 has reported the frame as really visible for 300 ms (invariant 4). The two actions OWASP treats as high risk need more than a click: filling another site's login needs the "Fill anyway" dialog, and a re-prompt item needs the master password. |
| Multifactor Authentication | Partial | 2FA is enforced by the server. Warren keeps remember-device tokens per server and account (invariant 8), but they sit on disk in clear text (Known gaps). A passkey reports UV from the vault unlock, as Bitwarden's clients do (invariant 11a). |
| Software Supply Chain, CI/CD Security | Meets | Pinned actions, `zizmor`, lockfiles, signed tags, a signing job that runs no package code, and SLSA provenance via Sigstore (Known gaps, updates entry). Gitleaks scans new commits on scoped runs and the whole history on full runs and blocks the `ci` gate (`.gitleaksignore` lists known test fixtures). Every release carries a CycloneDX SBOM made by syft (image pinned by digest, mounted read-only; the signing job takes the file from outside its checkout) from `Cargo.lock` and `package-lock.json`, attested like the other files. The npm packages are build tools only: nothing from npm is bundled into the extension. |
| Session Management | Partial | The access token is only in `storage.session` and the refresh token is on disk only sealed (invariant 6). Auto-lock is 15 minutes by default (1 minute to 4 hours, or on browser restart; `AUTO_LOCK_CHOICES`), and a late alarm cannot extend it. Lock drops the keys and the decrypted vault; logout also drops every token (invariants 8b, 14). The gap is on the server: Vaultwarden has no token revocation endpoint (`/identity/connect/revocation` answers 404), so logout cannot end the session there (Known gaps). |
| Authentication | Meets | The master password is sent as typed: not trimmed, not truncated, full Unicode, and only over TLS (invariant 7). Actions OWASP counts as sensitive ask for the master password again: export, re-prompt items, and a passkey that needs UV. Approving another device needs the unlocked vault and the fingerprint phrase (invariant 8c). The PIN allows 5 tries per session. Account lockout and generic login errors are the server's job. |
| Passkey Security | Meets | Secure origins only. The RP ID must be the origin's host or a registrable parent, never a public suffix (invariant 11), and comes from the browser-reported origin, never the page (invariant 1). UV comes from the vault unlock (invariant 11a). Page-supplied options are capped (challenge 64 KiB, credential-id lists), and Warren keeps no logs of challenges or credentials. |
| HTML5 Security: postMessage, storage, workers, links | Meets | Every `message` listener that acts on data checks `ev.source`, and the popup's WebAuthn connector also checks the server's exact origin. The passkey shim posts with `"*"` only to its own window, and only what the page receives anyway. The menu's `"moved"` message only delays clicks. The menu's `"warren:back"` (Escape in the list) is acted on only when `ev.source` is the menu frame's own window, and only closes the menu and refocuses its field; its `menuHeight` (the generator panel) likewise, and only resizes that frame, up to 480 px. `localStorage` holds UI preferences only (invariant 6a). The crypto worker parses every request (`parseCoreRequest`) and runs no code it receives. Links get `rel="noopener noreferrer"` and open through `chrome.tabs.create`. |
| DOM Clobbering, Prototype Pollution | Meets | Extension pages build no HTML from data, so there is nothing to clobber there (invariant 12). Content scripts run in the isolated world, where the page's prototypes are not ours. A page that clobbers its own DOM can only break filling on itself, because every write re-checks origin and visibility (invariant 3). Server and page JSON goes through `JSON.parse` and validators that copy known keys only. The hub parser builds its objects with `Object.create(null)`. |
| Transport Layer Security, Pinning | Meets | The browser validates certificates and Warren offers no bypass. Plain http works only on loopback (invariant 7), and the hybrid post-quantum TLS group is recommended (Cryptography direction rule 8). No pinning, as OWASP advises for anything but native apps: Warren does not control the self-hosted server's certificate. |
| Secrets Management (in memory) | Partial | Keys and the decrypted vault live only in the crypto worker. Lock ends the worker, so its WASM memory is freed (Trust boundaries). JavaScript strings cannot be zeroed. A typed master password or an opened item stays in the popup's heap until garbage collection, but the popup drops it on lock (invariant 14). |
| Logging, Error Handling | Meets | No telemetry and no remote logging. `console` gets error objects only, never tokens, keys or vault values. Server error texts shown to the user are cut to 500 characters (`errorMessage`), and an HTML error page is never shown. |
| Input Validation | Meets | Allow-list validators at every boundary: unknown message types and choices are refused, and sizes and counts are capped (invariant 2, `page-limits.ts`). Response bodies are bounded (invariant 7). Regexes from page or vault data run on linear-time engines: the budget-capped Thompson NFA in `src/autofill/safe-regex.ts` for custom fields, and `regexTest` in core-wasm for URI matching. |
| Transaction Authorization | Meets | What the user approves is what happens. A popup fill names the tab and origin it showed (invariant 3). A device approval shows the fingerprint phrase of the key it wraps for (invariant 8c). Filling another site's login needs the "Fill anyway" dialog. Every grant is checked in the service worker, not in the UI. |
| Third Party JavaScript, NPM Security | Meets | No remote scripts and no CDN. Nothing from npm is bundled: the npm packages are build tools only. `npm ci` with `ignore-scripts=true` (`.npmrc`), so no package's install script runs. Lockfiles, `npm audit`, and an SBOM with every release. |
| Cross-Site Request Forgery | Meets | Server calls use a bearer token in the `Authorization` header and `credentials: "omit"`, so no cookie or ambient session can be ridden. |
| Server Side Request Forgery | Meets | Warren only talks to the server the user configured. API calls and attachment downloads refuse redirects, and an attachment URL must be on that server (invariant 7). Alias services refuse redirects as well. Website icons follow the server's redirect on purpose (Known gaps). |

## Known gaps

- **The refresh token is on disk only sealed with the user key** (`storeRefreshToken` in
  `src/background/account.ts`), so a copied profile cannot reach the server with it. The price: after a browser
  restart a locked vault neither syncs nor receives push until the first unlock. A token that arrives while locked
  (SSO login, rotation) is kept in memory and sealed at the next unlock. With "Log out" as the timeout action it is
  never on disk, like the official clients.
- **When enabled, 2FA remember tokens are on disk**, because a login needs them before any key exists. They are sealed
  with the OS-held device key (see `cookies` below), so a copied profile alone does not give them; malware running as
  the user on the same machine can still read them, as it could read the browser's own cookies. Tokens of older builds
  are sealed at the next login that uses them, but their clear-text copies can linger in `storage.local`'s LevelDB
  files until compaction, and in backups made before.
- **PIN-only unlock ("Lock with master password on restart" off) puts the vault behind the PIN on disk.** The user
  key wrapped with the PIN key stays in `storage.local` (`setPin` in `src/background/account.ts`). The 5-try cap only
  holds inside Warren: from a copied profile the PIN can be tried offline. Each try costs Argon2id at `PIN_KDF`
  (256 MiB, 3 passes, `src/shared/constants.ts`) whatever the account KDF is, so guessing is slow and memory-bound,
  but a short numeric PIN would fall and the whole vault with it. The key on disk is sealed with the OS-held device
  key (see `cookies` below; one from an older build is sealed at the next unlock, its old copy lingering in LevelDB
  files until compaction and in older backups), so offline guessing needs the profile *and* the OS account's key
  store, on Linux only with a keyring. PIN-only still needs at least 8 characters and one
  that is not a digit (`pinOnlyStrong`, `src/background/kdf.ts`); a weaker PIN-only key from an older build is
  removed from disk on the next unlock (the PIN keeps working until the browser restarts). In PIN-only mode the
  wrong-PIN count is kept on disk with the key (`pinAttempts`), so restarting the browser between tries does not
  reset the cap of 5. Keys from builds before `PIN_KDF` are re-wrapped on the next unlock.
- **Items without a key of their own can be mixed by the server.** The official clients create them on Vaultwarden. All
  their fields share the user key and nothing ties a field to its item, so a hostile server can put one item's password
  under another's address, or a login's password in a card. Warren gives such an item its own key when it is edited
  here, not all at once: that would rewrite the vault on the server unasked.
- **The first sight of an organization key, and a grantor's key, cannot be checked.** Neither is signed on Vaultwarden. A
  server can show an organization of its own making (nothing goes into it unless the user picks it), or answer an
  emergency takeover with a key it knows and read what is saved in that account afterwards; the takeover screen says so.
- **A PIN does not stop someone who uses the locked browser's developer tools.** Even with the master password asked
  after a restart, the PIN-wrapped key and the count of wrong PINs stay in `storage.session` while locked
  (`armPin`, `src/background/account-core.ts`): that is what the PIN opens. Pages and content scripts cannot reach them,
  but the console of Warren's own service worker can, and there PINs can be tried without the cap, at one Argon2id
  `PIN_KDF` each. Sealing the copy would not help, as the same console could ask for the seal to be opened. So every PIN
  has at least 6 characters (`PIN_MIN`, `src/background/kdf.ts`; a shorter one set before keeps working until changed),
  and on a shared computer log out instead of locking, or do without a PIN.
- **Plain text passes through the service worker and the popup in a few places.** The fill data, a TOTP code and the
  full item for the popup go through the service worker in transit; it does not keep them. A password changed from
  the save bar, a new passkey and an attachment's name are handled in the worker (`preparePassword`,
  `passkeyCreate`, `decryptAttachment`), so the item does not pass. The popup holds an opened item (never a passkey's private key, invariant 11) because editing sends the whole
  item back. Checks that need no secret use `cipherSummary`.
- **Updates are only as trustworthy as the release pipeline.** Installed copies follow
  `releases/latest/download/updates.xml` (`docs/UPDATES.md`). The browser verifies each `.crx` against the
  extension's key, so a build signed with another key is refused, but anyone who can push a `v*` tag and read
  `CRX_KEY` could ship code to every installed copy, so a release also needs a tag signed by a key in
  `.github/allowed_signers` (`tools/verify-tag.sh`, the `tag-signed` job). That file is read from the tagged commit
  only after `ci-passed` showed the commit is in `main`'s history and a full run of the `ci` workflow on it, dispatched
  or nightly on `main`, passed (a check merely named `ci` would not do: a pull request's run posts one on its own commits;
  a push's run may skip the jobs its change does not need, a full run's fan-in fails on any skipped job): whoever can
  change `main` can still add a key, but not without a visible commit. Keep that secret and the repository's write access tight.
  What the pipeline can do about it: every action is pinned by commit SHA and linted by `zizmor`, build tools
  come from lockfiles, the job that holds `CRX_KEY` installs nothing and runs no package code or browser (the CRX is
  signed by `tools/pack-crx.mjs` on `node:crypto`) and refuses a key that does not give Warren's extension id, a release needs a green `ci` and a
  clean advisory check, and each released file, the SBOM included, carries signed build provenance (`docs/UPDATES.md`). CI scans the history for committed secrets (gitleaks). Provenance
  shows which commit and run built a file; it cannot tell a malicious tag from a real one.

- **Logout cannot end the session on the server.** Vaultwarden has no token revocation endpoint, so a refresh
  token copied before logout stays valid until the device is removed or "Deauthorize sessions" is used in the web
  vault. Warren drops every token it holds on logout.

- **The push connection carries the access token in its URL.** Browsers cannot set headers on a WebSocket, so
  `/notifications/hub?access_token=…` (`src/background/push.ts`) is how the official clients connect too. A proxy that
  logs query strings records a token that is valid for up to two hours. It reaches only the configured server
  (invariant 7). While an account is logged in the connection, and with it the service worker, stays up.

- **The inline menu's "Sign in with passkey" signs in without a window.** Picking the entry is the
  decision: with exactly one matching passkey `openConditional` (`src/background/passkey.ts`) asserts
  right away. Several passkeys (a choice to make) or a `reprompt`-flagged item open the approval
  window instead, so the flag is never bypassed by this path. The request is still tied to the
  current menu nonce and the browser-reported origin (invariants 1 and 4).

- **Third parties are reached only on an explicit click or an opt-in setting, except the phishing list** (public
  data, fetched with nothing about the user or the vault). There are six: the data breach
  check, the breach catalogue, the phishing list and OpenStreetMap (this entry), the icon service the server may redirect to (website icons, off by default)
  and the selected email forwarding service (aliases), the two entries below. "Check for data breaches" on a
  login sends the first 5 hex digits of the password's SHA-1 to `api.pwnedpasswords.com` (k-anonymity,
  padded responses, no cookies, no referrer; `src/ui/pwned.ts`). It needs no new permission (the broad
  host permission already covers it). The one automatic run is the opt-in "Watch for leaked passwords" (off by
  default): once a week while unlocked, the service worker sends the same prefixes and the crypto worker matches the
  answers (`src/background/watch.ts`); which items were exposed is kept only in the encrypted private record. Opening the
  security report downloads Have I Been Pwned's public breach catalogue (`/api/v3/breaches`, no key, at most once a
  week, cached in the popup's `localStorage` because it is public data; `src/ui/vault-report.ts`) and the crypto worker
  matches its domains against the logins (`breachedSites`, `src/offscreen/vault-check.ts`): the request carries no
  cookies, no referrer and nothing about the vault. "Warn about phishing sites" (on by default, Settings → Autofill turns it off) downloads
  the public Phishing.Database list from `raw.githubusercontent.com` at most once a day, whole, with no cookies or
  referrer, so GitHub learns only that this browser fetched it; every site opened is matched on the device against
  64-bit hashes of the hosts (`src/shared/phish-list.ts`, `src/background/phishing.ts`). A download under 1 000 hosts
  never replaces a working list. A match sends the tab to `phishing.html`; its "Continue anyway" allows that host for
  the browser session (`storage.session`, which content scripts cannot reach). While unlocked, Warren also warns
  about a site whose registrable name is drawn to look like a vault site's (the worker's `checkLookalike`, the popup's
  check), with a system notification: any page can send a tab to a name of its choice, and would learn from a tab that
  moves that the vault holds the real one. The same name under another ending (google.com.tr for google.com) gets no warning, and a name one letter off
  (`near`) only the popup's hint: both are often the brand's own or another real brand. The same name on a host where
  anyone can take one (paypal.pages.dev: the suffix list's private rules) gets that hint too. A typed password that a login for another site holds makes the worker name that login and its site to the
  save bar (`passwordOwners`, `src/offscreen/vault-check.ts`): the bar frame gets a name and a domain, as it already
  gets the choices of an update, never a password. The bar shows it on the masked password's own line (one line,
  ellipsized), because the frame's height reaches the page: a taller bar would tell a page that submits guessed
  passwords which one the vault holds. Maps
  links go to OpenStreetMap only when the user opens them.
- **In-app notices hold no decrypted vault data.** The bell's notices (`src/background/notices.ts`) live in
  `storage.session` (memory only, `TRUSTED_CONTEXTS`) and go at logout. They name items by id and sites by the
  relying party id a page asked for; the popup looks names up in its own unlocked list. The system notification a
  notice may raise carries the item name, as the passkey-upgrade notification already did.
- **Website icons tell the server which sites the vault holds.** Off by default. When on, the popup asks
  `<server>/icons/<host>/icon.png` for each login as it comes on screen in the list, so the server (and a proxy in front of it) sees those hosts in
  clear text, which the encrypted URIs otherwise hide. Redirects are followed (`src/ui/favicon.ts`): when the
  server's icon service redirects (Vaultwarden's `ICON_SERVICE=google`, `duckduckgo`, ...), that third party sees
  the hosts too, as the server admin configured. Requests carry no cookies and no referrer.
- **Forwarded email aliases call a third-party service, on an explicit click only.** The generator sends
  the service's API token plus the current page's origin (no path, query or fragment) to the selected forwarding service
  (`src/background/alias.ts`); nothing runs automatically and no vault data is included. Tokens are kept
  per service in `storage.local`, encrypted with the user key (readable only while unlocked), so switching the
  selected service cannot send one service's token to another, and they are removed on logout. A self-hosted base URL must be https, or
  plain http on loopback; unlike the official client there is no "trust this unsafe URL" override, so a
  LAN forwarding service over http is refused.
- **A suggested passphrase list is downloaded from GitHub, on an explicit pick only.** Choosing one in the
  generator fetches it from a pinned commit on raw.githubusercontent.com (no cookies, no referrer, no redirects,
  256 KiB at most) and keeps it only if its SHA-256 matches the one in `src/shared/wordlists.ts`; GitHub sees the
  request and the user's IP, nothing else. The list is then stored like an imported one (encrypted, never sent
  anywhere), and passphrases are made from it in the crypto worker.
- **The list carries two derived flags, not secrets.** `reused` (how many items share a password) and
  `weak` are computed in the worker (`listVault`) and shipped on list entries so the popup can filter
  by them without ever receiving a password. They are not part of what the inline menu / save bar get.
- **Values the user reveals can be re-shown.** Large Type, QR code and "Share as a Send" take the
  value the item view already holds; they sit behind the same re-prompt gate as viewing the item.

- **Master password re-prompt (`reprompt`) is enforced, with one exception.** Items flagged in the web
  vault are gated in the service worker for the item view (and therefore editing), copy, TOTP, filling
  (popup, inline menu and "fill the first match"), passkey assertions (`passkeyDecision` in
  `src/background/passkey.ts`), attachment downloads and an unsaved editor brought back when the popup opens
  again (`takeFieldPick` drops a flagged item's draft outside its grant) — see `src/background/reprompt.ts`. An open item
  view or editor goes behind the master password when the grant ends (`watchReprompt`), and the popup keeps no copy of an
  item once its screen is left. Page-load
  autofill skips flagged items entirely. **Not** covered: an org policy that forces the flag is only
  honored as far as Vaultwarden reports it on each cipher.
- **`clipboardRead` and `unlimitedStorage`.** The clipboard is read only by the timed clear (invariant 13), to
  avoid erasing something the user copied after a secret; nothing read is stored or sent. `unlimitedStorage`
  lifts the 10 MB `storage.local` quota for the encrypted vault cache, which is a single value: over the quota
  a sync could not store it and the vault would not load. It grants no access to anything.
- **`cookies`, for one cookie of Warren's own.** Chromium encrypts cookies at rest with an OS-held key (macOS
  Keychain, Windows DPAPI, a Linux keyring), which extension storage never gets. Warren keeps a random 32-byte device
  key in one cookie on `warren.invalid` (a reserved name that never resolves; secure, httpOnly and SameSite=strict, so
  no page script reads it, and only a server answering as `warren.invalid` with a trusted certificate could ever be
  sent it) and seals with it, AES-GCM with the purpose as associated data, the
  two things that must sit on disk before any vault key exists: the PIN-only key and 2FA remember tokens
  (`src/background/device-key.ts`). A copied profile then opens neither without the OS account that made it. The
  price: together with the host permissions below, `cookies` would let Warren read any site's cookies. It reads and
  writes only that one cookie, by name and URL; a review must refuse any other `chrome.cookies` call. Another
  extension with `cookies` and every host can read the device key too, but not Warren's storage it unlocks. Cleared
  browser data takes the key along: the PIN then asks for the master password once, and that unlock seals the
  PIN-only key again under a new device key; the next login asks for the second factor. A failed cookie read is
  never taken for a missing key. Where the key does not last (cookies cleared at every exit, or Warren's site access
  set to "on click" or "on specific sites", which keeps it from `warren.invalid`), PIN-only costs one
  master-password unlock per browser start. On Linux without a keyring Chromium's cookie key is a fixed one, and the
  seal adds nothing.
- **The extension holds broad host permissions** (`https://*/*`, `http://*/*`) because autofill needs to
  inject into arbitrary sites. It is the largest standing privilege we have; do not add more without a
  written reason.
- **Attachment downloads never follow a redirect** and must stay on the configured server's origin
  (`src/transport/vault.ts`). The SSRF surface is the configured server only; the price is that an
  attachment store that redirects (e.g. S3) cannot be downloaded from.
- **The inline menu's size tells the page a little.** The `<warren-menu>` host sits in the page's DOM (only its shadow
  root is closed), so a page can measure it: that Warren is installed, that it is locked (one row) or how many rows it
  shows (up to 5, `show` in `src/autofill/content.ts`), on a login field or, with cards in the inline menu on, on a card
  or identity field. No names or values. A fixed-size host would not hide it: hit-testing the area finds the frame's
  edges just as well. The menu opens only on a focus the user caused: a press on the field, its label or its box
  (a floating label drawn over it), or Tab, in the last second (`userFocused`, `src/autofill/gestures.ts`); a page
  focusing a field from script after a press elsewhere gets no menu. Emptying a field brings the menu back only right
  after a key press or click in it (`userEdited`), as `document.execCommand` makes trusted input events too. ArrowDown on
  a field the page focused opens a login menu, never one of cards or identities.
- **The save bar tells a page whether a submitted card or address is in the vault**: it appears only for one that is
  not. A page gets one such answer per real press (pointer, Enter or Space, `submitPresses`), at most one a second,
  and has to guess the whole card number, or the name with the address.
- **Cards and identities are listed on every site**, as in the official clients, and fill only on a click in the
  inline menu or the popup. A page cannot get that click by covering or hiding the menu (`guardClicks`, invariant 4).
- **A field covered by another element still counts as visible.** The visibility check (`isElementVisible`,
  `src/autofill/collector/collect-frame.ts`) reads styles: size, position, opacity, `filter: opacity(0)`, and the
  overflow and `clip-path` of every ancestor. It does not see an element drawn over a field, a CSS mask or a partial
  `circle()`/`polygon()` clip, so a page can still get more of a picked identity or card than its visible fields ask
  for. Hit-testing would not close it (an overlay with `pointer-events: none` is skipped), and IntersectionObserver v2
  reports a field as covered by the floating labels and icons real forms draw over it.
- **RUSTSEC-2023-0071 (Marvin timing attack on `rsa`) is ignored in `deny.toml`.** The crate arrives through
  `bitwarden-crypto` and still had no patched release when checked on 2026-11-06. Its RSA decryptions run only in
  the offscreen worker, but the ciphertexts come from the server, which is the attacker this file assumes:
  organization keys on every sync and the wrapped key of a "log in with device" answer. The attack needs a very
  large number of decryptions timed precisely. Warren decrypts each of those once per sync or request, and the
  server sees at most when the next request arrives, with network jitter in the way, so it gets nowhere near enough.
  Check again at every `UPSTREAM_SYNC`, and remove the ignore once `rsa` ships a fix.

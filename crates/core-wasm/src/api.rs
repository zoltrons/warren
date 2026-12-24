//! Pure-Rust API behind the wasm-bindgen surface in `lib.rs`. Errors are plain strings so the
//! same functions run in native tests.
//!
//! State model: the master key exists only between `derive_master_key` and `unlock_user_key`
//! (addressed by an opaque handle). After unlock, a single `Session` holds the user key, the RSA
//! private key and organization keys. `lock()` drops everything; bitwarden-crypto's zeroizing
//! global allocator wipes freed memory.

use std::{cell::RefCell, collections::HashMap, num::NonZeroU32, str::FromStr};

use base64::{Engine, engine::general_purpose::STANDARD};
use bitwarden_crypto::{
    BitwardenLegacyKeyBytes, CoseSerializable, CoseSign1Bytes, EncString, HashPurpose, Kdf,
    KeyDecryptable, KeyEncryptable, KeyStore, MasterKey, PinKey, Pkcs8PrivateKeyBytes, PrivateKey,
    PublicKey, PublicKeyEncryptionAlgorithm, SignedObject, SignedPublicKey, SigningNamespace,
    SpkiPublicKeyBytes, SymmetricCryptoKey, UnsignedSharedKey, derive_symmetric_key_from_prf,
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::blob::Ids;

pub type Result<T> = std::result::Result<T, String>;

pub(crate) fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub(crate) struct Session {
    pub(crate) user: SymmetricCryptoKey,
    pub(crate) private: Option<PrivateKey>,
    pub(crate) orgs: HashMap<String, SymmetricCryptoKey>,
    /// The account's verified security version: 1 for a V1 account, the signed state's for a V2 one (the SDK's
    /// `BLOB_SECURITY_VERSION` 2 and up means personal items are written as blobs).
    pub(crate) security_version: u64,
}

thread_local! {
    static MASTER_KEYS: RefCell<(u32, HashMap<u32, MasterKey>)> = RefCell::new((0, HashMap::new()));
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}

/// Bitwarden KdfType: 0 = PBKDF2-SHA256, 1 = Argon2id (memory in MiB).
///
/// The server supplies these numbers, so they are range-checked like the official clients do: a server
/// that answers `iterations: 1` would get a master-password hash that is cheap to brute-force, and a
/// huge value would hang or exhaust the worker.
pub fn kdf_from_params(kind: u8, iterations: u32, memory: u32, parallelism: u32) -> Result<Kdf> {
    let in_range = |v: u32, min: u32, max: u32, what: &str| {
        if !(min..=max).contains(&v) {
            return Err(format!(
                "KDF {what} must be between {min} and {max}, the server sent {v}"
            ));
        }
        Ok(NonZeroU32::new(v).expect("min is at least 1"))
    };
    match kind {
        0 => Ok(Kdf::PBKDF2 {
            iterations: in_range(iterations, 5_000, 2_000_000, "iterations")?,
        }),
        1 => Ok(Kdf::Argon2id {
            iterations: in_range(iterations, 2, 10, "iterations")?,
            memory: in_range(memory, 16, 1024, "memory")?,
            parallelism: in_range(parallelism, 1, 16, "parallelism")?,
        }),
        k => Err(format!("unsupported kdf type {k}")),
    }
}

pub fn derive_master_key(password: &str, email: &str, kdf: &Kdf) -> Result<u32> {
    let key = MasterKey::derive(password, email, kdf).map_err(err)?;
    Ok(MASTER_KEYS.with_borrow_mut(|(next, keys)| {
        *next = next.wrapping_add(1);
        keys.insert(*next, key);
        *next
    }))
}

fn with_master<T>(handle: u32, f: impl FnOnce(&MasterKey) -> Result<T>) -> Result<T> {
    MASTER_KEYS.with_borrow(|(_, keys)| f(keys.get(&handle).ok_or("unknown master key handle")?))
}

pub fn free_master_key(handle: u32) {
    MASTER_KEYS.with_borrow_mut(|(_, keys)| keys.remove(&handle));
}

pub fn make_auth_hash(handle: u32, password: &str, local: bool) -> Result<String> {
    let purpose = if local {
        HashPurpose::LocalAuthorization
    } else {
        HashPurpose::ServerAuthorization
    };
    with_master(handle, |mk| {
        Ok(mk
            .derive_master_key_hash(password.as_bytes(), purpose)
            .to_string())
    })
}

/// Decrypts the protected user key (and optional RSA private key) and opens the session.
/// Consumes the master key handle on success.
pub fn unlock_user_key(
    handle: u32,
    protected_user_key: &str,
    encrypted_private_key: Option<&str>,
) -> Result<()> {
    let user = with_master(handle, |mk| {
        mk.decrypt_user_key(EncString::from_str(protected_user_key).map_err(err)?)
            .map_err(err)
    })?;
    open_session(user, encrypted_private_key)?;
    free_master_key(handle);
    Ok(())
}

/// Bitwarden PIN unlock: the user key wrapped with a `PinKey` (the PIN through the KDF the caller picks,
/// salted with the email). Needs an unlocked session.
pub fn pin_protect_user_key(pin: &str, email: &str, kdf: &Kdf) -> Result<String> {
    let pin_key = PinKey::derive(pin.as_bytes(), email.as_bytes(), kdf).map_err(err)?;
    with_session(|s| Ok(pin_key.encrypt_user_key(&s.user).map_err(err)?.to_string()))
}

/// Opens the session from a user key wrapped by `pin_protect_user_key`. A wrong PIN fails the MAC.
pub fn unlock_with_pin(
    pin: &str,
    email: &str,
    kdf: &Kdf,
    pin_protected_user_key: &str,
    encrypted_private_key: Option<&str>,
) -> Result<()> {
    let pin_key = PinKey::derive(pin.as_bytes(), email.as_bytes(), kdf).map_err(err)?;
    let user = pin_key
        .decrypt_user_key(EncString::from_str(pin_protected_user_key).map_err(err)?)
        .map_err(err)?;
    open_session(user, encrypted_private_key)
}

/// Wraps the unlocked user key with a key derived from a WebAuthn PRF output.
/// The PRF secret never leaves the authenticator; only its stable 32-byte output is used
/// (bitwarden-crypto `derive_symmetric_key_from_prf`, the same primitive the SDK uses for
/// passkey-based key sets). The wrapped key is safe to keep in local storage.
pub fn prf_protect_user_key(prf_b64: &str) -> Result<String> {
    let prf = STANDARD.decode(prf_b64).map_err(err)?;
    let key = derive_symmetric_key_from_prf(&prf).map_err(|_| "invalid PRF output")?;
    with_session(|s| wrap_symmetric_key(&key, &s.user))
}

/// Opens the session from a user key wrapped by `prf_protect_user_key`. A different or zero PRF
/// fails the MAC (or is refused before that).
pub fn unlock_with_prf(
    prf_b64: &str,
    protected_user_key: &str,
    encrypted_private_key: Option<&str>,
) -> Result<()> {
    open_session(
        prf_user_key(prf_b64, protected_user_key)?,
        encrypted_private_key,
    )
}

/// The user key a PRF output unwraps from `prf_protect_user_key`'s result.
/// Supports both `wrap_symmetric_key` (V1 and V2 user keys) and the earlier V1 base64-string format.
fn prf_user_key(prf_b64: &str, protected_user_key: &str) -> Result<SymmetricCryptoKey> {
    let prf = STANDARD.decode(prf_b64).map_err(err)?;
    let key = derive_symmetric_key_from_prf(&prf).map_err(|_| "invalid PRF output")?;
    if let Ok(user) = decrypt_symmetric_key(&key, protected_user_key) {
        return Ok(user);
    }
    let encoded: String = EncString::from_str(protected_user_key)
        .map_err(err)?
        .decrypt_with_key(&key)
        .map_err(err)?;
    let bytes = STANDARD.decode(encoded).map_err(err)?;
    SymmetricCryptoKey::try_from(&BitwardenLegacyKeyBytes::from(bytes)).map_err(err)
}

// ---------- Log in with a passkey (Vaultwarden's WebAuthn credentials) ----------

/// The key set that lets a passkey's PRF output open the vault, as the SDK's `RotateableKeySet`: a fresh RSA-2048
/// pair whose public half wraps the user key (`encryptedUserKey`) and is itself wrapped by the user key
/// (`encryptedPublicKey`, for key rotation), and whose private half is wrapped by the PRF key
/// (`encryptedPrivateKey`).
pub fn passkey_key_set(prf_b64: &str) -> Result<String> {
    let prf = STANDARD.decode(prf_b64).map_err(err)?;
    let prf_key = derive_symmetric_key_from_prf(&prf).map_err(|_| "invalid PRF output")?;
    let pair = PrivateKey::make(PublicKeyEncryptionAlgorithm::RsaOaepSha1);
    with_session(|s| {
        #[allow(deprecated)]
        // Vaultwarden's passkey key sets are unsigned RSA-OAEP-SHA1, like the SDK's
        let user_key = UnsignedSharedKey::encapsulate_key_unsigned(&s.user, &pair.to_public_key())
            .map_err(err)?;
        let public = pair.to_public_key().to_der().map_err(err)?;
        let private = pair.to_der().map_err(err)?;
        Ok(serde_json::json!({
            "encryptedUserKey": user_key.to_string(),
            "encryptedPublicKey": public.encrypt_with_key(&s.user).map_err(err)?.to_string(),
            "encryptedPrivateKey": private.encrypt_with_key(&prf_key).map_err(err)?.to_string(),
        })
        .to_string())
    })
}

/// Opens the session from a passkey login: the PRF key unwraps the key set's private key, which unwraps the user
/// key (the login response's `WebAuthnPrfOption`). `account_keys` as in `open_session`.
pub fn unlock_with_passkey(
    prf_b64: &str,
    encrypted_private_key: &str,
    encrypted_user_key: &str,
    account_keys: Option<&str>,
) -> Result<()> {
    let prf = STANDARD.decode(prf_b64).map_err(err)?;
    let prf_key = derive_symmetric_key_from_prf(&prf).map_err(|_| "invalid PRF output")?;
    let der: Vec<u8> = EncString::from_str(encrypted_private_key)
        .map_err(err)?
        .decrypt_with_key(&prf_key)
        .map_err(err)?;
    let private = PrivateKey::from_der(&Pkcs8PrivateKeyBytes::from(der)).map_err(err)?;
    #[allow(deprecated)]
    let user = UnsignedSharedKey::from_str(encrypted_user_key)
        .map_err(err)?
        .decapsulate_key_unsigned(&private)
        .map_err(err)?;
    open_session(user, account_keys)
}

// ---------- Log in with device (Bitwarden auth requests) ----------

thread_local! {
    /// The RSA key of the one auth request in flight; the approving device wraps the user key for it.
    static AUTH_REQUEST: RefCell<Option<PrivateKey>> = const { RefCell::new(None) };
}

/// Fingerprint phrase both devices show for an auth request, delegated to `bitwarden_crypto::fingerprint`.
pub fn auth_request_fingerprint(email: &str, public_key_b64: &str) -> Result<String> {
    let der = STANDARD.decode(public_key_b64).map_err(err)?;
    bitwarden_crypto::fingerprint(email, &SpkiPublicKeyBytes::from(der)).map_err(err)
}

/// Starts an auth request: a fresh RSA-2048 key pair, the private half kept here (replacing any earlier one).
/// Returns `{"publicKey": <base64 SPKI>, "fingerprint": <phrase>}`.
pub fn auth_request_create(email: &str) -> Result<String> {
    let private = PrivateKey::make(PublicKeyEncryptionAlgorithm::RsaOaepSha1);
    let public_key = STANDARD.encode(private.to_public_key().to_der().map_err(err)?.as_ref());
    let fingerprint = auth_request_fingerprint(email, &public_key)?;
    AUTH_REQUEST.with_borrow_mut(|k| *k = Some(private));
    Ok(serde_json::json!({ "publicKey": public_key, "fingerprint": fingerprint }).to_string())
}

/// Opens the session from an approved auth request: `key` is the user key the other device wrapped for our
/// public key (type 4). Consumes the request's private key.
pub fn auth_request_unlock(key: &str, encrypted_private_key: Option<&str>) -> Result<()> {
    let private = AUTH_REQUEST
        .with_borrow_mut(Option::take)
        .ok_or("no login request in progress")?;
    #[allow(deprecated)] // the auth request protocol is unsigned RSA-OAEP-SHA1
    let user = UnsignedSharedKey::from_str(key)
        .map_err(err)?
        .decapsulate_key_unsigned(&private)
        .map_err(err)?;
    open_session(user, encrypted_private_key)
}

/// Approves another device's auth request: the unlocked user key wrapped with its public key.
pub fn auth_request_approve(public_key_b64: &str) -> Result<String> {
    let der = STANDARD.decode(public_key_b64).map_err(err)?;
    let public = PublicKey::from_der(&SpkiPublicKeyBytes::from(der)).map_err(err)?;
    with_session(|s| {
        #[allow(deprecated)]
        let shared = UnsignedSharedKey::encapsulate_key_unsigned(&s.user, &public).map_err(err)?;
        Ok(shared.to_string())
    })
}

/// Emergency access: the grantor's user key, which the grantor's client wrapped for this account's public key.
fn grantor_key(key_encrypted: &str) -> Result<SymmetricCryptoKey> {
    with_session(|s| {
        let private = s
            .private
            .as_ref()
            .ok_or("this account has no private key")?;
        #[allow(deprecated)]
        // emergency access, like org keys, is unsigned RSA-OAEP (type 4) on Vaultwarden
        UnsignedSharedKey::from_str(key_encrypted)
            .map_err(err)?
            .decapsulate_key_unsigned(private)
            .map_err(err)
    })
}

/// Emergency access, view: the grantor's ciphers decrypted with their user key, which never joins this session.
/// Output as `decrypt_cipher_list`.
pub fn emergency_view(key_encrypted: &str, ciphers_json: &str) -> Result<String> {
    let user = grantor_key(key_encrypted)?;
    let ciphers: Vec<Value> = serde_json::from_str(ciphers_json).map_err(err)?;
    let grantor = Session {
        user,
        private: None,
        orgs: HashMap::new(),
        security_version: 1,
    };
    Ok(crate::cipher::decrypt_list(&grantor, ciphers).to_string())
}

/// Emergency access, takeover: the grantor's user key under a master key made from the new `password`, the grantor's
/// `email` and the KDF the server reports. `{"masterPasswordHash", "key"}` for POST /emergency-access/{id}/password.
pub fn emergency_takeover(
    key_encrypted: &str,
    password: &str,
    email: &str,
    kdf: &Kdf,
) -> Result<String> {
    let user = grantor_key(key_encrypted)?;
    let mk = MasterKey::derive(password, email, kdf).map_err(err)?;
    let key = mk.encrypt_user_key(&user).map_err(err)?.to_string();
    let hash = mk
        .derive_master_key_hash(password.as_bytes(), HashPurpose::ServerAuthorization)
        .to_string();
    Ok(serde_json::json!({ "masterPasswordHash": hash, "key": key }).to_string())
}

/// A V2 account's state as Warren keeps it: the token's `AccountKeys`, wrapped and signed (store.ts).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct V2State {
    private_key: String,
    signing_key: String,
    signed_public_key: String,
    security_state: String,
}

#[derive(Deserialize)]
struct SecurityState {
    version: u64,
}

/// As the SDK's `set_to_context` for a V2 account: the signing key opens with the user key, and the signed public key
/// and the security state verify with it, so a server can neither swap them nor lower the version. Returns the version.
fn verify_v2(user: &SymmetricCryptoKey, state: &V2State) -> Result<u64> {
    let tampered = |_| "the account's signed state does not verify".to_string();
    let store = KeyStore::<Ids>::default();
    let mut ctx = store.context_mut();
    let user_id = ctx.add_local_symmetric_key(user.clone());
    let signing = ctx
        .unwrap_signing_key(
            user_id,
            &EncString::from_str(&state.signing_key).map_err(err)?,
        )
        .map_err(err)?;
    let verifying = ctx.get_verifying_key(signing).map_err(err)?;
    SignedPublicKey::from_str(&state.signed_public_key)
        .map_err(err)?
        .verify_and_unwrap(&verifying)
        .map_err(tampered)?;
    let signed = SignedObject::from_cose(&CoseSign1Bytes::from(
        STANDARD.decode(&state.security_state).map_err(err)?,
    ))
    .map_err(err)?;
    let s: SecurityState = signed
        .verify_and_unwrap(&verifying, &SigningNamespace::SecurityState)
        .map_err(tampered)?;
    Ok(s.version)
}

/// `account_keys`: the RSA private key (EncString) of a V1 account, or a V2 account's state as JSON (`V2State`).
/// The user key decides which one it must be, as in the SDK: a V2 (XAES-256-GCM) user key without its signed state
/// is refused, so a server cannot downgrade the account by leaving the state out.
fn open_session(user: SymmetricCryptoKey, account_keys: Option<&str>) -> Result<()> {
    let state = account_keys
        .filter(|s| s.trim_start().starts_with('{'))
        .map(serde_json::from_str::<V2State>)
        .transpose()
        .map_err(|_| "malformed V2 account state")?;
    let v2_key = matches!(user, SymmetricCryptoKey::XAes256GcmKey(_));
    let legacy_key = matches!(
        user,
        SymmetricCryptoKey::Aes256CbcKey(_) | SymmetricCryptoKey::Aes256CbcHmacKey(_)
    );
    let (encrypted_private_key, security_version) = match &state {
        Some(state) if v2_key => (Some(state.private_key.as_str()), verify_v2(&user, state)?),
        None if legacy_key => (account_keys, 1),
        Some(_) => return Err("a V2 account state with a V1 user key".into()),
        None => return Err("a V2 user key without its signed account state".into()),
    };
    let private = match encrypted_private_key {
        Some(s) if !s.is_empty() => {
            let der: Vec<u8> = EncString::from_str(s)
                .map_err(err)?
                .decrypt_with_key(&user)
                .map_err(err)?;
            Some(PrivateKey::from_der(&Pkcs8PrivateKeyBytes::from(der)).map_err(err)?)
        }
        _ => None,
    };
    SESSION.with_borrow_mut(|s| {
        *s = Some(Session {
            user,
            private,
            orgs: HashMap::new(),
            security_version,
        })
    });
    Ok(())
}

/// What tells this account's keys from ones a server made up, with no secret in it: `{"key", "version"}`, the SHA-256
/// of the RSA public key (its private half opened with the user key; empty for an account without one) and the
/// verified security version, 0 for a V1 account. A V1 user key rotation and the upgrade to V2 keep the RSA key.
pub fn account_identity() -> Result<String> {
    with_session(|s| {
        let key = match &s.private {
            Some(private) => {
                let der = private.to_public_key().to_der().map_err(err)?;
                STANDARD.encode(Sha256::digest(der.as_ref()))
            }
            None => String::new(),
        };
        let v2 = matches!(s.user, SymmetricCryptoKey::XAes256GcmKey(_));
        let version = if v2 { s.security_version } else { 0 };
        Ok(serde_json::json!({ "key": key, "version": version }).to_string())
    })
}

/// `org_keys`: JSON object `{ "<orgId>": "<type-4 UnsignedSharedKey>" }` from sync profile.organizations.
/// `pins`: `{ "<orgId>": <the key it had before, wrapped by the user key> }`.
///
/// Anyone who knows the account's public key can make such a key (it is unsigned), so an organization keeps the first
/// one it was seen with: another one is not used, and what is saved there still goes to the first.
///
/// A key that cannot be opened is skipped, never fatal: organization keys are an extra on top of the
/// personal vault, and one bad entry (an unknown key format, an account without its RSA private key)
/// must not make the whole vault unloadable. Items under a skipped key are reported as undecryptable
/// by `cipher_keys`. Returns `{"pins", "changed"}`: a pin for each key in use, and the organizations whose key differs.
pub fn set_org_keys(org_keys: &str, pins: &str) -> Result<String> {
    let map: HashMap<String, String> = serde_json::from_str(org_keys).map_err(err)?;
    let pins: HashMap<String, String> = serde_json::from_str(pins).map_err(err)?;
    with_session_mut(|s| {
        let mut orgs = HashMap::with_capacity(map.len());
        let mut kept = HashMap::with_capacity(map.len());
        let mut changed = Vec::new();
        if let Some(private) = s.private.as_ref() {
            for (id, enc) in map {
                let Ok(shared) = UnsignedSharedKey::from_str(&enc) else {
                    continue;
                };
                #[allow(deprecated)] // Vaultwarden still hands out unsigned (type 4) org keys.
                let Ok(key) = shared.decapsulate_key_unsigned(private) else {
                    continue;
                };
                let id = id.to_ascii_lowercase();
                // One that does not open was made under an earlier user key: this browser never writes others.
                let pinned = pins
                    .get(&id)
                    .and_then(|pin| Some((pin.clone(), decrypt_symmetric_key(&s.user, pin).ok()?)));
                let (pin, key) = match pinned {
                    Some((pin, first)) => {
                        if first != key {
                            changed.push(id.clone());
                        }
                        (pin, first)
                    }
                    None => (wrap_symmetric_key(&s.user, &key)?, key),
                };
                kept.insert(id.clone(), pin);
                orgs.insert(id, key);
            }
        }
        s.orgs = orgs;
        Ok(serde_json::json!({ "pins": kept, "changed": changed }).to_string())
    })
}

/// The unlocked account's verified security version (`Session::security_version`).
pub fn security_version() -> Option<u64> {
    SESSION.with_borrow(|s| s.as_ref().map(|s| s.security_version))
}

pub fn is_unlocked() -> bool {
    SESSION.with_borrow(Option::is_some)
}

pub fn lock() {
    SESSION.with_borrow_mut(|s| *s = None);
    AUTH_REQUEST.with_borrow_mut(|k| *k = None);
    MASTER_KEYS.with_borrow_mut(|(_, keys)| keys.clear());
    crate::clear_regex_cache();
}

pub(crate) fn with_session<T>(f: impl FnOnce(&Session) -> Result<T>) -> Result<T> {
    SESSION.with_borrow(|s| f(s.as_ref().ok_or("locked")?))
}

fn with_session_mut<T>(f: impl FnOnce(&mut Session) -> Result<T>) -> Result<T> {
    SESSION.with_borrow_mut(|s| f(s.as_mut().ok_or("locked")?))
}

/// Unwraps a symmetric key (cipher key, attachment key) as the SDK does, which reads the content format a V2
/// (type 7) wrapping carries as well as the legacy bytes of a type 2 one.
pub(crate) fn decrypt_symmetric_key(
    wrapping: &SymmetricCryptoKey,
    enc: &str,
) -> Result<SymmetricCryptoKey> {
    let store = KeyStore::<Ids>::default();
    let mut ctx = store.context_mut();
    let w = ctx.add_local_symmetric_key(wrapping.clone());
    let k = ctx
        .unwrap_symmetric_key(w, &EncString::from_str(enc).map_err(err)?)
        .map_err(err)?;
    #[allow(deprecated)] // the key goes into the session's own cipher code, not out of the core
    Ok(ctx.dangerous_get_symmetric_key(k).map_err(err)?.clone())
}

/// Wraps `key` with `wrapping` as the SDK does: under a V2 user key with the content format its clients expect.
pub(crate) fn wrap_symmetric_key(
    wrapping: &SymmetricCryptoKey,
    key: &SymmetricCryptoKey,
) -> Result<String> {
    let store = KeyStore::<Ids>::default();
    let mut ctx = store.context_mut();
    let w = ctx.add_local_symmetric_key(wrapping.clone());
    let k = ctx.add_local_symmetric_key(key.clone());
    Ok(ctx.wrap_symmetric_key(w, k).map_err(err)?.to_string())
}

pub fn decrypt_cipher_list(ciphers_json: &str) -> Result<String> {
    let ciphers: Vec<Value> = serde_json::from_str(ciphers_json).map_err(err)?;
    with_session(|s| Ok(crate::cipher::decrypt_list(s, ciphers).to_string()))
}

pub fn decrypt_cipher(cipher_json: &str) -> Result<String> {
    let mut cipher: Value = serde_json::from_str(cipher_json).map_err(err)?;
    with_session(|s| crate::cipher::decrypt(s, &mut cipher))?;
    Ok(cipher.to_string())
}

/// `new_key`: a cipher the server has not seen yet (new, cloned, imported) is encrypted under a fresh key of its own.
pub fn encrypt_cipher(cipher_json: &str, new_key: bool) -> Result<String> {
    let mut cipher: Value = serde_json::from_str(cipher_json).map_err(err)?;
    with_session(|s| {
        if new_key {
            crate::cipher::add_key(s, &mut cipher)?;
        }
        crate::cipher::encrypt(s, &mut cipher)
    })?;
    Ok(cipher.to_string())
}

pub fn move_cipher_to_org(cipher_json: &str, org_id: &str) -> Result<String> {
    let mut cipher: Value = serde_json::from_str(cipher_json).map_err(err)?;
    with_session(|s| crate::cipher::move_to_org(s, &mut cipher, org_id))?;
    Ok(cipher.to_string())
}

pub fn decrypt_folders(folders_json: &str) -> Result<String> {
    let folders: Vec<Value> = serde_json::from_str(folders_json).map_err(err)?;
    with_session(|s| Ok(crate::cipher::decrypt_folders(s, folders).to_string()))
}

pub fn decrypt_send_list(sends_json: &str) -> Result<String> {
    let sends: Vec<Value> = serde_json::from_str(sends_json).map_err(err)?;
    with_session(|s| Ok(crate::send::decrypt_list(s, sends).to_string()))
}

pub fn encrypt_send(send_json: &str) -> Result<String> {
    let mut send: Value = serde_json::from_str(send_json).map_err(err)?;
    with_session(|s| crate::send::encrypt(s, &mut send))?;
    Ok(send.to_string())
}

pub fn decrypt_attachment(cipher_json: &str, id: &str, data: &[u8]) -> Result<Vec<u8>> {
    let cipher: Value = serde_json::from_str(cipher_json).map_err(err)?;
    with_session(|s| crate::cipher::decrypt_attachment(s, &cipher, id, data))
}

pub fn encrypt_attachment(cipher_json: &str, file_name: &str, data: &[u8]) -> Result<String> {
    let cipher: Value = serde_json::from_str(cipher_json).map_err(err)?;
    with_session(|s| {
        Ok(crate::cipher::encrypt_attachment(s, &cipher, file_name, data)?.to_string())
    })
}

pub fn encrypt_send_file(wrapped_key: &str, data: &[u8]) -> Result<Vec<u8>> {
    with_session(|s| crate::send::encrypt_file(s, wrapped_key, data))
}

/// Registration material for a new account: protected user key + RSA key pair.
#[cfg(feature = "register")]
pub fn make_registration_keys(handle: u32) -> Result<String> {
    with_master(handle, |mk| {
        let (user_key, protected) = mk.make_user_key().map_err(err)?;
        let pair = user_key.make_key_pair().map_err(err)?;
        Ok(serde_json::json!({
            "key": protected.to_string(),
            "publicKey": pair.public.to_string(),
            "encryptedPrivateKey": pair.private.to_string(),
        })
        .to_string())
    })
}

/// Bitwarden's password-protected JSON export (sdk-internal `bitwarden-exporters/encrypted_json.rs`): the
/// plain export encrypted with a `PinKey` from the file password, the given KDF and a random salt. The salt
/// is the base64 *string* (as bytes), as upstream does.
pub fn password_protect_export(plain: &str, password: &str, kdf: &Kdf) -> Result<String> {
    if password.is_empty() {
        return Err("The file password is empty".into());
    }
    let salt = STANDARD.encode(bitwarden_crypto::generate_random_bytes::<[u8; 16]>());
    let key = PinKey::derive(password.as_bytes(), salt.as_bytes(), kdf).map_err(err)?;
    let uuid = uuid::Uuid::new_v4().to_string();
    let (kdf_type, iterations, memory, parallelism) = match kdf {
        Kdf::PBKDF2 { iterations } => (0, iterations.get(), Value::Null, Value::Null),
        Kdf::Argon2id {
            iterations,
            memory,
            parallelism,
        } => (
            1,
            iterations.get(),
            memory.get().into(),
            parallelism.get().into(),
        ),
    };
    let out = serde_json::json!({
        "encrypted": true,
        "passwordProtected": true,
        "salt": salt,
        "kdfType": kdf_type,
        "kdfIterations": iterations,
        "kdfMemory": memory,
        "kdfParallelism": parallelism,
        "encKeyValidation_DO_NOT_EDIT": uuid.encrypt_with_key(&key).map_err(err)?.to_string(),
        "data": plain.to_owned().encrypt_with_key(&key).map_err(err)?.to_string(),
    });
    serde_json::to_string_pretty(&out).map_err(err)
}

/// Opens a password-protected export. Its KDF passes the same floors and caps as a server's.
pub fn password_open_export(file: &str, password: &str) -> Result<String> {
    let v: Value = serde_json::from_str(file)
        .map_err(|_| "This is not a Bitwarden JSON export".to_string())?;
    if v["passwordProtected"] != Value::Bool(true) {
        return Err("This export is not password protected".into());
    }
    let kdf_type = v["kdfType"]
        .as_u64()
        .and_then(|x| u8::try_from(x).ok())
        .ok_or("The export has an invalid kdfType")?;
    let n = |k: &str| {
        v[k].as_u64()
            .and_then(|x| u32::try_from(x).ok())
            .unwrap_or(0)
    };
    let kdf = kdf_from_params(
        kdf_type,
        n("kdfIterations"),
        n("kdfMemory"),
        n("kdfParallelism"),
    )?;
    let text = |k: &str| {
        v[k].as_str()
            .ok_or_else(|| format!("The export has no {k}"))
    };
    let key = PinKey::derive(password.as_bytes(), text("salt")?.as_bytes(), &kdf).map_err(err)?;
    let check = EncString::from_str(text("encKeyValidation_DO_NOT_EDIT")?).map_err(err)?;
    let _: String = check
        .decrypt_with_key(&key)
        .map_err(|_| "Wrong file password".to_string())?;
    EncString::from_str(text("data")?)
        .map_err(err)?
        .decrypt_with_key(&key)
        .map_err(err)
}

#[cfg(test)]
mod tests {

    use bitwarden_crypto::SymmetricKeyAlgorithm;

    use super::*;

    #[test]
    fn kdf_params_are_range_checked() {
        assert!(kdf_from_params(0, 600_000, 0, 0).is_ok());
        assert!(kdf_from_params(1, 3, 64, 4).is_ok());
        // A downgrade (cheap to brute-force) and an exhaustion attempt, for both KDFs.
        assert!(kdf_from_params(0, 1, 0, 0).is_err());
        assert!(kdf_from_params(0, u32::MAX, 0, 0).is_err());
        assert!(kdf_from_params(1, 1, 64, 4).is_err());
        assert!(kdf_from_params(1, 3, 15, 4).is_err());
        assert!(kdf_from_params(1, 3, 1, 4).is_err());
        assert!(kdf_from_params(1, 3, 1_000_000, 4).is_err());
        assert!(kdf_from_params(1, 3, 64, 0).is_err());
        assert!(kdf_from_params(2, 600_000, 0, 0).is_err());
    }

    #[test]
    fn password_export_roundtrip() {
        let kdf = kdf_from_params(0, 5000, 0, 0).unwrap();
        let file = password_protect_export("{\"items\":[]}", "secret", &kdf).unwrap();
        let v: Value = serde_json::from_str(&file).unwrap();
        assert_eq!(v["kdfType"], 0);
        assert!(password_open_export(&file, "wrong").is_err());
        assert_eq!(
            password_open_export(&file, "secret").unwrap(),
            "{\"items\":[]}"
        );
        // A file asking for a KDF below the floor is refused before any work.
        let weak = file.replace("\"kdfIterations\": 5000", "\"kdfIterations\": 1");
        assert!(password_open_export(&weak, "secret").is_err());
        assert!(password_protect_export("x", "", &kdf).is_err());
    }

    #[test]
    fn pin_unlock_roundtrip() {
        let kdf = kdf_from_params(0, 5000, 0, 0).unwrap();
        let user = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let expected = user.to_base64();
        open_session(user, None).unwrap();
        let wrapped = pin_protect_user_key("1234", "a@example.test", &kdf).unwrap();
        lock();
        assert!(unlock_with_pin("1235", "a@example.test", &kdf, &wrapped, None).is_err());
        assert!(!is_unlocked());
        unlock_with_pin("1234", "a@example.test", &kdf, &wrapped, None).unwrap();
        assert_eq!(with_session(|s| Ok(s.user.to_base64())).unwrap(), expected);
    }

    #[test]
    fn auth_request_roundtrip() {
        // Requesting device: a key pair and the phrase; ours matches the SDK's.
        let created: Value =
            serde_json::from_str(&auth_request_create("a@example.test").unwrap()).unwrap();
        let public_key = created["publicKey"].as_str().unwrap();
        let der = SpkiPublicKeyBytes::from(STANDARD.decode(public_key).unwrap());
        assert_eq!(
            created["fingerprint"].as_str().unwrap(),
            bitwarden_crypto::fingerprint("a@example.test", &der).unwrap()
        );
        // Approving device (unlocked) wraps its user key; locking it there ends only that session.
        let pending = AUTH_REQUEST.with_borrow_mut(Option::take);
        let user = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let expected = user.to_base64();
        open_session(user, None).unwrap();
        let wrapped = auth_request_approve(public_key).unwrap();
        assert!(wrapped.starts_with("4."), "{wrapped}");
        lock();
        AUTH_REQUEST.with_borrow_mut(|k| *k = pending);
        auth_request_unlock(&wrapped, None).unwrap();
        assert_eq!(with_session(|s| Ok(s.user.to_base64())).unwrap(), expected);
        // Single use, and a lock drops a pending one.
        assert!(auth_request_unlock(&wrapped, None).is_err());
        auth_request_create("a@example.test").unwrap();
        lock();
        assert!(auth_request_unlock(&wrapped, None).is_err());
    }

    #[test]
    fn emergency_access_roundtrip() {
        // The grantor wraps their user key for the grantee's public key (the confirm step), and has an item.
        let grantee_private = PrivateKey::make(PublicKeyEncryptionAlgorithm::RsaOaepSha1);
        let public_key =
            STANDARD.encode(grantee_private.to_public_key().to_der().unwrap().as_ref());
        let grantor = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        open_session(grantor.clone(), None).unwrap();
        let wrapped = auth_request_approve(&public_key).unwrap();
        let item =
            encrypt_cipher(r#"{"type":2,"name":"Will","secureNote":{"type":0}}"#, false).unwrap();
        lock();
        // The grantee reads it with their own private key; their session keeps its own user key.
        let own = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let own_b64 = own.to_base64();
        SESSION.with_borrow_mut(|s| {
            *s = Some(Session {
                user: own,
                private: Some(grantee_private),
                orgs: HashMap::new(),
                security_version: 1,
            })
        });
        let view: Value =
            serde_json::from_str(&emergency_view(&wrapped, &format!("[{item}]")).unwrap()).unwrap();
        assert_eq!(view["ciphers"][0]["name"], "Will");
        assert_eq!(with_session(|s| Ok(s.user.to_base64())).unwrap(), own_b64);
        // Takeover: the grantor's key under the new master password, and the hash the server checks for it.
        let kdf = kdf_from_params(0, 600_000, 0, 0).unwrap();
        let out: Value = serde_json::from_str(
            &emergency_takeover(&wrapped, "new-pw", "grantor@example.test", &kdf).unwrap(),
        )
        .unwrap();
        let mk = MasterKey::derive("new-pw", "grantor@example.test", &kdf).unwrap();
        let key = EncString::from_str(out["key"].as_str().unwrap()).unwrap();
        assert_eq!(
            mk.decrypt_user_key(key).unwrap().to_base64(),
            grantor.to_base64()
        );
        assert_eq!(
            out["masterPasswordHash"],
            mk.derive_master_key_hash(b"new-pw", HashPurpose::ServerAuthorization)
                .to_string()
        );
        lock();
        assert!(
            emergency_view(&wrapped, "[]").is_err(),
            "a locked worker opens nothing"
        );
    }

    // Needs the `register` feature for `UserKey::make_key_pair`; CI builds the e2e harness with it.
    #[cfg(feature = "register")]
    #[test]
    fn org_keys_fail_soft() {
        let user = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let pair = bitwarden_crypto::UserKey::new(user.clone())
            .make_key_pair()
            .unwrap();
        open_session(user, Some(&pair.private.to_string())).unwrap();
        // A key the server got wrong is skipped; the session and the personal vault stay usable.
        let none = r#"{"changed":[],"pins":{}}"#;
        assert_eq!(
            set_org_keys(r#"{"org":"2.bogus|bogus|bogus"}"#, "{}").unwrap(),
            none
        );
        assert!(is_unlocked());
        assert!(with_session(|s| Ok(s.orgs.is_empty())).unwrap());
    }

    #[cfg(feature = "register")]
    #[test]
    fn an_organization_keeps_the_key_it_was_first_seen_with() {
        let make = || SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let user = make();
        let pair = bitwarden_crypto::UserKey::new(user.clone())
            .make_key_pair()
            .unwrap();
        let private = pair.private.to_string();
        open_session(user, Some(&private)).unwrap();
        // As any server can: wrapped for the account's public key.
        let hand_out = |key: &SymmetricCryptoKey| {
            let public = with_session(|s| Ok(s.private.as_ref().unwrap().to_public_key())).unwrap();
            #[allow(deprecated)]
            let shared = UnsignedSharedKey::encapsulate_key_unsigned(key, &public).unwrap();
            serde_json::json!({ "ORG": shared.to_string() }).to_string()
        };
        let load = |key: &SymmetricCryptoKey, pins: &Value| -> Value {
            serde_json::from_str(&set_org_keys(&hand_out(key), &pins.to_string()).unwrap()).unwrap()
        };
        let in_use = || with_session(|s| Ok(s.orgs["org"].clone())).unwrap();
        let (real, forged) = (make(), make());
        let first = load(&real, &serde_json::json!({}));
        assert_eq!(first["changed"], serde_json::json!([]));
        assert!(in_use() == real);
        let swapped = load(&forged, &first["pins"]);
        assert_eq!(swapped["changed"], serde_json::json!(["org"]));
        assert_eq!(swapped["pins"], first["pins"]);
        assert!(
            in_use() == real,
            "what is saved still goes to the first key"
        );
        assert_eq!(
            load(&real, &first["pins"])["changed"],
            serde_json::json!([])
        );
        // Without the pin (the user logged out) the new key counts.
        load(&forged, &serde_json::json!({}));
        assert!(in_use() == forged);
    }

    #[cfg(feature = "register")]
    #[test]
    fn the_account_identity_follows_the_rsa_key_not_the_user_key() {
        let open = |user: &SymmetricCryptoKey, private: Option<&str>| {
            open_session(user.clone(), private).unwrap();
            let v: Value = serde_json::from_str(&account_identity().unwrap()).unwrap();
            assert_eq!(v["version"], 0);
            v["key"].as_str().unwrap().to_owned()
        };
        let make = || SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let pair = |user: &SymmetricCryptoKey| {
            bitwarden_crypto::UserKey::new(user.clone())
                .make_key_pair()
                .unwrap()
                .private
                .to_string()
        };
        let (user, planted) = (make(), make());
        let mine = open(&user, Some(&pair(&user)));
        assert_eq!(mine.len(), 44);
        assert_ne!(mine, open(&planted, Some(&pair(&planted))));
        assert_eq!(open(&planted, None), "");
    }

    #[test]
    fn org_keys_need_no_private_key() {
        open_session(
            SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac),
            None,
        )
        .unwrap();
        // No RSA private key at all (not every account has one): nothing loads, nothing fails.
        assert_eq!(
            set_org_keys(r#"{"org":"2.x|y|z"}"#, "{}").unwrap(),
            r#"{"changed":[],"pins":{}}"#
        );
        assert!(is_unlocked());
    }

    #[test]
    fn attachment_roundtrip() {
        open_session(
            SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac),
            None,
        )
        .unwrap();
        let cipher = r#"{"id":"c1","type":2,"name":"n"}"#;
        let enc: Value =
            serde_json::from_str(&encrypt_attachment(cipher, "a.txt", b"hello").unwrap()).unwrap();
        let with_att = serde_json::json!({ "id": "c1", "attachments": [{ "id": "a1", "key": enc["key"], "fileName": enc["fileName"] }] });
        let body = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            enc["data"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(
            decrypt_attachment(&with_att.to_string(), "a1", &body).unwrap(),
            b"hello"
        );
        let dec = decrypt_cipher(&with_att.to_string()).unwrap();
        assert!(dec.contains(r#""fileName":"a.txt""#), "{dec}");
        assert!(decrypt_attachment(&with_att.to_string(), "nope", &body).is_err());
    }

    #[test]
    fn legacy_attachment_without_key_uses_user_key() {
        use bitwarden_crypto::{KeyEncryptable, OctetStreamBytes};
        let user = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let body = (&OctetStreamBytes::from(b"old".to_vec()))
            .encrypt_with_key(&user)
            .unwrap()
            .to_buffer()
            .unwrap();
        open_session(user, None).unwrap();
        let cipher = r#"{"id":"c1","attachments":[{"id":"a1"}]}"#;
        assert_eq!(decrypt_attachment(cipher, "a1", &body).unwrap(), b"old");
    }

    #[test]
    fn prf_roundtrip_preserves_v2_xaes_and_reads_legacy_v1() {
        let prf = STANDARD.encode([42u8; 32]);
        // V2 XAes256Gcm user key must roundtrip without turning into a V1 Aes256CbcKey.
        let v2 = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::XAes256Gcm);
        let expected_b64 = v2.to_base64();
        SESSION.replace(Some(Session {
            user: v2,
            private: None,
            orgs: HashMap::new(),
            security_version: 2,
        }));
        let wrapped = prf_protect_user_key(&prf).unwrap();
        let unwrapped = prf_user_key(&prf, &wrapped).unwrap();
        assert!(matches!(unwrapped, SymmetricCryptoKey::XAes256GcmKey(_)));
        assert_eq!(unwrapped.to_base64(), expected_b64);

        // Legacy V1 base64-string wrapped PRF blob must still open.
        let v1 = SymmetricCryptoKey::make(SymmetricKeyAlgorithm::Aes256CbcHmac);
        let prf_key = derive_symmetric_key_from_prf(&[42u8; 32]).unwrap();
        let legacy_blob = STANDARD
            .encode(v1.to_encoded().to_vec())
            .encrypt_with_key(&prf_key)
            .unwrap()
            .to_string();
        let legacy_unwrapped = prf_user_key(&prf, &legacy_blob).unwrap();
        assert_eq!(legacy_unwrapped.to_base64(), v1.to_base64());
    }
}

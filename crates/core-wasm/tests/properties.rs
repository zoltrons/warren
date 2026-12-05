//! Property-based tests encoding every historical bug class and implicit invariant in `core-wasm`.
use proptest::prelude::*;
use serde_json::{Value, json};
use warren_core_wasm::api;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    /// Invariant: `kdf_from_params` never wraps or accepts out-of-range parameters.
    #[test]
    fn kdf_params_enforce_floors_and_caps(
        kdf_type in prop_oneof![Just(0u8), Just(1u8), 2u8..=255u8],
        iterations in prop_oneof![
            0u32..15,
            4_995u32..5_005,
            599_995u32..600_005,
            1_999_995u32..2_000_005,
            any::<u32>(),
        ],
        memory in prop_oneof![0u32..20, 1020u32..1030, any::<u32>()],
        parallelism in prop_oneof![0u32..20, any::<u32>()],
    ) {
        let res = api::kdf_from_params(kdf_type, iterations, memory, parallelism);
        match kdf_type {
            0 => prop_assert_eq!(res.is_ok(), (5_000..=2_000_000).contains(&iterations)),
            1 => prop_assert_eq!(
                res.is_ok(),
                (2..=10).contains(&iterations)
                    && (16..=1024).contains(&memory)
                    && (1..=16).contains(&parallelism)
            ),
            _ => prop_assert!(res.is_err()),
        }
    }

    /// Invariant: `totp` never panics on arbitrary UTF-8, `otpauth://`, or `steam://` inputs;
    /// when valid, `code.len() == digits` (1..=10, or 5 for Steam) and `1 <= remaining <= period`.
    #[test]
    fn totp_never_panics_and_satisfies_bounds(
        raw in "\\PC{0,80}",
        unix_ms in -1e12f64..4e12f64,
    ) {
        if let Ok(out) = warren_core_wasm::totp::totp(&raw, unix_ms) {
            let v: Value = serde_json::from_str(&out).unwrap();
            let code = v["code"].as_str().unwrap();
            let period = v["period"].as_u64().unwrap();
            let remaining = v["remaining"].as_u64().unwrap();
            prop_assert!(period >= 1);
            prop_assert!(remaining >= 1 && remaining <= period);
            prop_assert!((1..=10).contains(&code.len()));
        }
    }

    /// Invariant: `otpauth://` URIs with arbitrary digits/period and optional `#fragment` clamp
    /// digits to 1..=10, period >= 1, and strip fragments cleanly.
    #[test]
    fn totp_otpauth_clamps_and_strips_fragment(
        digits in 0u32..25,
        period in 0u32..120,
        frag in "[a-zA-Z0-9_-]{0,16}",
        unix_ms in 0.0f64..2e12f64,
    ) {
        let uri = format!(
            "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits={digits}&period={period}#{frag}"
        );
        let out = warren_core_wasm::totp::totp(&uri, unix_ms).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        let expected_digits = digits.clamp(1, 10) as usize;
        let expected_period = if period > 0 { u64::from(period) } else { 30 };
        prop_assert_eq!(v["code"].as_str().unwrap().len(), expected_digits);
        prop_assert_eq!(v["period"].as_u64().unwrap(), expected_period);
        let rem = v["remaining"].as_u64().unwrap();
        prop_assert!(rem >= 1 && rem <= expected_period);
    }

    /// Invariant: password generator always obeys length, min-counts, avoidAmbiguous, and maxConsecutive.
    #[test]
    fn generator_satisfies_constraints(
        length in 5u32..64,
        min_lower in 0u32..5,
        min_upper in 0u32..5,
        min_num in 0u32..5,
        min_special in 0u32..5,
        avoid in any::<bool>(),
        max_consec in prop_oneof![Just(0u32), 2u32..5],
    ) {
        let opts = json!({
            "type": "password",
            "length": length,
            "lowercase": true,
            "uppercase": true,
            "numbers": true,
            "special": true,
            "minLowercase": min_lower,
            "minUppercase": min_upper,
            "minNumber": min_num,
            "minSpecial": min_special,
            "avoidAmbiguous": avoid,
            "maxConsecutive": max_consec,
        });
        let pw = warren_core_wasm::generator::generate(&opts.to_string()).unwrap();
        let expected_len = length.max(min_lower + min_upper + min_num + min_special) as usize;
        prop_assert_eq!(pw.chars().count(), expected_len);
        prop_assert!(pw.chars().filter(char::is_ascii_lowercase).count() >= min_lower as usize);
        prop_assert!(pw.chars().filter(char::is_ascii_uppercase).count() >= min_upper as usize);
        prop_assert!(pw.chars().filter(char::is_ascii_digit).count() >= min_num as usize);
        prop_assert!(pw.chars().filter(|c| "!@#$%^&*".contains(*c)).count() >= min_special as usize);
        if avoid {
            prop_assert!(!pw.contains(['l', 'I', 'O', '0', '1']));
        }
        if max_consec > 0 {
            let chars: Vec<char> = pw.chars().collect();
            prop_assert!(chars.windows(max_consec as usize + 1).all(|w| w.iter().any(|c| *c != w[0])));
        }
    }

    /// Invariant: `regex_test` never panics on arbitrary patterns/inputs and is deterministic across cache hits.
    #[test]
    fn regex_test_never_panics_and_cache_is_deterministic(
        pattern in "\\PC{0,40}",
        text in "\\PC{0,80}",
    ) {
        let first = warren_core_wasm::regex_test(&pattern, &text);
        let second = warren_core_wasm::regex_test(&pattern, &text);
        prop_assert_eq!(first, second);
    }

    /// Invariant: `password_open_export` rejects missing or invalid `kdfType` instead of silently coercing to 0.
    #[test]
    fn password_open_export_rejects_bad_kdf_type(
        bad_type in prop_oneof![Just(json!(null)), Just(json!("0")), Just(json!(-1)), Just(json!(2)), Just(json!(999999999999u64))]
    ) {
        let payload = json!({
            "encrypted": true,
            "passwordProtected": true,
            "kdfType": bad_type,
            "kdfIterations": 600_000,
            "salt": "AAAAAAAAAAAAAAAAAAAAAA==",
            "encKeyValidation_DO_NOT_EDIT": "2.a|b|c",
            "data": "2.a|b|c"
        });
        prop_assert!(api::password_open_export(&payload.to_string(), "pw").is_err());
    }
}

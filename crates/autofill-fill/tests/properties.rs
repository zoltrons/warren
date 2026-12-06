//! Property-based tests encoding every historical autofill safety invariant.
use std::collections::{HashMap, HashSet};

use autofill_cpd::{ButtonDetails, CollectedPageDetails, FieldDetails, FormDetails};
use autofill_fill::{FillIntent, filler::Submit, plan_fill};
use proptest::prelude::*;

fn arb_field(id: u32) -> impl Strategy<Value = FieldDetails> {
    (
        prop_oneof![Just(None), (1u32..4).prop_map(Some)],
        prop_oneof![
            Just("text"),
            Just("email"),
            Just("password"),
            Just("tel"),
            Just("number"),
            Just("search"),
            Just("hidden"),
        ],
        prop_oneof![
            Just(None),
            Just(Some("username")),
            Just(Some("username webauthn")),
            Just(Some("current-password")),
            Just(Some("new-password")),
            Just(Some("one-time-code")),
            Just(Some("cc-number")),
            Just(Some("cc-csc")),
            Just(Some("off")),
            Just(Some("email")),
            Just(Some("email webauthn")),
        ],
        prop_oneof![
            Just(None),
            Just(Some("user")),
            Just(Some("pass")),
            Just(Some("otp")),
            Just(Some("cvv")),
            Just(Some("confirm_password")),
            Just(Some("custom_note")),
        ],
        prop_oneof![
            Just(None),
            Just(Some(1u32)),
            Just(Some(6u32)),
            Just(Some(64u32))
        ],
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
    )
        .prop_map(
            move |(
                form_id,
                field_type,
                autocomplete_type,
                html_name,
                max_length,
                is_hidden,
                is_masked,
                is_read_only,
                is_disabled,
                is_active,
            )| FieldDetails {
                field_id: id,
                form_id,
                field_type: field_type.into(),
                html_name: html_name.map(str::to_owned),
                html_id: html_name.map(str::to_owned),
                autocomplete_type: autocomplete_type.map(str::to_owned),
                max_length,
                block_path: vec![form_id.unwrap_or(99)],
                is_hidden,
                is_masked,
                is_read_only,
                is_disabled,
                is_active,
                ..Default::default()
            },
        )
}

fn arb_button(id: u32) -> impl Strategy<Value = ButtonDetails> {
    (
        prop_oneof![Just(None), (1u32..4).prop_map(Some)],
        prop_oneof![
            Just(Some("Sign in")),
            Just(Some("Log in")),
            Just(Some("Delete account")),
            Just(Some("Cancel")),
            Just(Some("Create account")),
            Just(None),
        ],
        any::<bool>(),
        any::<bool>(),
    )
        .prop_map(move |(form_id, text, is_submit, is_hidden)| ButtonDetails {
            field_id: id,
            form_id,
            text: text.map(str::to_owned),
            is_submit,
            is_hidden,
            block_path: vec![form_id.unwrap_or(99)],
        })
}

fn arb_page() -> impl Strategy<Value = CollectedPageDetails> {
    (
        (0usize..10).prop_flat_map(|n| {
            (0..n)
                .map(|i| arb_field((i + 1) as u32))
                .collect::<Vec<_>>()
        }),
        (0usize..4).prop_flat_map(|n| {
            (0..n)
                .map(|i| arb_button((100 + i) as u32))
                .collect::<Vec<_>>()
        }),
        any::<bool>(),
    )
        .prop_map(
            |(fields, buttons, buttons_truncated)| CollectedPageDetails {
                origin: "https://example.com".into(),
                forms: (1u32..4)
                    .map(|id| FormDetails {
                        form_id: id,
                        ..Default::default()
                    })
                    .collect(),
                fields,
                buttons,
                buttons_truncated,
            },
        )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    /// Core autofill safety invariants over arbitrary DOMs:
    /// 1. Hidden, read-only, or disabled fields are NEVER filled.
    /// 2. No duplicate `field_id` in `ops`.
    /// 3. `autocomplete="one-time-code"` NEVER receives `source == "password"`.
    /// 4. With `only_empty: true` (page load), `submit` is NEVER emitted, and `new-password`
    ///    fields are NEVER filled.
    /// 5. With `password_only: true`, `username` is never emitted without a `password` or `custom:` op.
    /// 6. With `buttons_truncated: true`, `Submit::Enter` is NEVER emitted.
    /// 7. `Submit::Click` never clicks a hidden button.
    #[test]
    fn fill_plan_preserves_all_safety_invariants(
        page in arb_page(),
        only_empty in any::<bool>(),
        password_only in any::<bool>(),
        has_totp in any::<bool>(),
        autosubmit in any::<bool>(),
    ) {
        let intent = FillIntent::Login {
            only_empty,
            password_only,
            has_totp,
            autosubmit,
            custom_fields: vec!["custom_note".into()],
        };
        let result = plan_fill(&page, &intent);
        let by_id: HashMap<u32, &FieldDetails> =
            page.fields.iter().map(|f| (f.field_id, f)).collect();

        let mut seen = HashSet::new();
        for op in &result.ops {
            prop_assert!(seen.insert(op.field_id), "duplicate op for field {}", op.field_id);
            let f = by_id.get(&op.field_id).expect("op targets existing field");
            prop_assert!(
                f.is_fillable(),
                "filled non-fillable field {} (hidden={}, ro={}, dis={})",
                f.field_id,
                f.is_hidden,
                f.is_read_only,
                f.is_disabled
            );
            if f.has_autocomplete("one-time-code") || f.has_autocomplete("cc-csc") {
                prop_assert_ne!(
                    op.source.as_str(),
                    "password",
                    "password filled into OTP or card security code field"
                );
            }
            if f.max_length == Some(1)
                && !f.has_autocomplete("current-password")
                && !f.has_autocomplete("new-password")
            {
                prop_assert_ne!(
                    op.source.as_str(),
                    "password",
                    "password filled into 1-char segmented box"
                );
            }
            if only_empty {
                prop_assert!(
                    !f.has_autocomplete("new-password"),
                    "page-load fill targeted new-password field {}",
                    f.field_id
                );
            }
        }

        if password_only && result.ops.iter().any(|o| o.source == "username") {
            prop_assert!(
                result.ops.iter().any(|o| o.source == "password" || o.source.starts_with("custom:")),
                "password_only fill emitted username without a password"
            );
        }

        if only_empty {
            prop_assert!(result.submit.is_none(), "page-load fill emitted submit");
        }
        if page.buttons_truncated {
            prop_assert!(
                !matches!(result.submit, Some(Submit::Enter { .. })),
                "emitted Enter when buttons were truncated"
            );
        }
        if let Some(Submit::Click { field_id, .. }) = result.submit {
            let btn = page
                .buttons
                .iter()
                .find(|b| b.field_id == field_id)
                .expect("submit clicks existing button");
            prop_assert!(!btn.is_hidden);
        }
    }
}

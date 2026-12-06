use crate::field_ext::belongs_with;
use autofill_clue::Rule;
use autofill_cpd::{ButtonDetails, FieldDetails, normalize_text};

static SUBMITS: Rule = Rule::new(|| {
    regex_lite::Regex::new(r"log.?in|log.?on|sign.?in|giri[sş]|continue|devam|submit|next")
        .expect("valid pattern")
});
static NEVER: Rule = Rule::new(|| {
    regex_lite::Regex::new(r"sign.?up|regist|create|forgot|reset|cancel|back|delete|remove|deactivat|close|unsubscrib|sil|kald[iı]r|google|apple|facebook|microsoft|github|sso|passkey|show|hide|kay[iı]t|unut|iptal|göster").expect("valid pattern")
});

fn score(button: &ButtonDetails) -> i32 {
    let text = normalize_text(button.text.as_deref().unwrap_or(""));
    if NEVER.test(&text) {
        return 0;
    }
    i32::from(button.is_submit) * 2 + i32::from(SUBMITS.test(&text)) * 3
}

/// The button that submits the login `password` is part of. Only an actual submit button or one that
/// says it logs in: a click on anything else may do anything at all.
pub fn best_submit_button<'a>(
    buttons: &'a [ButtonDetails],
    password: &FieldDetails,
) -> Option<&'a ButtonDetails> {
    let mut best: Option<(&ButtonDetails, i32)> = None;
    for b in buttons
        .iter()
        .filter(|b| !b.is_hidden && belongs_with(b, password))
    {
        let s = score(b);
        if s > 0 && best.is_none_or(|(_, top)| s > top) {
            best = Some((b, s));
        }
    }
    best.map(|(b, _)| b)
}

/// True when the form's own submit button does something other than log in (`Reset password`,
/// `Delete account`): Enter in the password field would press it, so there must be no fallback.
pub fn refuses_enter(buttons: &[ButtonDetails], password: &FieldDetails) -> bool {
    buttons.iter().any(|b| {
        !b.is_hidden
            && b.is_submit
            && belongs_with(b, password)
            && NEVER.test(&normalize_text(b.text.as_deref().unwrap_or("")))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn button(id: u32, form: Option<u32>, text: &str, is_submit: bool) -> ButtonDetails {
        ButtonDetails {
            field_id: id,
            form_id: form,
            text: Some(text.into()),
            is_submit,
            block_path: vec![7],
            ..Default::default()
        }
    }

    fn pass(form: Option<u32>) -> FieldDetails {
        FieldDetails {
            form_id: form,
            block_path: vec![7],
            ..Default::default()
        }
    }

    #[test]
    fn prefers_the_login_button() {
        let buttons = [
            button(1, Some(1), "Show password", false),
            button(2, Some(1), "", true),
            button(3, Some(1), "Sign in", true),
        ];
        assert_eq!(
            best_submit_button(&buttons, &pass(Some(1)))
                .unwrap()
                .field_id,
            3
        );
    }

    #[test]
    fn never_presses_other_buttons() {
        let buttons = [
            button(1, Some(1), "Create account", true),
            button(2, Some(1), "Sign in with Google", true),
            button(3, Some(2), "Sign in", true),
            button(4, Some(1), "Options", false),
        ];
        assert!(best_submit_button(&buttons, &pass(Some(1))).is_none());
    }

    #[test]
    fn formless_logins_look_in_their_block() {
        let mut far = button(2, None, "Sign in", false);
        far.block_path = vec![8];
        assert!(best_submit_button(&[far], &pass(None)).is_none());
        assert_eq!(
            best_submit_button(&[button(1, None, "Log in", false)], &pass(None))
                .unwrap()
                .field_id,
            1
        );
    }

    #[test]
    fn a_destructive_submit_is_never_pressed_or_bypassed() {
        let buttons = [button(1, Some(1), "Delete account", true)];
        assert!(best_submit_button(&buttons, &pass(Some(1))).is_none());
        assert!(refuses_enter(&buttons, &pass(Some(1))));
        // A "Forgot password?" link next to a login does not block Enter.
        assert!(!refuses_enter(
            &[button(2, Some(1), "Forgot password?", false)],
            &pass(Some(1))
        ));
    }

    #[test]
    fn hidden_buttons_do_not_count() {
        let mut b = button(1, Some(1), "Sign in", true);
        b.is_hidden = true;
        assert!(best_submit_button(&[b], &pass(Some(1))).is_none());
    }

    #[test]
    fn turkish_uppercase_submit_and_destructive_buttons() {
        let buttons = [
            button(1, Some(1), "SİL", true),
            button(2, Some(1), "GİRİŞ", false),
        ];
        assert!(refuses_enter(&buttons[..1], &pass(Some(1))));
        assert_eq!(
            best_submit_button(&buttons, &pass(Some(1)))
                .unwrap()
                .field_id,
            2
        );
    }
}

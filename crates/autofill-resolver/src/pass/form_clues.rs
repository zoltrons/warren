//! Pass 1: what each form is for. Formless fields form one virtual form, `None`.
use crate::pipeline::State;
use autofill_clue::field_clue::{
    CHANGE_EMAIL, LOGIN_STEP, MENU_CARD, NEWSLETTER, SIGNUP_ATTRS, SSH_KEY, is_real_password,
};
use autofill_cpd::{CollectedPageDetails, FieldDetails, normalize_text};
use autofill_designation::FormDesignation;

/// The fields a form owns; without a form, fields sharing `block` (or all formless fields if empty).
fn members<'a>(
    page: &'a CollectedPageDetails,
    form: Option<u32>,
    block: &'a [u32],
) -> impl Iterator<Item = &'a FieldDetails> {
    page.fields.iter().filter(move |f| match form {
        Some(_) => f.form_id == form,
        None if !block.is_empty() => f.form_id.is_none() && f.shares_block(block),
        None => true,
    })
}

/// True for a registration form or formless sign-up block. A password field is required: a lone "Sign up" is
/// as often a newsletter box. Attributes and action buttons only, since login forms often link to "Sign up".
pub fn is_signup(page: &CollectedPageDetails, form: Option<u32>) -> bool {
    is_signup_in(page, form, &[])
}

pub fn is_signup_in(page: &CollectedPageDetails, form: Option<u32>, block: &[u32]) -> bool {
    let passwords: Vec<&FieldDetails> = members(page, form, block)
        .filter(|f| is_real_password(f))
        .collect();
    if passwords.is_empty()
        || passwords
            .iter()
            .any(|p| p.has_autocomplete("current-password"))
    {
        return false;
    }
    if passwords.len() > 1 || passwords.iter().any(|p| p.has_autocomplete("new-password")) {
        return true;
    }
    let mut parts: Vec<&str> = vec![];
    let has_login_btn = |btns: &[&str]| {
        btns.iter().any(|t| {
            let n = normalize_text(t);
            LOGIN_STEP.test(&n) && !SIGNUP_ATTRS.test(&n)
        })
    };
    if let Some(id) = form {
        if let Some(details) = page.forms.iter().find(|f| f.form_id == id) {
            parts.push(details.html_id.as_deref().unwrap_or(""));
            parts.push(details.html_name.as_deref().unwrap_or(""));
            parts.push(details.action.as_deref().unwrap_or(""));
        }
        let has_submit = page
            .buttons
            .iter()
            .any(|b| !b.is_hidden && b.is_submit && b.form_id == form);
        let btns: Vec<&str> = page
            .buttons
            .iter()
            .filter(|b| !b.is_hidden && b.form_id == form && (!has_submit || b.is_submit))
            .filter_map(|b| b.text.as_deref())
            .collect();
        if has_submit || !has_login_btn(&btns) {
            parts.extend(btns);
        }
    } else if !block.is_empty() {
        let btns: Vec<&str> = page
            .buttons
            .iter()
            .filter(|b| {
                !b.is_hidden
                    && b.form_id.is_none()
                    && b.block_path.iter().any(|id| block.contains(id))
            })
            .filter_map(|b| b.text.as_deref())
            .collect();
        if !has_login_btn(&btns) {
            parts.extend(btns);
        }
    } else {
        return false;
    }
    SIGNUP_ATTRS.test(&normalize_text(&parts.join(" ")))
}

pub fn designate_in(
    page: &CollectedPageDetails,
    form: Option<u32>,
    block: &[u32],
) -> FormDesignation {
    let passwords: Vec<&FieldDetails> = members(page, form, block)
        .filter(|f| is_real_password(f))
        .collect();
    let current = passwords
        .iter()
        .any(|p| p.has_autocomplete("current-password"));
    let fresh = passwords.iter().any(|p| p.has_autocomplete("new-password"));
    if current && (fresh || passwords.len() > 1) {
        return FormDesignation::ChangePassword;
    }
    if is_signup_in(page, form, block) {
        return FormDesignation::Registration;
    }
    if !passwords.is_empty() {
        return FormDesignation::Login;
    }
    let text = |f: &FieldDetails| f.hint();
    if members(page, form, block).any(|f| {
        f.has_autocomplete("cc-number") || f.has_autocomplete("cc-csc") || MENU_CARD.test(&text(f))
    }) {
        return FormDesignation::Payment;
    }
    let details = form.and_then(|id| page.forms.iter().find(|f| f.form_id == id));
    let form_text = details.map_or(String::new(), |d| {
        normalize_text(&format!(
            "{} {}",
            d.action.as_deref().unwrap_or(""),
            d.text.as_deref().unwrap_or("")
        ))
    });
    if members(page, form, block).any(|f| SSH_KEY.test(&text(f))) {
        return FormDesignation::SshKey;
    }
    if CHANGE_EMAIL.test(&form_text) {
        return FormDesignation::ChangeEmail;
    }
    if NEWSLETTER.test(&form_text) || members(page, form, block).any(|f| NEWSLETTER.test(&text(f)))
    {
        return FormDesignation::Newsletter;
    }
    FormDesignation::None
}

fn designate(page: &CollectedPageDetails, form: Option<u32>) -> FormDesignation {
    designate_in(page, form, &[])
}

pub fn run(state: &mut State) {
    let page = state.page;
    state.forms.insert(None, designate(page, None));
    for form in &page.forms {
        state
            .forms
            .insert(Some(form.form_id), designate(page, Some(form.form_id)));
    }
}

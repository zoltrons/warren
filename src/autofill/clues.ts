// Field text normalization, regex clues, autocomplete token map, and predicate helpers.
import type { FieldDetails } from "../shared/messages.ts";

export type AutofillType =
  | "None" | "Name" | "HonorificPrefix" | "GivenName" | "AdditionalName" | "FamilyName" | "HonorificSuffix"
  | "Nickname" | "OrganizationTitle" | "Organization" | "Username" | "CurrentPassword" | "NewPassword"
  | "OneTimeCode" | "StreetAddress" | "AddressLine1" | "AddressLine2" | "AddressLine3" | "AddressLevel1"
  | "AddressLevel2" | "AddressLevel3" | "AddressLevel4" | "Country" | "CountryName" | "PostalCode"
  | "CcName" | "CcGivenName" | "CcAdditionalName" | "CcFamilyName" | "CcNumber" | "CcExp" | "CcExpMonth"
  | "CcExpYear" | "CcCsc" | "CcType" | "TransactionCurrency" | "TransactionAmount" | "Language"
  | "Bday" | "BdayDay" | "BdayMonth" | "BdayYear" | "Sex" | "Url" | "Photo"
  | "Tel" | "TelCountryCode" | "TelNational" | "TelAreaCode" | "TelLocal" | "TelLocalPrefix" | "TelLocalSuffix" | "TelExtension"
  | "Email" | "Impp";

export const AC_TOKENS: ReadonlyMap<string, AutofillType> = new Map([
  ["name", "Name"], ["honorific-prefix", "HonorificPrefix"], ["given-name", "GivenName"], ["additional-name", "AdditionalName"],
  ["family-name", "FamilyName"], ["honorific-suffix", "HonorificSuffix"], ["nickname", "Nickname"], ["organization-title", "OrganizationTitle"],
  ["organization", "Organization"], ["username", "Username"], ["current-password", "CurrentPassword"], ["new-password", "NewPassword"],
  ["one-time-code", "OneTimeCode"], ["street-address", "StreetAddress"], ["address-line1", "AddressLine1"], ["address-line2", "AddressLine2"],
  ["address-line3", "AddressLine3"], ["address-level1", "AddressLevel1"], ["address-level2", "AddressLevel2"], ["address-level3", "AddressLevel3"],
  ["address-level4", "AddressLevel4"], ["country", "Country"], ["country-name", "CountryName"], ["postal-code", "PostalCode"],
  ["cc-name", "CcName"], ["cc-given-name", "CcGivenName"], ["cc-additional-name", "CcAdditionalName"], ["cc-family-name", "CcFamilyName"],
  ["cc-number", "CcNumber"], ["cc-exp", "CcExp"], ["cc-exp-month", "CcExpMonth"], ["cc-exp-year", "CcExpYear"], ["cc-csc", "CcCsc"],
  ["cc-type", "CcType"], ["transaction-currency", "TransactionCurrency"], ["transaction-amount", "TransactionAmount"], ["language", "Language"],
  ["bday", "Bday"], ["bday-day", "BdayDay"], ["bday-month", "BdayMonth"], ["bday-year", "BdayYear"], ["sex", "Sex"], ["url", "Url"],
  ["photo", "Photo"], ["tel", "Tel"], ["tel-country-code", "TelCountryCode"], ["tel-national", "TelNational"], ["tel-area-code", "TelAreaCode"],
  ["tel-local", "TelLocal"], ["tel-local-prefix", "TelLocalPrefix"], ["tel-local-suffix", "TelLocalSuffix"], ["tel-extension", "TelExtension"],
  ["email", "Email"], ["impp", "Impp"],
]);

export const W = {
  acUsername: 8, acEmail: 6, typeEmail: 4, userDisplay: 3, userCode: 2, userWeak: 1, typeTel: 1,
  passNotNew: 10, acCurrentPass: 20, passNamed: 2, formHasPass: 2, signupPenalty: 12,
  userBeforePass: 6, activeForm: 1, preferActive: 100, neighbour: 1,
} as const;

export const TEXTLIKE: ReadonlySet<string> = new Set(["text", "email", "tel", "", "password"]);
export const OTP_TYPES: ReadonlySet<string> = new Set(["text", "tel", "number", "password", ""]);

const PASS_BASE = "passw|passwd|password|pwd|parola|[sş]ifre|passwort|kennwort|mot.?de.?passe|contrase[nñ]a|senha|wachtwoord|has[lł]o|парол|密码|密碼|パスワード|비밀번호";
const OTP_BASE = "one.?time|(?:^|[^a-z])otp(?:$|[^a-z]|code)|totp|2fa|mfa|verification.?code|do[gğ]rulama.?kodu|onay.?kodu|tek.?kullan[iı]ml[iı]k|sms.?kodu|sicherheitscode|best[aä]tigungscode|code.?de.?v[eé]rification|c[oó]digo.?de.?verifica(ci[oó]n|[cç][aã]o)|codice.?di.?verifica|код.?подтвержд|kod.?weryfikacyjny|verificatiecode";

export const RE = {
  otp: new RegExp(`${OTP_BASE}|verification|confirmation.?code|security.?code|g[uü]venlik.?kodu|captcha`),
  passOtp: new RegExp(`${OTP_BASE}|confirmation.?code|security.?code|g[uü]venlik.?kodu|captcha`),
  standaloneOtp: new RegExp(`${OTP_BASE}|authenticator`),
  captcha: /captcha/,
  // A field labelled only "Code" (Instagram 2FA): an OTP only when alone in its form, see isLoneCode.
  bareCode: /^(?:enter\s+)?(?:the\s+|your\s+)?(?:\d+.digit\s+)?(?:code|kod|kodu)$/,
  skip: /search|(^|\s)q(\s|$)|query|newsletter|subscribe|promo|coupon|discount|voucher|gift.?card|quantity|suche|recherche|buscar|b[uú]squeda|cerca|pesquis|поиск|szukaj|zoek|gutschein|cup[oó]n|cupom|промокод|kupon|kortingscode/,
  honeypot: /honeypot|(^|\W)hp_|leave.?(this.?)?(field.?)?(blank|empty)|do.?not.?fill/,
  user: /user|logon|login|sign.?in|e-?mail|mail|account|acct|identifier|customer|member|client|usr|uname|handle|nick|correo|benutzer|usuario|utilisateur|utente|gebruiker|kullan[iı]c[iı]|e-?posta|kimlik|tckn|tc.?no|m[uü][sş]teri|nutzername|identifiant|usu[aá]rio|utilizador|u[zż]ytkownik|пользовател|логин|почта/,
  pass: new RegExp(`${PASS_BASE}|\\bpass\\b|\\bpin\\b`),
  textPass: new RegExp(PASS_BASE),
  passHint: /\bhint\b|question|answer|ipucu|soru/,
  fresh: /\bnew\b|new.?pass|new.?pwd|new.?parola|confirm|repeat|retype|regis|sign.?up|create|join|yeni|tekrar|neu(?:es)?|nouveau|nuevo|nova|нов/,
  confirm: /confirm|repeat|retype|again|verify|tekrar|wiederhol|confirmer|confirmar|повтор|确认|確認/,
  signupText: /sign.?up|register|create.?account|new.?account|join now|kay[iı]t|üye ol|hesap olu[sş]tur|registr|konto.?erstellen|inscri|cr[eé]er.?un.?compte|crear.?cuenta|criar.?conta|crea.?account|регистрац|зарегистр|za[lł][oó][zż].?konto|account.?aanmaken/,
  signupAttrs: /sign.?up|regist|create.?(an.?|your.?)?account|new.?account|join|kay[iı]t|kaydol|üye ol|hesap olu[sş]tur|s'inscrire|cr[eé]er.?un.?compte|crear.?cuenta|cadastrar|зарегистр|注册|新規登録/,
  currentPass: /current|existing|old.?pass|mevcut|eski|[sş]u.?anki|aktuell|bisherig|altes|actuel|ancien|actual|antigua|atual|attuale|vecchia|текущ|стар/,
  newsletter: /newsletter|subscribe|bülten|abonn|suscrib|iscriviti|nieuwsbrief|рассылк/,
  loginStep: /log.?in|log.?on|sign.?in|continue|next|giri[sş]|devam|ileri|anmeld|einlogg|weiter|connexion|suivant|iniciar|siguiente|entrar|войти|далее|se.?connecter|accedi|avanti|continua|pr[oó]ximo|zaloguj|dalej|inloggen|volgende|doorgaan|登录|ログイン/,
  // A button that only signs in: unlike loginStep, no "Continue" or "Next", which sign-ups use too.
  loginOnly: /log.?in|log.?on|sign.?in|giri[sş]|oturum a[cç]|anmelden|einlogg|se.?connecter|connexion|iniciar|entrar|войти|accedi|zaloguj|inloggen|登录|ログイン/,
  resetText: /reset|change|update|new.?pass|set.?(a.?|your.?)?pass|s[iı]f[iı]rla|de[gğ]i[sş]tir|zur[uü]cksetz|[aä]ndern|r[eé]initialis|restablec|cambiar/,
  federated: /google|apple|facebook|microsoft|github|linkedin|twitter|\bsso\b|passkey/,
  changeEmail: /change.?e-?mail|new.?e-?mail|update.?e-?mail/,
  sshKey: /ssh.?key|public.?key/,
  giftCard: /gift.?card|hediye.?kart/,
  combinedExp: /\b(?:mm|aa)\s*[/-]\s*(?:yy|yyyy)\b/,
  addressLabel: /adres.?(?:ba[sş]l[iı][gğ]|ad[iı]|etiket)|address.?(?:title|alias|nick|label|name)/,
  birthday: /birth|bday|(^|\W)dob($|\W)|nacimiento|naissance|geburt|do[gğ]um/,
  dayField: /(^|\W)(?:day|dob|birth|g[uü]n|tag|jour|d[ií]a)($|\W)/,
  // Fields only a bank account, a driver's license, a passport or an SSH key fills: the inline menu offers those there.
  menuDocument: /iban|swift|routing.?(num|no)|sort.?code|account.?(num|no)|hesap.?no|kontonummer|passport|pasaport|reisepass|passeport|pasaporte|licen[cs]e.?(num|no)|driver.?s?.?licen|ehliyet|s[uü]r[uü]c[uü].?belge|t\.?c\.?.?kimlik|f[uü]hrerschein|permis.?de.?conduire|ssh.?key|public.?key|genel.?anahtar/,
  menuCard: /card.?num|cc.?num|cvc|cvv|csc|card.?holder|expir|kartennummer|karteninhaber|num[eé]ro.?de.?(la.?)?carte|n[uú]mero.?d[eo].?(la.?)?(tarjeta|cart[aã]o)|numero.?(della.?)?carta|номер.?карт|numer.?karty|kaartnummer|kart.?(numaras[iı]|no\b|sahibi|hamili|[uü]zerindeki)|son.?kullanma/,
  menuLogin: /user|login|e-?mail|account|phone|kullan[iı]c[iı]|e-?posta|kimlik|tckn|tc.?no|m[uü][sş]teri|cep.?tel|telefon|gsm|benutzer|usuario|usu[aá]rio|utilisateur|identifiant|utente|gebruiker|u[zż]ytkownik|пользовател|логин|почта|correo|courriel/,
} as const;

// Card, identity and address labels in English, German, French, Spanish, Italian, Portuguese, Russian, Polish, Dutch
// and Turkish. Order matters: the first rule an item has a value for wins, so full-name phrases come before given names
// and a card holder before both.
export const FORM_RULES: readonly (readonly [string, RegExp])[] = [
  ["cc-number", /card.?(num|number)|cc.?(num|number)|cardnumber|kartennummer|num[eé]ro.?de.?(la.?)?carte|n[uú]mero.?d[eo].?(la.?)?(tarjeta|cart[aã]o)|numero.?(della.?)?carta|номер.?(?:кредитной.?)?карт|numer.?karty|kaartnummer|kart.?(numaras[iı]|no\b)/],
  ["cc-csc", /cvc|cvv|csc|security.?code|g[uü]venlik.?kodu|pr[uü]fziffer|kartenpr[uü]fnummer|cryptogramme|c[oó]digo.?de.?seguridad|c[oó]digo.?de.?seguran[cç]a|codice.?di.?sicurezza|beveiligingscode/],
  ["cc-name", /card.?holder|name.?(on|of).?card|cc.?name|karteninhaber|(?:titulaire|d[eé]tenteur).?de.?la.?carte|nom.?sur.?la.?carte|titular.?(de.?la.?tarjeta|do.?cart)|nombre.?(?:en.?la|de).?tarjeta|titolare.?(?:della.?)?carta|nome.?(no|do).?cart[aã]o|владел.*карт|имя.?на.?карт|w[lł]a[sś]ciciel.?karty|kaarthouder|naam.?op.?de.?kaart|kart.?(sahibi|hamili|[uü]zerindeki)/],
  ["cc-exp", /\b(?:mm|aa)\s*[/-]\s*(?:yy|yyyy)\b/],
  ["cc-exp-month", /exp.*(month|\bmm\b)|(^|\W)month|monat|(^|\W)mois($|\W)|(^|\W)m[eê]s($|\W)|(^|\W)mese($|\W)|месяц|miesi[aą]c|(^|\W)maand($|\W)|(?<!\p{L})ay[iı]?(?!\p{L})/u],
  ["cc-exp-year", /exp.*(year|\byy|yyyy)|(^|\W)year|jahr|ann[eé]e|(^|\W)(a[nñ]o|anno|rok|jaar)($|\W)|(^|[\s_])год($|[\s_])|(?<!\p{L})y[iı]l[iı]?(?!\p{L})/u],
  ["cc-exp", /expir|exp.?(date|iration)|valid.?thru|ablauf|g[uü]ltig.?bis|vencimiento|caducidad|scadenza|validade|vencimento|срок.?действ|годен|wa[zż]no[sś][cć]|vervaldatum|geldig.?tot|son.?kullanma|(?<!\p{L})skt(?!\p{L})/u],
  ["cc-type", /card.?type|brand|kartentyp|type.?de.?carte|tipo.?d[ie].?(tarjeta|carta|cart[aã]o)|тип.?карт|typ.?karty|kaarttype|kart.?(tipi|t[uü]r[uü])/],
  ["organization", /company|organi[sz]ation|firm(?:a|en)|ragione.?sociale|unternehmen|soci[eé]t[eé]|entreprise|empresa|azienda|организац|компани|bedrijf|[sş]irket/],
  ["name", /first.?(?:and|&).?last.?name|nombre.?(y.?apellidos?|completo)|nome.?(e.?cognome|completo)|nom.?complet|vollst[aä]ndiger.?name|imi[eę].?i.?nazwisko|имя.?и.?фамилия|(^|[\s_])фио($|[\s_])|volledige.?naam|(?<!\p{L})ad[iı]?(?:n[iı]z)?.?(?:ve.?)?soyad/u],
  ["given-name", /first.?name|fname|given|vorname|pr[eé]nom|(^|[\W_])(nombre|nome)($|[\W_])|имя|imi[eę]|voornaam|(?<!\p{L})(?:ad[iı]n[iı]z|isim|isminiz)(?!\p{L})|(?<![-_\p{L}])ad(?![-_\p{L}])/u],
  ["additional-name", /middle.?name|mname|segundo.?nombre|отчество|tussenvoegsel/],
  // A lone French "Nom" sits beside "Prénom" on most forms, so it is the family name.
  ["family-name", /last.?name|lname|surname|family|nachname|(^|\W)nom($|\W)|apellido|cognome|sobrenome|фамилия|nazwisko|achternaam|soyad|soyisim/],
  ["name", /full.?name|(^|\W)name($|\W)|your.?name|(^|\W)naam($|\W)/],
  ["email", /e-?mail|courriel|correo|почт[аыуе]|e-?posta/],
  ["tel", /phone|mobile|tel\b|tel[eé]f|t[eé]l[eé]phone|телефон|handy|celular|cellulare|portable|mobiel/],
  // Specific address parts before generic `street-address` so structured names like `shippingAddress.city` or `adres.postaKodu` map to their own part.
  ["country", /country|(?<![-_\p{L}])land(?![-_\p{L}])|(^|\W)pays($|\W)|pa[ií]s|paese|nazione|страна|(^|\W)kraj($|\W)|[uü]lke/u],
  // Not the Italian "CAP": captcha boxes are named "cap" too (e-Devlet).
  ["postal-code", /zip|postal|postcode|postleitzahl|(^|\W)(plz|cep)($|\W)|почтов.*индекс|(^|[\s_])индекс($|[\s_])|kod.?pocztowy|posta.?kodu/],
  ["address-level2", /city|town|stadt|(^|\W)ort($|\W)|wohnort|ville|ciudad|poblaci[oó]n|citt[aà]|cidade|localidad|город|населенный.?пункт|miasto|miejscowo|plaats|[sş]ehir|(?<!\p{L})(?:il[cç]e(?:si|niz)?|semt)(?!\p{L})/u],
  ["address-level1", /state|province|region|county|bundesland|provin[cz]|r[eé]gion|(^|\W)estado($|\W)|regione|regi[aã]o|област|wojew[oó]dztwo|b[oö]lge|eyalet|(?<![-_\p{L}])il(?:i|iniz)?(?![-_\p{L}])/u],
  // Before the whole address: "Address 2" is an address too. Never "Address (max 25 characters)".
  ["address-line2", /(?:address|adres+e?|direcci[oó]n|indirizzo|endere[cç]o|адрес|street|stra(?:ss|ß)e|straat)\D{0,8}2(?!\d)|complemento/],
  ["address-line1", /address.?(1|line.?1)|street|stra(ss|ß)e|(^|\W)rue($|\W)|calle|(^|\W)rua($|\W)|улица|ulica|straat/],
  ["street-address", /street|address|adres|direcci[oó]n|indirizzo|endere[cç]o|адрес/],
];

/**
 * Bank account, driver's license, passport and SSH key fields (keys `doc-*`, values from `formValues` in the worker).
 * Only the keys an item has are tried, so these never compete with a card or an identity. A document's dates, places and
 * issuer come before its number: "Passport expiry date" is a date.
 */
export const DOC_RULES: readonly (readonly [string, RegExp])[] = [
  ["doc-iban", /iban/],
  ["doc-swift", /swift|(^|\W)bic($|\W)/],
  ["doc-routing", /routing|aba.?(num|no)|sort.?code|bankleitzahl|(^|\W)blz($|\W)|transit/],
  ["doc-branch", /branch|[sş]ube|filiale|agencia|ag[eê]ncia/],
  ["doc-account-holder", /account.?holder|name.?on.?(the.?)?account|hesap.?sahibi|kontoinhaber|titulaire|titular/],
  ["doc-account-number", /account.?(num|no)|acct.?(num|no)|hesap.?(no|num)|kontonummer|num[eé]ro.?de.?compte|n[uú]mero.?de.?cuenta|conto/],
  ["doc-bank-name", /bank.?name|banka.?ad|name.?der.?bank|nom.?de.?la.?banque|nombre.?del.?banco|(^|\W)bank($|\W)/],
  ["doc-issuing-state", /issu\w*.?state|state.?of.?issu/],
  ["doc-issuing-country", /issu\w*.?country|country.?of.?issu|veren.?[uü]lke|ausstellungsland|pays.?de.?d[eé]livrance|pa[ií]s.?de.?emisi/],
  ["doc-issuing-authority", /issu\w*.?(authority|office)|authority|makam|beh[oö]rde/],
  ["doc-expiry", /expir|valid.?(until|thru|to)|ge[cç]erlilik|g[uü]ltig.?bis|date.?d.?expiration|vencimiento|caducidad/],
  ["doc-issue-date", /issu\w*.?date|date.?of.?issu|veril\w*.?tarih|ausstellungsdatum|date.?de.?d[eé]livrance|fecha.?de.?(emisi|expedici)/],
  ["doc-birth-place", /place.?of.?birth|birth.?place|do[gğ]um.?yeri|geburtsort|lieu.?de.?naissance|lugar.?de.?nacimiento/],
  ["doc-dob", /birth|(^|\W)dob($|\W)|do[gğ]um.?tarih|geburtsdatum|naissance|nacimiento/],
  ["doc-nationality", /nationality|uyruk|nationalit|nacionalidad|staatsangeh/],
  ["doc-license-class", /licen[cs]e.?(class|categor)|(?:ehliyet|s[uü]r[uü]c[uü].?belge\w*|belge).?s[iı]n[iı]f|f[uü]hrerscheinklasse/],
  ["doc-national-id", /national.?id|t\.?c\.?.?kimlik|tckn|identity.?(num|no)|personalausweis|(^|\W)dni($|\W)/],
  ["doc-passport-number", /passport|pasaport|reisepass|passnummer|passeport|pasaporte/],
  ["doc-license-number", /licen[cs]e.?(num|no)|driver.?s?.?licen|ehliyet.?(no|num)|s[uü]r[uü]c[uü].?belge|f[uü]hrerschein|permis.?de.?conduire|licencia|licen[cs]e/],
  ["doc-ssh-public", /ssh|public.?key|genel.?anahtar|(^|\W)key($|\W)/],
];

export const WEAK_USER = new Set(["username", "email", "userid", "login"]);
const WEAK_AVOID = new Set(["search", "coupon", "promo", "voucher", "discount", "captcha", "honeypot"]);

/** Lower-cases and strips U+0307 (Turkish İ -> i̇ -> i). */
export const normalizeText = (s: string): string => s.toLowerCase().replaceAll("\u0307", "");
const nonblank = (s?: string): string | undefined => (s !== undefined && s.trim() !== "" ? s : undefined);
export const sharesBlock = (a: readonly number[], b: readonly number[]): boolean => a.some((id) => b.includes(id));

export const autocompleteTokens = (f: FieldDetails): string[] =>
  (f.autocompleteType ?? "").trim().split(/\s+/).filter(Boolean).map((t) => t.toLowerCase());

export const effectiveAutocompleteToken = (f: FieldDetails): string | undefined => {
  const tokens = autocompleteTokens(f);
  if (tokens.at(-1) === "webauthn") tokens.pop();
  return tokens.at(-1);
};

export const hasAutocomplete = (f: FieldDetails, token: string): boolean => autocompleteTokens(f).includes(token);

export const isPassword = (f: FieldDetails): boolean =>
  !hasAutocomplete(f, "one-time-code") && !hasAutocomplete(f, "cc-csc") &&
  (f.type === "password" || hasAutocomplete(f, "current-password") || hasAutocomplete(f, "new-password") || f.isMasked === true);

export const isFillable = (f: FieldDetails): boolean => !f.isHidden && !f.isReadOnly && !f.isDisabled;

export function displayText(f: FieldDetails): string {
  const own = [f.placeholder, f.labelAria, f.labelData, f.label, f.title].flatMap((v) => {
    const s = nonblank(v);
    return s !== undefined ? [s] : [];
  });
  if (own.some((s) => /\p{L}/u.test(s))) return normalizeText(own.join(" "));
  return normalizeText(nonblank(f.labelBefore) ?? nonblank(f.labelAfter) ?? "");
}

export const codeText = (f: FieldDetails): string => normalizeText(`${f.htmlName ?? ""} ${f.htmlId ?? ""}`);
export const weakCodeText = (f: FieldDetails): string => normalizeText([f.htmlClass ?? "", ...Object.values(f.dataAttributes)].join(" "));
export const fieldHint = (f: FieldDetails): string => `${codeText(f)} ${displayText(f)}`;

export const hasWeakWord = (f: FieldDetails, words: ReadonlySet<string>): boolean =>
  weakCodeText(f).split(/[^\p{L}\p{N}]+/u).some((w) => words.has(w));

/** A bare "Code" box with no other visible text field in its form is a one-time code; elsewhere "code" is too vague. */
export const isLoneCode = (f: FieldDetails, visible: readonly FieldDetails[]): boolean =>
  !f.isHidden && OTP_TYPES.has(f.type) && !RE.skip.test(fieldHint(f)) &&
  ((f.formId !== undefined && RE.bareCode.test(displayText(f).trim())) ||
    (RE.standaloneOtp.test(weakCodeText(f)) && (f.inputMode === "numeric" || f.maxLength === 6))) &&
  !visible.some((o) => o !== f && o.formId === f.formId && (TEXTLIKE.has(o.type) || o.type === "number"));

export const isAvoided = (f: FieldDetails): boolean => {
  const h = fieldHint(f);
  return f.type === "search" || RE.skip.test(h) || RE.otp.test(h) || RE.honeypot.test(h) || hasWeakWord(f, WEAK_AVOID);
};

export function isRealPassword(f: FieldDetails): boolean {
  if (!isPassword(f)) return false;
  if (hasAutocomplete(f, "current-password") || hasAutocomplete(f, "new-password")) return true;
  const code = codeText(f);
  if (f.maxLength === 1 || RE.menuCard.test(code) || RE.passOtp.test(code)) return false;
  return !(f.isMasked === true && f.type !== "password" && (isAvoided(f) || RE.menuCard.test(fieldHint(f))));
}

export const isTextPassword = (f: FieldDetails): boolean =>
  (f.type === "text" || f.type === "") && RE.textPass.test(fieldHint(f)) && !RE.passHint.test(fieldHint(f));

export const isBlockedFormKey = (key: string, h: string): boolean =>
  (key.startsWith("cc-") && (RE.giftCard.test(h) || RE.birthday.test(h))) ||
  ((key === "street-address" || key.startsWith("address-line")) && RE.addressLabel.test(h)) ||
  (key === "given-name" && RE.birthday.test(h));

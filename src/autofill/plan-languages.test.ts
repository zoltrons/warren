// Card, identity and address labels in the nine languages FORM_RULES knows map to the right value keys, and a
// username label that contains a name word stays a username.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CollectedPageDetails, FieldDetails } from "../shared/messages.ts";
import { analyzePage } from "./classify.ts";
import { planFill } from "./plan.ts";

const labelled = (labels: string[]): FieldDetails[] =>
  labels.map((labelBefore, i) => ({ fieldId: i + 1, formId: 1, type: "text", htmlName: `f${i + 1}`, labelBefore, dataAttributes: {}, blockPath: [1] }));
const page = (fields: FieldDetails[]): CollectedPageDetails => ({ origin: "https://example.test", forms: [{ formId: 1 }], fields, buttons: [], buttonsTruncated: false });

const IDENTITY = ["given-name", "family-name", "name", "email", "tel", "organization", "address-line1", "address-level2", "address-level1", "postal-code", "country"];
const CARD = ["cc-number", "cc-csc", "cc-name", "cc-exp-month", "cc-exp-year", "cc-exp"];
const EXPECTED = [...IDENTITY.filter((k) => k !== "name"), ...CARD];

// Labels in the order of EXPECTED.
const LABELS: Record<string, string[]> = {
  de: ["Vorname", "Nachname", "E-Mail", "Telefon", "Firma", "Straße", "Stadt", "Bundesland", "PLZ", "Land", "Kartennummer", "Prüfziffer", "Karteninhaber", "Monat", "Jahr", "Gültig bis"],
  fr: ["Prénom", "Nom", "Courriel", "Téléphone", "Société", "Rue", "Ville", "Région", "Code postal", "Pays", "Numéro de carte", "Cryptogramme", "Titulaire de la carte", "Mois", "Année", "Date d'expiration"],
  es: ["Nombre", "Apellidos", "Correo electrónico", "Teléfono", "Empresa", "Calle", "Ciudad", "Provincia", "Código postal", "País", "Número de tarjeta", "Código de seguridad", "Nombre en la tarjeta", "Mes", "Año", "Fecha de vencimiento"],
  it: ["Nome", "Cognome", "E-mail", "Telefono", "Azienda", "Indirizzo", "Città", "Provincia", "Codice postale", "Paese", "Numero della carta", "Codice di sicurezza", "Titolare della carta", "Mese", "Anno", "Scadenza"],
  pt: ["Nome", "Sobrenome", "E-mail", "Telefone", "Empresa", "Rua", "Cidade", "Estado", "CEP", "País", "Número do cartão", "Código de segurança", "Nome no cartão", "Mês", "Ano", "Validade"],
  ru: ["Имя", "Фамилия", "Электронная почта", "Телефон", "Организация", "Улица", "Город", "Область", "Почтовый индекс", "Страна", "Номер карты", "CVC", "Владелец карты", "Месяц", "Год", "Срок действия"],
  pl: ["Imię", "Nazwisko", "E-mail", "Telefon", "Firma", "Ulica", "Miasto", "Województwo", "Kod pocztowy", "Kraj", "Numer karty", "CVV", "Właściciel karty", "Miesiąc", "Rok", "Data ważności"],
  nl: ["Voornaam", "Achternaam", "E-mailadres", "Telefoonnummer", "Bedrijf", "Straat", "Plaats", "Provincie", "Postcode", "Land", "Kaartnummer", "Beveiligingscode", "Naam op de kaart", "Maand", "Jaar", "Vervaldatum"],
  tr: ["Adınız", "Soyadınız", "E-posta", "Telefon", "Şirket", "Adres", "Şehir", "Bölge", "Posta kodu", "Ülke", "Kart Numarası", "CVC2", "Kart Üzerindeki Ad Soyad", "Ay", "Yıl", "Son Kullanma Tarihi"],
};

// Italian and Turkish forms label the street line "Indirizzo" / "Adres" (address); "Via" / "Cadde" are too vague on their own.
const STREET_FALLBACK: Record<string, string> = { it: "street-address", tr: "street-address" };

for (const [lang, labels] of Object.entries(LABELS)) {
  test(`a ${lang} identity and card form fills each field from its own value`, () => {
    const p = page(labelled(labels));
    const keys = [...IDENTITY, "street-address", ...CARD];
    const got = Object.fromEntries(planFill(p, { kind: "form", keys }).ops.map((o) => [o.fieldId, o.source]));
    const want = Object.fromEntries(EXPECTED.map((k, i) => [i + 1, k === "address-line1" ? (STREET_FALLBACK[lang] ?? k) : k]));
    assert.deepEqual(got, want);
  });
}

test("full-name phrases fill the whole name, not the given name", () => {
  const p = page(labelled(["Nombre y apellidos", "Nome e cognome", "Nom complet", "Imię i nazwisko", "ФИО", "Volledige naam"]));
  const got = planFill(p, { kind: "form", keys: ["given-name", "family-name", "name"] }).ops.map((o) => o.source);
  assert.deepEqual(got, Array.from({ length: 6 }, () => "name"));
});

test("a username label that holds a name word stays the login's username", () => {
  for (const label of ["Имя пользователя", "Nome utente", "Nombre de usuario", "Nom d'utilisateur", "Nome de usuário", "Nazwa użytkownika", "Gebruikersnaam"]) {
    const [user, pass] = labelled([label, "x"]);
    if (!user || !pass) throw new Error("fixture");
    const p = page([user, { ...pass, type: "password", labelBefore: "" }]);
    assert.equal(analyzePage(p).fields[0]?.menu, "login", label);
    const ops = planFill(p, { kind: "login" }).ops;
    assert.deepEqual(ops.map((o) => [o.fieldId, o.source]), [[1, "username"], [2, "password"]], label);
  }
});

test("Turkish words containing ay/yıl/isim as substrings and snake_case ad/il identifiers do not false-match", () => {
  const p = page([
    ...labelled(["Çay", "Ayında", "Yılında", "İsimler"]),
    { fieldId: 5, formId: 1, type: "text", htmlName: "ad_title", dataAttributes: {}, blockPath: [1] },
    { fieldId: 6, formId: 1, type: "text", htmlName: "ad-id", dataAttributes: {}, blockPath: [1] },
    { fieldId: 7, formId: 1, type: "text", htmlName: "il_code", dataAttributes: {}, blockPath: [1] },
  ]);
  const ops = planFill(p, { kind: "form", keys: [...IDENTITY, ...CARD] }).ops;
  assert.deepEqual(ops, []);
});

test("Turkish e-commerce address, payment (AA/YY + Güvenlik Kodu), phone login, and SMS OTP", () => {
  const trAddress = page([
    { fieldId: 1, formId: 1, type: "text", htmlName: "ad", label: "Ad", dataAttributes: {}, blockPath: [1] },
    { fieldId: 2, formId: 1, type: "text", htmlName: "soyad", label: "Soyad", dataAttributes: {}, blockPath: [1] },
    { fieldId: 3, formId: 1, type: "email", htmlName: "eposta", label: "E-posta Adresi", dataAttributes: {}, blockPath: [1] },
    { fieldId: 4, formId: 1, type: "tel", htmlName: "cepTel", label: "Cep Telefonu", dataAttributes: {}, blockPath: [1] },
    { fieldId: 5, formId: 1, type: "text", htmlName: "firmaAdi", label: "Firma Adı", dataAttributes: {}, blockPath: [1] },
    { fieldId: 6, formId: 1, type: "text", htmlName: "il", label: "İl", dataAttributes: {}, blockPath: [1] },
    { fieldId: 7, formId: 1, type: "text", htmlName: "ilce", label: "İlçe", dataAttributes: {}, blockPath: [1] },
    { fieldId: 8, formId: 1, type: "textarea", htmlName: "acikAdres", label: "Açık Adres", dataAttributes: {}, blockPath: [1] },
    { fieldId: 9, formId: 1, type: "text", htmlName: "postaKodu", label: "Posta Kodu", dataAttributes: {}, blockPath: [1] },
    { fieldId: 10, formId: 1, type: "text", htmlName: "ulke", label: "Ülke", dataAttributes: {}, blockPath: [1] },
  ]);
  const addrGot = Object.fromEntries(planFill(trAddress, { kind: "form", keys: [...IDENTITY, "street-address"] }).ops.map((o) => [o.fieldId, o.source]));
  assert.deepEqual(addrGot, {
    1: "given-name", 2: "family-name", 3: "email", 4: "tel", 5: "organization",
    6: "address-level1", 7: "address-level2", 8: "street-address", 9: "postal-code", 10: "country",
  });

  const trCard = page([
    { fieldId: 1, formId: 1, type: "text", htmlName: "kartSahibi", label: "Kart Üzerindeki İsim", dataAttributes: {}, blockPath: [1] },
    { fieldId: 2, formId: 1, type: "tel", htmlName: "kartNo", label: "Kart Numarası", dataAttributes: {}, blockPath: [1] },
    { fieldId: 3, formId: 1, type: "text", htmlId: "exp", htmlName: "skt", label: "Son Kullanma Tarihi", placeholder: "AA/YY", dataAttributes: {}, blockPath: [1] },
    { fieldId: 4, formId: 1, type: "tel", htmlName: "guvenlikKodu", label: "Güvenlik Kodu", maxLength: 3, dataAttributes: {}, blockPath: [1] },
    { fieldId: 5, formId: 1, type: "select", htmlName: "taksit", label: "Taksit Seçeneği", dataAttributes: {}, blockPath: [1] },
  ]);
  const cardGot = Object.fromEntries(planFill(trCard, { kind: "form", keys: CARD }).ops.map((o) => [o.fieldId, o.source]));
  assert.deepEqual(cardGot, { 1: "cc-name", 2: "cc-number", 3: "cc-exp", 4: "cc-csc" });
  assert.equal(analyzePage(trCard).fields[3]?.menu, "card");

  const trLoginCaptcha = page([
    { fieldId: 1, formId: 1, type: "text", htmlName: "tckn", label: "T.C. Kimlik No", dataAttributes: {}, blockPath: [1] },
    { fieldId: 2, formId: 1, type: "password", htmlName: "sifre", label: "Şifre", dataAttributes: {}, blockPath: [1] },
    { fieldId: 3, formId: 1, type: "text", htmlName: "guvenlikKodu", label: "Güvenlik Kodu", dataAttributes: {}, blockPath: [1] },
  ]);
  assert.equal(analyzePage(trLoginCaptcha).fields[2]?.avoid, true);
  assert.equal(analyzePage(trLoginCaptcha).fields[2]?.menu, undefined);

  const telNational = page([
    { fieldId: 1, formId: 1, type: "tel", htmlName: "p", autocompleteType: "tel-national", dataAttributes: {}, blockPath: [1] },
  ]);
  assert.deepEqual(planFill(telNational, { kind: "form", keys: ["tel", "tel-national"] }).ops, [{ fieldId: 1, source: "tel-national" }]);

  const trPhoneLogin = page([
    { fieldId: 1, formId: 1, type: "tel", htmlName: "cepTel", label: "Cep Telefonu", dataAttributes: {}, blockPath: [1] },
    { fieldId: 2, formId: 1, type: "password", htmlName: "sifre", label: "Şifreniz", dataAttributes: {}, blockPath: [1] },
  ]);
  assert.equal(analyzePage(trPhoneLogin).fields[0]?.menu, "login");
  assert.deepEqual(planFill(trPhoneLogin, { kind: "login" }).ops.map((o) => [o.fieldId, o.source]), [[1, "username"], [2, "password"]]);

  const trOtp = page([
    { fieldId: 1, formId: 1, type: "text", htmlName: "onayKodu", label: "SMS Onay Kodu", inputMode: "numeric", maxLength: 6, isActive: true, dataAttributes: {}, blockPath: [1] },
  ]);
  assert.equal(analyzePage(trOtp).fields[0]?.designation.autofillType, "OneTimeCode");
  assert.deepEqual(planFill(trOtp, { kind: "login", hasTotp: true }).ops, [{ fieldId: 1, source: "totp" }]);
});

test("TR and global multi-type labeled corpus maintains 100% precision and recall", () => {
  const f = (fieldId: number, type: string, htmlName: string, extra: Partial<FieldDetails> = {}): FieldDetails => ({
    fieldId, formId: 1, type, htmlName, dataAttributes: {}, blockPath: [1], ...extra,
  });
  const cases: { name: string; fields: FieldDetails[]; keys?: string[]; truth: Record<number, string | null> }[] = [
    {
      name: "e-Devlet",
      fields: [f(1, "number", "tridField", { label: "T.C. Kimlik No" }), f(2, "password", "egpField", { label: "e-Devlet Şifresi" }), f(3, "text", "guvenlikKodu", { label: "Güvenlik Kodu" })],
      truth: { 1: "username", 2: "password", 3: null },
    },
    {
      name: "TR Banka (Müşteri No + Parola)",
      fields: [f(1, "tel", "custNo", { label: "Müşteri / T.C. Kimlik Numarası" }), f(2, "password", "parola", { label: "Parola" })],
      truth: { 1: "username", 2: "password" },
    },
    {
      name: "Hepsiburada Adres (Vergi No skip)",
      keys: [...IDENTITY, "street-address"],
      fields: [
        f(1, "text", "firstName", { label: "Ad" }), f(2, "text", "lastName", { label: "Soyad" }),
        f(3, "tel", "phone", { label: "Telefon" }), f(4, "text", "il", { label: "İl" }),
        f(5, "text", "ilce", { label: "İlçe" }), f(6, "textarea", "adres", { label: "Açık Adres" }),
        f(7, "text", "postaKodu", { label: "Posta Kodu" }), f(8, "text", "vergiNo", { label: "Vergi Numarası" }),
      ],
      truth: { 1: "given-name", 2: "family-name", 3: "tel", 4: "address-level1", 5: "address-level2", 6: "street-address", 7: "postal-code", 8: null },
    },
    {
      name: "iyzico/PayTR Ödeme (Taksit skip)",
      keys: CARD,
      fields: [
        f(1, "text", "cardHolder", { label: "Kart Üzerindeki İsim" }), f(2, "tel", "cardNumber", { label: "Kart Numarası" }),
        f(3, "text", "expireDate", { label: "Son Kullanma Tarihi", placeholder: "AA/YY" }), f(4, "tel", "cvc", { label: "Güvenlik Kodu" }),
        f(5, "select", "installment", { label: "Taksit" }),
      ],
      truth: { 1: "cc-name", 2: "cc-number", 3: "cc-exp", 4: "cc-csc", 5: null },
    },
    {
      name: "THY Pasaport",
      keys: ["given-name", "family-name", "doc-national-id", "doc-passport-number", "doc-expiry", "doc-nationality", "doc-dob"],
      fields: [
        f(1, "text", "name", { label: "Adınız" }), f(2, "text", "surname", { label: "Soyadınız" }),
        f(3, "text", "tckn", { label: "T.C. Kimlik Numarası" }), f(4, "text", "passportNo", { label: "Pasaport Numarası" }),
        f(5, "text", "passportExpiry", { label: "Geçerlilik Tarihi" }), f(6, "text", "nationality", { label: "Uyruk" }),
        f(7, "text", "dob", { label: "Doğum Tarihi" }),
      ],
      truth: { 1: "given-name", 2: "family-name", 3: "doc-national-id", 4: "doc-passport-number", 5: "doc-expiry", 6: "doc-nationality", 7: "doc-dob" },
    },
    {
      name: "Stripe/Shopify Checkout (discount skip)",
      keys: [...IDENTITY, ...CARD],
      fields: [
        f(1, "email", "em", { autocompleteType: "email" }), f(2, "text", "fn", { autocompleteType: "given-name" }),
        f(3, "text", "ln", { autocompleteType: "family-name" }), f(4, "text", "a1", { autocompleteType: "address-line1" }),
        f(5, "text", "cn", { autocompleteType: "cc-number" }), f(6, "text", "ce", { autocompleteType: "cc-exp" }),
        f(7, "text", "cc", { autocompleteType: "cc-csc" }), f(8, "text", "discount_code", { placeholder: "Discount code" }),
      ],
      truth: { 1: "email", 2: "given-name", 3: "family-name", 4: "address-line1", 5: "cc-number", 6: "cc-exp", 7: "cc-csc", 8: null },
    },
  ];
  let [tp, fp, fn] = [0, 0, 0];
  for (const c of cases) {
    const ops = planFill(page(c.fields), c.keys ? { kind: "form", keys: c.keys } : { kind: "login" }).ops;
    const pred = Object.fromEntries(ops.map((o) => [o.fieldId, o.source]));
    for (const [id, want] of Object.entries(c.truth)) {
      const got = pred[Number(id)] ?? null;
      if (want !== null && got === want) tp++;
      else if (want !== null && got === null) fn++;
      else if (want === null && got !== null) fp++;
      else if (want !== null && got !== want) { fp++; fn++; }
    }
  }
  assert.deepEqual({ fp, fn }, { fp: 0, fn: 0 }, `corpus TP=${tp} FP=${fp} FN=${fn}`);
});

test("Adres Başlığı, gift card numbers, and birthday month/year selects are never misfilled", () => {
  const f = (fieldId: number, type: string, htmlName: string, extra: Partial<FieldDetails> = {}): FieldDetails => ({
    fieldId, formId: 1, type, htmlName, dataAttributes: {}, blockPath: [1], ...extra,
  });
  const p = page([
    f(1, "text", "al", { label: "Adres Başlığı:" }),
    f(2, "text", "a1", { label: "Adres:" }),
    f(3, "text", "giftCardNumber", { label: "Enter gift card number" }),
    f(4, "text", "hediyeKart", { label: "Hediye Kartı Numarası" }),
    f(5, "select", "day", { label: "DOB:" }),
    f(6, "select", "month", { placeholder: "MM" }),
    f(7, "select", "year", { placeholder: "YY" }),
    f(8, "select", "month_select", { label: "Fecha de Nacimiento *" }),
    f(9, "text", "cc", { label: "Credit card number:" }),
    f(10, "select", "expiration_month", { label: "Credit card expiration:" }),
    f(11, "select", "expiration_year"),
  ]);
  const got = Object.fromEntries(planFill(p, { kind: "form", keys: [...IDENTITY, "street-address", ...CARD] }).ops.map((o) => [o.fieldId, o.source]));
  assert.deepEqual(got, { 2: "street-address", 9: "cc-number", 10: "cc-exp-month", 11: "cc-exp-year" });

  // Gift card boxes never open the card inline menu or designate a form as Payment.
  const giftOnly = page([f(1, "text", "giftCardNumber", { label: "Enter gift card number" })]);
  assert.equal(analyzePage(giftOnly).fields[0]?.menu, undefined);
  assert.equal(analyzePage(giftOnly).forms[0]?.designation, "None");

  // US Month/Day/Year birthday selects are skipped, and two MM/YY expiry boxes stay cc-exp.
  const usDobAndDualExp = page([
    f(1, "select", "month", { placeholder: "MM" }),
    f(2, "select", "day", { placeholder: "DD" }),
    f(3, "select", "year", { placeholder: "YYYY" }),
    f(4, "text", "exp1", { placeholder: "MM/YY" }),
    f(5, "text", "exp2", { placeholder: "AA/YY" }),
  ]);
  const dualGot = Object.fromEntries(planFill(usDobAndDualExp, { kind: "form", keys: CARD }).ops.map((o) => [o.fieldId, o.source]));
  assert.deepEqual(dualGot, { 4: "cc-exp", 5: "cc-exp" });
});

test("adjacent split expiry boxes, Company Name / Firmenname, First and Last Name, and i18n card labels", () => {
  const f = (fieldId: number, type: string, htmlName: string, extra: Partial<FieldDetails> = {}): FieldDetails => ({
    fieldId, formId: 1, type, htmlName, dataAttributes: {}, blockPath: [1], ...extra,
  });
  const p = page([
    f(1, "text", "cm1", { label: "Company Name:" }),
    f(2, "text", "cm2", { label: "Firmenname:" }),
    f(3, "text", "cm3", { label: "Ragione Sociale:" }),
    f(4, "text", "fn", { label: "First and Last Name:" }),
    f(5, "text", "c1", { label: "Nombre de Tarjeta:" }),
    f(6, "text", "c2", { label: "Номер кредитной карты:" }),
    f(7, "text", "c3", { label: "Date d'expiration:" }),
    f(8, "text", "c4", { label: "Date d'expiration:" }),
  ]);
  const got = Object.fromEntries(planFill(p, { kind: "form", keys: [...IDENTITY, ...CARD] }).ops.map((o) => [o.fieldId, o.source]));
  assert.deepEqual(got, {
    1: "organization", 2: "organization", 3: "organization", 4: "name",
    5: "cc-name", 6: "cc-number", 7: "cc-exp-month", 8: "cc-exp-year",
  });

  // Structured prefixes containing "address"/"adres" still map city, state, zip, and country to their own parts.
  const structured = page([
    f(1, "text", "shipmentAddress.city", { label: "City:" }),
    f(2, "select", "shipmentAddress.state", { label: "State:" }),
    f(3, "text", "teslimatAdresi.postaKodu", { label: "Posta Kodu:" }),
    f(4, "select", "countryId", { label: "Country or region" }),
    f(5, "text", "cc", { label: "Land-mark:" }),
  ]);
  const sGot = Object.fromEntries(planFill(structured, { kind: "form", keys: [...IDENTITY, "street-address"] }).ops.map((o) => [o.fieldId, o.source]));
  assert.deepEqual(sGot, { 1: "address-level2", 2: "address-level1", 3: "postal-code", 4: "country" });
});

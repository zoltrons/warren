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

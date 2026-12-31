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

test("Turkish words containing ay/yıl/isim as substrings do not false-match card or name rules", () => {
  const p = page(labelled(["Çay", "Ayında", "Yılında", "İsimler"]));
  const ops = planFill(p, { kind: "form", keys: [...IDENTITY, ...CARD] }).ops;
  assert.deepEqual(ops, []);
});

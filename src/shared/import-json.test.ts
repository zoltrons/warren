import assert from "node:assert/strict";
import { test } from "node:test";
import { foreignJsonToExport } from "./import-json.ts";

test("Proton Pass JSON converts logins, cards, notes, SSH keys and multi-vault folders, skipping trash", () => {
  const raw = JSON.stringify({
    vaults: {
      v1: {
        name: "Personal",
        items: [
          { state: 1, pinned: true, data: { type: "login", metadata: { name: "GitHub", note: "dev" }, content: { itemEmail: "ada@example.com", password: "pw", urls: ["https://github.com"], totpUri: "otpauth://totp/GH?secret=JBSWY3DPEHPK3PXP" } } },
          { state: 2, data: { type: "login", metadata: { name: "Trashed" }, content: { itemEmail: "x", password: "y", urls: [] } } },
        ],
      },
      v2: {
        name: "Work",
        items: [
          { state: 1, data: { type: "creditCard", metadata: { name: "Corp Visa" }, content: { cardholderName: "Ada", number: "4111111111111111", expirationDate: "2030-05", verificationNumber: "123" } } },
          { state: 1, data: { type: "sshKey", metadata: { name: "Prod Key" }, content: { privateKey: "PRIV", publicKey: "PUB" } } },
          { state: 1, data: { type: "identity", metadata: { name: "Home" }, extraFields: [{ fieldName: "PIN", type: "hidden", data: { content: "4321" } }], content: { fullName: "Ada Lovelace", streetAddress: "1 Main St", zipOrPostalCode: "10001" } } },
        ],
      },
    },
  });
  const out = foreignJsonToExport(raw);
  assert.ok(out);
  assert.equal(out.folders.length, 2);
  assert.equal(out.items.length, 4);
  assert.equal(out.items[0]?.type, 1);
  assert.equal(out.items[0]?.favorite, true);
  assert.equal(out.items[1]?.type, 3);
  assert.equal(out.items[2]?.type, 5);
  // Identities and extra fields are not dropped on the way in.
  assert.deepEqual(out.items[3]?.identity, {
    firstName: "Ada Lovelace", middleName: null, lastName: null, email: null, phone: null, company: null, address1: "1 Main St",
    city: null, state: null, postalCode: "10001", country: null, ssn: null, passportNumber: null, licenseNumber: null,
  });
  assert.deepEqual(out.items[3]?.fields, [{ name: "PIN", value: "4321", type: 1 }]);
});

test("Dashlane JSON converts logins, cards (numeric or bad expiry), app URIs, and notes; Bitwarden JSON is left untouched", () => {
  const dashlane = JSON.stringify({
    AUTHENTIFIANT: [
      { title: "Bank", domain: "bank.example", login: "ada", password: "pw", otpSecret: "JBSWY3DPEHPK3PXP" },
      { title: "App", domain: "androidapp://com.example.app", login: "ada", password: "pw" },
    ],
    PAYMENTMEAN: [
      { bank: "Visa", owner: "Ada", accountNumber: "4111111111111111", expireMonth: 4, expireYear: 2029, ccv: "321" },
      { bank: "BadExp", owner: "Ada", accountNumber: "4111111111111111", expireMonth: "xx", expireYear: "nope" },
    ],
    SECURENOTE: [{ title: "Wi-Fi", content: "pass123" }],
  });
  const out = foreignJsonToExport(dashlane);
  assert.ok(out);
  assert.equal(out.items.length, 5);
  assert.equal((out.items[1]?.login as { uris: { uri: string }[] }).uris[0]?.uri, "androidapp://com.example.app");
  assert.equal((out.items[2]?.card as { expMonth: string | null }).expMonth, "4");
  assert.equal((out.items[2]?.card as { expYear: string | null }).expYear, "2029");
  assert.equal((out.items[3]?.card as { expMonth: string | null }).expMonth, null);
  assert.equal((out.items[3]?.card as { expYear: string | null }).expYear, null);
  assert.equal(foreignJsonToExport(JSON.stringify({ encrypted: false, items: [] })), undefined);
});

test("Proton Pass: nothing a user stored is dropped (PIN, second identifier, TOTP extra fields, unknown types, identity extras)", () => {
  const item = (type: string, content: Record<string, unknown>, extraFields: unknown[] = []) => ({ state: 1, data: { type, metadata: { name: type }, content, extraFields } });
  const out = foreignJsonToExport(JSON.stringify({ vaults: { v: { name: "V", items: [
    item("creditCard", { number: "4111111111111111", verificationNumber: "123", pin: "9999" }),
    item("login", { itemEmail: "ada@example.com", itemUsername: "ada", password: "pw", urls: [] }, [{ fieldName: "2FA", type: "totp", data: { totpUri: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP" } }]),
    item("wifi", { ssid: "Home", password: "hunter2" }),
    item("identity", { fullName: "Ada", birthdate: "1815-12-10", extraSections: [{ sectionName: "Bank", sectionFields: [{ fieldName: "IBAN", type: "hidden", data: { content: "GB00" } }] }] }),
  ] } } }));
  assert.ok(out);
  assert.deepEqual(out.items.map((i) => i.fields), [
    [{ name: "PIN", value: "9999", type: 1 }],
    [{ name: "Username", value: "ada", type: 0 }, { name: "2FA", value: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP", type: 1 }],
    [{ name: "ssid", value: "Home", type: 0 }, { name: "password", value: "hunter2", type: 1 }],
    [{ name: "birthdate", value: "1815-12-10", type: 0 }, { name: "IBAN", value: "GB00", type: 1 }],
  ]);
  assert.equal(out.items[2]?.type, 2);
});

test("Dashlane: a card-only export with PAYMENTMEANS_CREDITCARD is detected and its cards kept; extra logins stay as fields", () => {
  const out = foreignJsonToExport(JSON.stringify({ PAYMENTMEANS_CREDITCARD: [{ name: "Visa", cardNumber: "4111111111111111" }] }));
  assert.equal((out?.items[0]?.card as { number: string }).number, "4111111111111111");
  const login = foreignJsonToExport(JSON.stringify({ AUTHENTIFIANT: [{ login: "ada", email: "ada@example.com", password: "pw" }] }));
  assert.deepEqual(login?.items[0]?.fields, [{ name: "E-mail", value: "ada@example.com", type: 0 }]);
});

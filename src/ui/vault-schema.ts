// Cipher type metadata, field schemas, labels and password strength helpers.
import { passwordLevel } from "../shared/strength.ts";
import { t } from "./dom.ts";
import type { IconName } from "./icons.ts";

export const TYPE_LABEL: Record<number, string> = {
  1: "typeLogin",
  2: "typeNote",
  3: "typeCard",
  4: "typeIdentity",
  5: "typeSshKey",
  6: "typeBankAccount",
  7: "typeDriversLicense",
  8: "typePassport",
};

export const TYPE_ENGLISH: Record<number, string> = { 1: "login", 2: "note", 3: "card", 4: "identity", 5: "ssh" };

export interface Spec {
  key: string;
  icon: IconName;
  secret?: boolean;
  mono?: boolean;
  options?: string[];
  area?: boolean;
}

export const BRANDS = ["Visa", "Mastercard", "Amex", "Discover", "Diners Club", "JCB", "Maestro", "UnionPay", "RuPay", "Other"];

/** Type-specific fields per cipher type, in display order (labels: `field_<key>` in messages.json). */
export const SCHEMA: Record<number, { obj: string; fields: Spec[] }> = {
  1: {
    obj: "login",
    fields: [
      { key: "username", icon: "user" },
      { key: "password", icon: "key", secret: true, mono: true },
      { key: "totp", icon: "timer", secret: true, mono: true },
    ],
  },
  3: {
    obj: "card",
    fields: [
      { key: "cardholderName", icon: "user" },
      { key: "brand", icon: "card", options: BRANDS },
      { key: "number", icon: "card", secret: true, mono: true },
      { key: "expMonth", icon: "calendar", options: Array.from({ length: 12 }, (_, i) => String(i + 1)) },
      { key: "expYear", icon: "calendar" },
      { key: "code", icon: "key", secret: true, mono: true },
    ],
  },
  4: {
    obj: "identity",
    fields: [
      { key: "title", icon: "user", options: ["Mr", "Mrs", "Ms", "Mx", "Dr"] },
      { key: "firstName", icon: "user" },
      { key: "middleName", icon: "user" },
      { key: "lastName", icon: "user" },
      { key: "username", icon: "user" },
      { key: "company", icon: "home" },
      { key: "email", icon: "mail" },
      { key: "phone", icon: "phone" },
      { key: "ssn", icon: "key", secret: true },
      { key: "passportNumber", icon: "key", secret: true },
      { key: "licenseNumber", icon: "key", secret: true },
      { key: "address1", icon: "home" },
      { key: "address2", icon: "home" },
      { key: "address3", icon: "home" },
      { key: "city", icon: "home" },
      { key: "state", icon: "home" },
      { key: "postalCode", icon: "home" },
      { key: "country", icon: "globe" },
    ],
  },
  6: {
    obj: "bankAccount",
    fields: [
      { key: "bankName", icon: "landmark" },
      { key: "nameOnAccount", icon: "user" },
      { key: "accountType", icon: "landmark" },
      { key: "accountNumber", icon: "key", secret: true, mono: true },
      { key: "routingNumber", icon: "key", mono: true },
      { key: "branchNumber", icon: "key", mono: true },
      { key: "pin", icon: "key", secret: true, mono: true },
      { key: "swiftCode", icon: "key", mono: true },
      { key: "iban", icon: "key", secret: true, mono: true },
      { key: "bankContactPhone", icon: "phone" },
    ],
  },
  7: {
    obj: "driversLicense",
    fields: [
      { key: "firstName", icon: "user" },
      { key: "middleName", icon: "user" },
      { key: "lastName", icon: "user" },
      { key: "dateOfBirth", icon: "calendar" },
      { key: "licenseNumber", icon: "key", secret: true, mono: true },
      { key: "issuingCountry", icon: "globe" },
      { key: "issuingState", icon: "globe" },
      { key: "issueDate", icon: "calendar" },
      { key: "expirationDate", icon: "calendar" },
      { key: "issuingAuthority", icon: "home" },
      { key: "licenseClass", icon: "card" },
    ],
  },
  8: {
    obj: "passport",
    fields: [
      { key: "givenName", icon: "user" },
      { key: "surname", icon: "user" },
      { key: "dateOfBirth", icon: "calendar" },
      { key: "sex", icon: "user" },
      { key: "birthPlace", icon: "globe" },
      { key: "nationality", icon: "globe" },
      { key: "passportNumber", icon: "key", secret: true, mono: true },
      { key: "passportType", icon: "card" },
      { key: "nationalIdentificationNumber", icon: "key", secret: true, mono: true },
      { key: "issuingCountry", icon: "globe" },
      { key: "issuingAuthority", icon: "home" },
      { key: "issueDate", icon: "calendar" },
      { key: "expirationDate", icon: "calendar" },
    ],
  },
  5: {
    obj: "sshKey",
    fields: [
      { key: "privateKey", icon: "key", secret: true, mono: true, area: true },
      { key: "publicKey", icon: "key", mono: true },
      { key: "keyFingerprint", icon: "key", mono: true },
    ],
  },
};

export const label = (key: string) => t(`field_${key}`);

const STRENGTH_KEYS = ["strengthWeak", "strengthFair", "strengthStrong", "strengthVeryStrong"] as const;

/** `inputs`: the item's own name and username, which make a password built on them guessable. */
export function strength(pw: string, inputs: readonly string[] = []): { label: string; level: number } {
  return strengthOfLevel(passwordLevel(pw, inputs));
}

export const strengthOfLevel = (level: 0 | 1 | 2 | 3): { label: string; level: number } => ({ level, label: t(STRENGTH_KEYS[level]) });

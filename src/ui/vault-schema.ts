// Cipher type metadata, field schemas, labels and password strength helpers.
import { guessReport, levelForBits } from "../shared/strength.ts";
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

/** One glyph per type, wherever a type shows: tiles, the filter, the editor. */
const TYPE_ICON: Record<number, IconName> = { 1: "key", 2: "note", 3: "card", 4: "user", 5: "terminal", 6: "landmark", 7: "idCard", 8: "passport" };
export const typeIcon = (type: number): IconName => TYPE_ICON[type] ?? "key";

/** The order types are offered in: the everyday ones first. */
export const TYPE_ORDER = [1, 3, 4, 2, 5, 6, 7, 8] as const;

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
      { key: "company", icon: "building" },
      { key: "email", icon: "mail" },
      { key: "phone", icon: "phone" },
      { key: "ssn", icon: "idCard", secret: true },
      { key: "passportNumber", icon: "idCard", secret: true },
      { key: "licenseNumber", icon: "idCard", secret: true },
      { key: "address1", icon: "mapPin" },
      { key: "address2", icon: "mapPin" },
      { key: "address3", icon: "mapPin" },
      { key: "city", icon: "mapPin" },
      { key: "state", icon: "mapPin" },
      { key: "postalCode", icon: "mapPin" },
      { key: "country", icon: "globe" },
    ],
  },
  6: {
    obj: "bankAccount",
    fields: [
      { key: "bankName", icon: "landmark" },
      { key: "nameOnAccount", icon: "user" },
      { key: "accountType", icon: "landmark" },
      { key: "accountNumber", icon: "hash", secret: true, mono: true },
      { key: "routingNumber", icon: "hash", mono: true },
      { key: "branchNumber", icon: "hash", mono: true },
      { key: "pin", icon: "key", secret: true, mono: true },
      { key: "swiftCode", icon: "hash", mono: true },
      { key: "iban", icon: "hash", secret: true, mono: true },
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
      { key: "licenseNumber", icon: "idCard", secret: true, mono: true },
      { key: "issuingCountry", icon: "globe" },
      { key: "issuingState", icon: "globe" },
      { key: "issueDate", icon: "calendar" },
      { key: "expirationDate", icon: "calendar" },
      { key: "issuingAuthority", icon: "building" },
      { key: "licenseClass", icon: "idCard" },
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
      { key: "passportNumber", icon: "idCard", secret: true, mono: true },
      { key: "passportType", icon: "idCard" },
      { key: "nationalIdentificationNumber", icon: "idCard", secret: true, mono: true },
      { key: "issuingCountry", icon: "globe" },
      { key: "issuingAuthority", icon: "building" },
      { key: "issueDate", icon: "calendar" },
      { key: "expirationDate", icon: "calendar" },
    ],
  },
  5: {
    obj: "sshKey",
    fields: [
      { key: "privateKey", icon: "key", secret: true, mono: true, area: true },
      { key: "publicKey", icon: "key", mono: true },
      { key: "keyFingerprint", icon: "hash", mono: true },
    ],
  },
};

export const label = (key: string) => t(`field_${key}`);

const STRENGTH_KEYS = ["strengthWeak", "strengthFair", "strengthStrong", "strengthVeryStrong"] as const;

/**
 * `inputs`: the item's own name and username, which make a password built on them guessable. A weak or fair password
 * also says why (`why`): the first two patterns an attacker would try, or "too short" when it is random but brief.
 */
export function strength(pw: string, inputs: readonly string[] = []): { label: string; level: number; why: string } {
  const { bits, patterns } = guessReport(pw, inputs);
  const level = levelForBits(bits);
  const kinds = patterns.length ? [...new Set(patterns)].slice(0, 2) : ["short"];
  return { ...strengthOfLevel(level), why: level < 2 && pw ? kinds.map((k) => t(`strengthWhy_${k}`)).join(", ") : "" };
}

/** The label with its reason, for one line of text: "Weak · a common word, a date or year". */
export const strengthText = (s: { label: string; why: string }): string => (s.why ? `${s.label} · ${s.why}` : s.label);

export const strengthOfLevel = (level: 0 | 1 | 2 | 3): { label: string; level: number } => ({ level, label: t(STRENGTH_KEYS[level]) });

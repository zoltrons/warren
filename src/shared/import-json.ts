// Foreign JSON importers for Proton Pass JSON and Dashlane JSON exports, converting into Bitwarden unencrypted JSON.
import type { Imported } from "./import-csv.ts";
import { asObject, asString, ci } from "./validate.ts";

type Json = Record<string, unknown>;

const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.flatMap((x) => { const o = asObject(x); return o ? [o] : []; }) : []);

const strOrNum = (v: unknown): string => (typeof v === "number" && Number.isFinite(v) ? String(v) : asString(v)).trim();

function parseMonth(v: unknown): string | null {
  const n = Number(strOrNum(v));
  return Number.isInteger(n) && n >= 1 && n <= 12 ? String(n) : null;
}

function parseYear(v: unknown): string | null {
  const s = strOrNum(v);
  if (/^\d{4}$/.test(s)) return s;
  return /^\d{2}$/.test(s) ? `20${s}` : null;
}

/** A custom field, or none when it has no value. `hidden` for secrets (Bitwarden field type 1). */
const field = (name: string, value: string, hidden = false): Json[] => (value ? [{ name, value, type: hidden ? 1 : 0 }] : []);

const EXTRA_VALUE_KEY: Record<string, string> = { totp: "totpUri", timestamp: "timestamp" };

/** Proton's extra fields: the value sits under a key that depends on the type (content, totpUri, timestamp). */
const protonFields = (list: unknown): Json[] =>
  arr(list).flatMap((f) => {
    const d = asObject(f.data);
    const type = asString(f.type);
    const value = strOrNum(d?.[EXTRA_VALUE_KEY[type] ?? "content"]);
    return field(asString(f.fieldName) || type, value, type !== "text");
  });

function protonCard(meta: Json, c: Json): Json {
  const exp = asString(c.expirationDate);
  const [y = "", m = ""] = exp.includes("-") ? exp.split("-") : [];
  return {
    type: 3, name: asString(meta.name) || "Card", notes: asString(meta.note) || null,
    card: {
      cardholderName: asString(c.cardholderName) || null,
      number: asString(c.number) || null,
      expMonth: parseMonth(m),
      expYear: parseYear(y),
      code: asString(c.verificationNumber) || null,
    },
    fields: field("PIN", asString(c.pin), true),
  };
}

function protonLogin(meta: Json, c: Json): Json {
  const urls = Array.isArray(c.urls) ? c.urls.filter((u): u is string => typeof u === "string" && Boolean(u)) : [];
  const [email, user] = [asString(c.itemEmail), asString(c.itemUsername)];
  return {
    type: 1, name: asString(meta.name) || urls[0] || "Login", notes: asString(meta.note) || null,
    login: {
      username: email || user || null,
      password: asString(c.password) || null,
      totp: asString(c.totpUri) || null,
      uris: urls.map((uri) => ({ uri, match: null })),
    },
    // Both set: the e-mail is the username, the other name is kept beside it.
    fields: email && user && email !== user ? field("Username", user) : [],
  };
}

const protonSsh = (meta: Json, c: Json): Json => ({
  type: 5, name: asString(meta.name) || "SSH key", notes: asString(meta.note) || null,
  sshKey: { privateKey: asString(c.privateKey) || null, publicKey: asString(c.publicKey) || null, keyFingerprint: null },
});

const PROTON_IDENTITY: [string, ...string[]][] = [
  ["firstName", "firstName", "fullName"], ["middleName", "middleName"], ["lastName", "lastName"], ["email", "email"],
  ["phone", "phoneNumber"], ["company", "company", "organization"], ["address1", "streetAddress"], ["city", "city"],
  ["state", "stateOrProvince"], ["postalCode", "zipOrPostalCode"], ["country", "countryOrRegion"],
  ["ssn", "socialSecurityNumber"], ["passportNumber", "passportNumber"], ["licenseNumber", "licenseNumber"],
];
const PROTON_IDENTITY_USED = new Set(PROTON_IDENTITY.flatMap(([, ...from]) => from));
const SECRET_KEY_RE = /pass|secret|key|pin|code|number|ssn/i;

/** What a fixed mapping leaves: other non-empty scalars, and the nested extra fields and sections. */
function leftoverFields(c: Json, used: ReadonlySet<string>): Json[] {
  const out: Json[] = [];
  for (const [k, v] of Object.entries(c)) {
    if (used.has(k)) continue;
    if (Array.isArray(v) && k.startsWith("extra")) out.push(...(k === "extraSections" ? arr(v).flatMap((sec) => protonFields(sec.sectionFields)) : protonFields(v)));
    else if (typeof v === "string" || typeof v === "number") out.push(...field(k, strOrNum(v), SECRET_KEY_RE.test(k)));
  }
  return out;
}

const protonIdentity = (meta: Json, c: Json): Json => ({
  type: 4, name: asString(meta.name) || "Identity", notes: asString(meta.note) || null,
  identity: Object.fromEntries(PROTON_IDENTITY.map(([to, ...from]) => [to, from.map((k) => asString(c[k])).find(Boolean) ?? null])),
  fields: leftoverFields(c, PROTON_IDENTITY_USED),
});

/** A note, or any type this importer does not know (Wi-Fi, custom, alias): its values become fields, never dropped. */
const protonNote = (meta: Json, c: Json): Json => ({
  type: 2, name: asString(meta.name) || "Note", notes: asString(meta.note) || null, secureNote: { type: 0 },
  fields: leftoverFields(c, new Set()),
});

const PROTON_CONVERTERS: Record<string, (meta: Json, c: Json) => Json> = {
  login: protonLogin,
  creditCard: protonCard,
  identity: protonIdentity,
  sshKey: protonSsh,
};

function protonItem(raw: Json, folderId: string | undefined): Json | undefined {
  if (Number(raw.state) === 2) return undefined;
  const data = asObject(raw.data);
  const meta = asObject(data?.metadata);
  if (!data || !meta) return undefined;
  const item = (PROTON_CONVERTERS[asString(data.type)] ?? protonNote)(meta, asObject(data.content) ?? {});
  const fields = [...arr(item.fields), ...protonFields(data.extraFields)];
  return { ...(folderId ? { folderId } : {}), favorite: raw.pinned === true, ...item, fields };
}

/** Converts a Proton Pass unencrypted JSON export into Bitwarden import format. */
function protonPassJsonToExport(parsed: Json): Imported {
  const vaults = asObject(parsed.vaults);
  if (!vaults) throw new Error("Not a Proton Pass export");
  const entries = Object.entries(vaults);
  const folders: { id: string; name: string }[] = [];
  const items: Json[] = [];
  for (const [vid, rawVault] of entries) {
    const v = asObject(rawVault);
    if (!v) continue;
    const folderId = entries.length > 1 ? vid : undefined;
    if (folderId) folders.push({ id: folderId, name: asString(v.name) || "Vault" });
    for (const rawItem of arr(v.items)) {
      const converted = protonItem(rawItem, folderId);
      if (converted) items.push(converted);
    }
  }
  return { folders, items };
}

const dashlaneUri = (domain: string): string => {
  if (!domain) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(domain) ? domain : `https://${domain}`;
};

const DASHLANE_IDS: [name: string, key: string][] = [["Login", "login"], ["E-mail", "email"], ["Secondary login", "secondaryLogin"]];

function dashlaneLogin(x: Json): Json {
  const seen = new Set<string>();
  const ids = DASHLANE_IDS.flatMap(([name, key]) => {
    const v = asString(x[key]);
    return v && !seen.has(v) ? (seen.add(v), [{ name, v }]) : [];
  });
  const domain = asString(x.domain);
  const uri = dashlaneUri(domain);
  return {
    type: 1,
    name: asString(x.title) || domain || "Login",
    notes: asString(x.note) || null,
    login: {
      username: ids[0]?.v ?? null,
      password: asString(x.password) || null,
      totp: asString(x.otpSecret) || null,
      uris: uri ? [{ uri, match: null }] : [],
    },
    // The other identifiers stay beside the username instead of being dropped.
    fields: ids.slice(1).flatMap(({ name, v }) => field(name, v)),
  };
}

function dashlaneCard(x: Json): Json {
  return {
    type: 3,
    name: asString(x.bank) || asString(x.name) || "Card",
    notes: asString(x.note) || null,
    card: {
      cardholderName: asString(x.owner) || null,
      number: asString(x.cardNumber) || asString(x.accountNumber) || asString(x.number) || null,
      expMonth: parseMonth(x.expireMonth),
      expYear: parseYear(x.expireYear),
      code: asString(x.ccv) || asString(x.code) || null,
    },
  };
}

/** Converts a Dashlane JSON export into Bitwarden import format. */
function dashlaneJsonToExport(parsed: Json): Imported {
  const items: Json[] = [
    ...arr(ci(parsed, "AUTHENTIFIANT")).map(dashlaneLogin),
    // Older exports name cards PAYMENTMEAN (accountNumber), newer ones PAYMENTMEANS_CREDITCARD (cardNumber).
    ...[...arr(ci(parsed, "PAYMENTMEAN")), ...arr(ci(parsed, "PAYMENTMEANS_CREDITCARD"))].map(dashlaneCard),
    ...arr(ci(parsed, "SECURENOTE")).map((n) => ({
      type: 2, name: asString(n.title) || "Note", notes: asString(n.content) || asString(n.note) || null, secureNote: { type: 0 },
    })),
  ];
  return { folders: [], items };
}

/** Detects Proton Pass or Dashlane JSON exports and converts them, returning undefined for standard Bitwarden JSON. */
export function foreignJsonToExport(text: string): Imported | undefined {
  if (!text.trimStart().startsWith("{")) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  const obj = asObject(parsed);
  if (!obj) return undefined;
  if (asObject(obj.vaults) && !Array.isArray(obj.items)) return protonPassJsonToExport(obj);
  if (["AUTHENTIFIANT", "PAYMENTMEAN", "PAYMENTMEANS_CREDITCARD", "SECURENOTE"].some((k) => Array.isArray(ci(obj, k)))) {
    return dashlaneJsonToExport(obj);
  }
  return undefined;
}

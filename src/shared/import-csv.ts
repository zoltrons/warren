// CSV exports of other password managers, read by their column names. The layouts are the managers' public export
// formats (a header row); nothing here is copied code. A file qualifies when it has a password column and something that
// names the site or the item. Everything becomes a login (or a secure note), like the Bitwarden CSV importer; columns
// without a place of their own become custom fields.
import { parseCsv } from "./csv.ts";

type Json = Record<string, unknown>;
export interface Imported {
  folders: { id: string; name: string }[];
  items: Json[];
  /** Names of the items whose attached files the import cannot carry (KeePass and 1Password files). */
  attachmentsLeft?: string[];
}

/** Header names (lower case) each field may appear under. */
const COLUMN_DEFS = [
  ["name", ["name", "title", "item name"]],
  ["url", ["url", "website", "website address", "web site", "login url", "login_uri", "site"]],
  ["username", ["username", "login", "login name", "user name", "user", "login_username"]],
  ["email", ["email", "e-mail"]],
  ["password", ["password", "pwd", "pass", "login_password"]],
  ["notes", ["notes", "note", "extra", "comments", "memo"]],
  ["totp", ["totp", "otpauth", "otp", "one-time password", "totp secret", "login_totp", "otpsecret"]],
  ["folder", ["folder", "group", "grouping", "vault", "category"]],
  ["favorite", ["fav", "favorite", "favourite"]],
  ["kind", ["type", "item type", "kind"]],
] as const;
type Field = (typeof COLUMN_DEFS)[number][0];
/** Columns whose value is a secret: their custom field is hidden. */
const SECRET = /pass|secret|cvc|cvv|card.?num|^pin|pin$|security/i;
/** Bookkeeping columns of known exports (Firefox, Proton Pass, KeePassXC, 1Password): not worth a custom field. */
const METADATA = new Set(["httprealm", "formactionorigin", "guid", "timecreated", "timelastused", "timepasswordchanged", "createtime", "modifytime", "last modified", "created", "icon", "archived"]);

/** The column index of each field in `header`. */
function mapColumns(header: string[]): Map<Field, number> {
  const names = header.map((h) => h.trim().toLowerCase());
  const out = new Map<Field, number>();
  for (const [f, aliases] of COLUMN_DEFS) {
    const i = names.findIndex((n) => aliases.some((a) => a === n));
    if (i >= 0) out.set(f, i);
  }
  // A "username" column beats "login" when a file has both.
  const user = names.indexOf("username");
  if (user >= 0) out.set("username", user);
  return out;
}

/** A login's host as a name, for exports that have no title column (Firefox). */
const hostName = (url: string): string => URL.parse(url)?.hostname || url;

interface ExtraCol {
  idx: number;
  name: string;
  secret: boolean;
}

interface CsvReader {
  raw: (r: string[], f: Field) => string;
  get: (r: string[], f: Field) => string;
  extra: ExtraCol[];
}

type CustomField = { name: string; value: string; type: number };
const opt = (v: string): string | null => v || null;

function noteFields(r: string[], rd: CsvReader): CustomField[] {
  const out: CustomField[] = [];
  const user = rd.get(r, "username");
  const url = rd.get(r, "url");
  const totp = rd.get(r, "totp");
  if (user) out.push({ name: "username", value: user, type: 0 });
  if (url && url !== "http://sn") out.push({ name: "url", value: url, type: 0 });
  if (totp) out.push({ name: "totp", value: totp, type: 1 });
  return out;
}

function fieldsOf(r: string[], login: boolean, rd: CsvReader): CustomField[] {
  // A note has no login to hold these: they become its fields (LastPass's http://sn only marks the note).
  const out = login ? [] : noteFields(r, rd);
  // An e-mail that is not the username (both columns filled, or a note) would otherwise be dropped.
  const email = rd.get(r, "email");
  const user = rd.get(r, "username");
  if (email && (!login || (user && user !== email))) out.push({ name: "email", value: email, type: 0 });
  for (const col of rd.extra) {
    const value = r[col.idx];
    if (value?.trim()) out.push({ name: col.name, value, type: col.secret ? 1 : 0 });
  }
  return out;
}

function isNoteRow(kind: string, url: string, hasPassword: boolean): boolean {
  // LastPass keeps a secure note as a row whose URL is http://sn; others say so in a type column. A card or
  // identity without a password (NordPass, Proton Pass) is a note too: its columns become its fields.
  return url === "http://sn" || /\bnote\b/.test(kind) || (/card|alias|identity|bank|passport|license/.test(kind) && !hasPassword);
}

/** The id of the folder `name` in the import, made on first use; none for an item outside any folder. */
export function folderIdOf(folders: Map<string, string>, name: string): string | null {
  if (!name) return null;
  const existing = folders.get(name);
  if (existing !== undefined) return existing;
  const id = String(folders.size);
  folders.set(name, id);
  return id;
}

function rowToItem(r: string[], rd: CsvReader, folders: Map<string, string>): Json {
  const url = rd.get(r, "url");
  const rawPass = rd.raw(r, "password");
  // A password is kept exactly: a space at either end is part of it.
  const password = rawPass.trim() ? rawPass : "";
  const note = isNoteRow(rd.get(r, "kind").toLowerCase(), url, Boolean(password));
  const fav = rd.get(r, "favorite").toLowerCase();
  const fallbackName = url && url !== "http://sn" ? hostName(url) : "--";
  const common = {
    name: rd.get(r, "name") || fallbackName,
    notes: opt(rd.get(r, "notes")),
    favorite: fav === "1" || fav === "true",
    reprompt: 0,
    folderId: folderIdOf(folders, rd.get(r, "folder")),
    fields: fieldsOf(r, !note, rd),
  };
  if (note) return { ...common, type: 2, secureNote: { type: 0 } };
  return {
    ...common,
    type: 1,
    login: { username: opt(rd.get(r, "username") || rd.get(r, "email")), password: opt(password), totp: opt(rd.get(r, "totp")), uris: url ? [{ uri: url, match: null }] : [] },
  };
}

export function otherCsvToExport(text: string): Imported {
  const [header = [], ...rows] = parseCsv(text);
  const c = mapColumns(header);
  if (!c.has("password") || !(c.has("url") || c.has("name"))) throw new Error("This CSV is not an export Warren knows: it needs a password column and a name or website column");
  const raw = (r: string[], f: Field): string => {
    const idx = c.get(f);
    return idx === undefined ? "" : (r[idx] ?? "");
  };
  const mapped = new Set(c.values());
  // Every other column with a value is kept as a custom field: nothing in the file is lost.
  const extra: ExtraCol[] = header.flatMap((h, idx) => {
    const name = h.trim();
    return mapped.has(idx) || METADATA.has(name.toLowerCase()) ? [] : [{ idx, name, secret: SECRET.test(name) }];
  });
  const rd: CsvReader = { raw, get: (r, f) => raw(r, f).trim(), extra };
  const folders = new Map<string, string>();
  const items = rows.filter((r) => r.some((v) => v.trim())).map((r) => rowToItem(r, rd, folders));
  return { folders: [...folders].map(([name, id]) => ({ id, name })), items };
}

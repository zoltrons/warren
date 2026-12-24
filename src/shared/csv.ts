// Bitwarden's individual CSV format (clients: libs/vault-export, libs/importer bitwarden-csv-importer): logins and
// secure notes only, one row each. Columns as upstream writes them.
const CSV_COLUMNS = ["folder", "favorite", "type", "name", "notes", "fields", "reprompt", "login_uri", "login_username", "login_password", "login_totp"] as const;

import { otherCsvToExport } from "./import-csv.ts";
import { asObject, asString as s } from "./validate.ts";

type Json = Record<string, unknown>;
const o = (v: unknown): Json => asObject(v) ?? {};

function readQuoted(t: string, start: number): [string, number] {
  let out = "";
  for (let i = start; i < t.length; i++) {
    if (t[i] !== '"') {
      out += t.charAt(i);
      continue;
    }
    if (t[i + 1] === '"') {
      out += '"';
      i++;
      continue;
    }
    return [out, i];
  }
  return [out, t.length];
}

/** RFC 4180: quoted fields may hold commas, quotes ("") and line breaks; CRLF or LF ends a row. */
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^\ufeff/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  const endRow = () => {
    row.push(field);
    if (row.some((f) => f !== "")) rows.push(row);
    row = [];
    field = "";
  };
  for (let i = 0; i < t.length; i++) {
    const c = t.charAt(i);
    if (c === '"' && field === "") {
      [field, i] = readQuoted(t, i + 1);
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      endRow();
    } else {
      field += c;
    }
  }
  endRow();
  return rows;
}

const quote = (v: string) => (/[",\r\n]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const toCsv = (rows: string[][]): string => rows.map((r) => r.map(quote).join(",")).join("\n");

// A spreadsheet runs a cell starting with = + - @ (or TAB/CR) as a formula. The username (the save bar stores what was
// typed) and the name (a new passkey item is named after the site's rp.name) come from a page and get a leading '
// (OWASP CSV injection), which csvToExport takes off again. The others stay as typed, though a page can choose a password
// too and an imported file any of them: another password manager keeps the ', so a password would stop working there and
// a "- " list in a note would change. The export screen says not to open the file in a spreadsheet (exportCsvHint).
const FORMULA = /^'*[=+\-@\t\r]/;
const DEFUSED: readonly string[] = ["name", "login_username"];
const defuse = (v: string) => (FORMULA.test(v) ? `'${v}` : v);
const undefuse = (v: string) => (v.startsWith("'") && FORMULA.test(v.slice(1)) ? v.slice(1) : v);

function itemRow(item: Json, folderName: (id: string) => string): string[] | undefined {
  const type = Number(item.type);
  if (type !== 1 && type !== 2) return undefined;
  const login = type === 1 ? o(item.login) : {};
  const fields = (Array.isArray(item.fields) ? item.fields : []).map(o).filter((f) => Number(f.type) !== 3);
  const uris = Array.isArray(login.uris) ? login.uris.map((u) => s(o(u).uri)).filter(Boolean).join(",") : "";
  return [
    folderName(s(item.folderId)),
    item.favorite ? "1" : "",
    type === 1 ? "login" : "note",
    defuse(s(item.name)),
    s(item.notes),
    fields.map((f) => `${s(f.name)}: ${s(f.value)}`).join("\n"),
    String(Number(item.reprompt) || 0),
    uris,
    defuse(s(login.username)),
    s(login.password),
    s(login.totp),
  ];
}

/** Decrypted items (Bitwarden JSON shape) and folder names to the CSV rows; other item types are left out. */
export function itemsToCsv(items: Json[], folderName: (id: string) => string): { csv: string; skipped: number } {
  const rows: string[][] = [[...CSV_COLUMNS]];
  let skipped = 0;
  for (const item of items) {
    const row = itemRow(item, folderName);
    if (row) rows.push(row);
    else skipped++;
  }
  return { csv: toCsv(rows), skipped };
}

/** A Bitwarden CSV as the JSON export shape prepareImport takes: { folders: [{id, name}], items }. */
export function csvToExport(text: string): { folders: { id: string; name: string }[]; items: Json[] } {
  const [header, ...rows] = parseCsv(text);
  const col = new Map((header ?? []).map((h, i) => [h.trim().toLowerCase(), i]));
  // Bitwarden's own columns; a file with name and type but no login_* column (Proton Pass, NordPass) is another manager's.
  const bitwarden = col.has("name") && col.has("type") && ["login_uri", "login_username", "login_password", "fields"].some((k) => col.has(k));
  if (!bitwarden) return otherCsvToExport(text);
  const get = (r: string[], k: string) => (DEFUSED.includes(k) ? undefuse : (v: string) => v)(r[col.get(k) ?? -1] ?? "");
  const folders = new Map<string, string>();
  const items = rows.map((r): Json => {
    const folder = get(r, "folder").trim();
    if (folder && !folders.has(folder)) folders.set(folder, String(folders.size));
    const note = get(r, "type").trim().toLowerCase() === "note";
    const fields = get(r, "fields")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf(": ");
        return at < 0 ? { name: line, value: "", type: 0 } : { name: line.slice(0, at), value: line.slice(at + 2), type: 0 };
      });
    const uris = get(r, "login_uri").split(",").map((u) => u.trim()).filter(Boolean).map((uri) => ({ uri, match: null }));
    return {
      type: note ? 2 : 1,
      name: get(r, "name") || "--",
      notes: get(r, "notes") || null,
      favorite: get(r, "favorite") === "1",
      reprompt: get(r, "reprompt") === "1" ? 1 : 0,
      folderId: folder ? folders.get(folder) : null,
      fields,
      ...(note
        ? { secureNote: { type: 0 } }
        : { login: { username: get(r, "login_username") || null, password: get(r, "login_password") || null, totp: get(r, "login_totp") || null, uris } }),
    };
  });
  return { folders: [...folders].map(([name, id]) => ({ id, name })), items };
}

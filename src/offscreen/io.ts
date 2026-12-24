// Import/export, attachments, password/username generator, and Bitwarden Send operations inside the offscreen doc.
import * as core from "../../dist/wasm/core_wasm.js";
import type { Folder, KdfParams, SendItem } from "../shared/messages.ts";
import type { SendList } from "../shared/send-access.ts";
import { csvToExport, itemsToCsv } from "../shared/csv.ts";
import { emailAt } from "../shared/url.ts";
import { customList } from "../shared/wordlists.ts";
import { asObject as o, asString as s, ci } from "../shared/validate.ts";
import { byName, getAnyCipher, type Json, jsonList, normalizeObj, parseJsonObj, store } from "./store-state.ts";
import { encryptName, summary } from "./vault.ts";

// ---------- Generator ----------

const gen = (options: Json): string => core.generatePassword(JSON.stringify(options));
const randomChars = (n: number, digitsOnly = false): string =>
  gen({ length: Math.max(n, 5), lowercase: !digitsOnly, uppercase: false, numbers: true, special: false, minNumber: 0 }).slice(0, n);

function randBelow(n: number): number {
  const zone = 2 ** 32 - (2 ** 32 % n);
  const b = new Uint32Array(1);
  let v = 0;
  do {
    crypto.getRandomValues(b);
    v = b[0] ?? 0;
  } while (v >= zone);
  return v % n;
}

function customPassphrase(opts: Json, words: string[]): string {
  const n = Math.min(Math.max(Number(opts.numWords) || 5, 3), 20);
  const picked = Array.from({ length: n }, () => words[randBelow(words.length)] ?? "");
  const cased = opts.capitalize === true ? picked.map((w) => w.charAt(0).toUpperCase() + w.slice(1)) : picked;
  if (opts.includeNumber === true) {
    const idx = randBelow(n);
    cased[idx] = `${cased[idx] ?? ""}${randBelow(10)}`;
  }
  return cased.join(s(opts.wordSeparator));
}

function generateEmailUsername(opts: Json, kind: "subdomain" | "plus"): string {
  const email = s(opts.email).trim();
  const at = emailAt(email);
  if (at === undefined) throw new Error("Enter an email address");
  return kind === "subdomain"
    ? `${email.slice(0, at)}@${randomChars(8)}.${email.slice(at + 1)}`
    : `${email.slice(0, at)}+${randomChars(8)}${email.slice(at)}`;
}

function generateUsername(opts: Json): string {
  if (opts.usernameType === "subdomain" || opts.usernameType === "plus") return generateEmailUsername(opts, opts.usernameType);
  if (opts.usernameType === "catchall") {
    const domain = s(opts.domain).trim().replace(/^@/, "");
    if (!domain) throw new Error("Enter a domain");
    return `${randomChars(8)}@${domain}`;
  }
  const word = gen({ type: "passphrase", numWords: 3, wordSeparator: " ", capitalize: opts.capitalize === true }).split(" ")[0] ?? "";
  return opts.includeNumber === true ? word + randomChars(4, true) : word;
}

export function generate(opts: Json): string {
  if (opts.type === "pin") return randomChars(Math.min(Math.max(Number(opts.length) || 4, 3), 12), true);
  const list = opts.type === "passphrase" ? customList(opts) : undefined;
  if (list) return customPassphrase(opts, list);
  return opts.type === "username" ? generateUsername(opts) : gen(opts);
}

// ---------- Import / export ----------

const EXPORT_KEYS = [
  "id", "folderId", "type", "reprompt", "name", "notes", "favorite", "login", "secureNote",
  "card", "identity", "sshKey", "bankAccount", "driversLicense", "passport", "fields",
  "passwordHistory", "revisionDate", "creationDate", "archivedDate",
] as const;

function exportData(): { encrypted: false; folders: Folder[]; items: Json[] } {
  if (!store.ciphers) throw new Error("vault not loaded");
  const broken = [...store.ciphers.values()].filter((c) => Boolean(c.failed) && Boolean(c.personal)).length;
  if (broken) throw new Error(`${broken} item(s) could not be decrypted, so the export would be incomplete. Nothing was exported.`);
  if (store.brokenFolders) throw new Error(`${store.brokenFolders} folder(s) could not be decrypted, so the export would be incomplete. Nothing was exported.`);
  const items = [...store.ciphers.values(), ...store.archive.values()]
    .filter((c) => !c.failed && !c.organizationId)
    .map((c) => ({ ...Object.fromEntries(EXPORT_KEYS.map((k) => [k, c[k] ?? null])), organizationId: null, collectionIds: null, deletedDate: null }));
  return { encrypted: false, folders: store.folders, items };
}

export function exportVault(format: "json" | "csv" | "encrypted", password?: string, kdf?: KdfParams): string {
  const data = exportData();
  if (format === "csv") {
    const folderNames = new Map(data.folders.map((f) => [f.id, f.name]));
    return itemsToCsv(data.items, (id) => folderNames.get(id) ?? "").csv;
  }
  const plain = JSON.stringify(data, null, 2);
  if (format === "json") return plain;
  if (!password || !kdf) throw new Error("A file password is needed");
  return core.passwordProtectExport(plain, password, kdf.type, kdf.iterations, kdf.memory, kdf.parallelism);
}

interface ImportRequest {
  ciphers: Json[];
  folders: { name: string }[];
  folderRelationships: { key: number; value: number }[];
  skipped: number;
  longNotes: { index: number; name: string }[];
}

function parseImportSource(text: string, password?: string): Json | undefined {
  if (!text.trimStart().startsWith("{")) return csvToExport(text);
  try {
    const parsed = o(JSON.parse(text));
    if (parsed?.passwordProtected !== true) return parsed;
    if (!password) throw new Error("This export is protected by a file password");
    return o(JSON.parse(core.passwordOpenExport(text, password)));
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}

const isImportableItem = (item: Json | undefined): item is Json => {
  const type = Number(item?.type);
  return item !== undefined && Number.isInteger(type) && type >= 1 && type <= 8 && typeof item.name === "string";
};

export function prepareImport(text: string, password?: string): ImportRequest {
  const data = parseImportSource(text, password);
  if (!data || data.encrypted === true || !Array.isArray(data.items)) {
    throw new Error(data?.encrypted === true
      ? "Account-encrypted exports cannot be imported here; export with a file password instead"
      : "This is not a Bitwarden JSON or CSV export");
  }
  const srcFolders = jsonList(data.folders).filter((f) => typeof f.name === "string");
  const folderIndex = new Map(srcFolders.map((f, i) => [s(f.id), i]));
  const out: ImportRequest = { ciphers: [], folders: srcFolders.map((f) => ({ name: encryptName(s(f.name)) })), folderRelationships: [], skipped: 0, longNotes: [] };
  for (const raw of data.items) {
    const item = o(raw);
    if (!isImportableItem(item)) {
      out.skipped++;
      continue;
    }
    const { id: _id, folderId, organizationId: _org, collectionIds: _coll, revisionDate: _rev, creationDate: _cr, deletedDate: _del, attachments: _att, key: _key, ...rest } = item;
    const fi = folderIndex.get(s(folderId));
    if (fi !== undefined) out.folderRelationships.push({ key: out.ciphers.length, value: fi });
    const enc = parseJsonObj(core.encryptCipher(JSON.stringify({ ...rest, type: Number(item.type) }), true));
    if (s(enc.notes).length > 10_000) out.longNotes.push({ index: out.ciphers.length, name: s(item.name) });
    out.ciphers.push(enc);
  }
  return out;
}

// ---------- Attachments ----------

export function decryptAttachment(cipherId: string, attachmentId: string, data: string): { fileName: string; data: string } {
  const c = getAnyCipher(cipherId);
  const att = jsonList(c.attachments).find((a) => a.id === attachmentId);
  if (!att) throw new Error("Attachment not found");
  return { fileName: s(att.fileName) || "attachment", data: core.decryptAttachment(JSON.stringify(c), attachmentId, Uint8Array.fromBase64(data)).toBase64() };
}

export function encryptAttachment(cipherId: string, fileName: string, data: string): Json {
  const c = getAnyCipher(cipherId);
  if (summary(c).readOnly) throw new Error("item is read-only");
  return parseJsonObj(core.encryptAttachment(JSON.stringify(c), fileName, Uint8Array.fromBase64(data)));
}

// ---------- Send ----------

export function listSends(base: string): SendList {
  const items = [...store.sends.values()]
    .map((x): SendItem => ({
      id: s(x.id), type: Number(x.type), name: s(x.name), link: `${base}/#/send/${s(x.accessId)}/${s(x.urlKey)}`,
      deletionDate: s(x.deletionDate), hasPassword: Boolean(x.password), disabled: x.disabled === true,
      accessCount: Number(x.accessCount ?? 0),
      ...(x.authType === 0 ? { emailVerified: true } : {}),
      ...(typeof x.maxAccessCount === "number" ? { maxAccessCount: x.maxAccessCount } : {}),
      ...(x.failed ? { failed: true } : {}),
    }))
    .toSorted(byName);
  return { items, controls: store.sendControls };
}

export function sendEdit(cur: Json, send: Json): Json {
  const edited = new Set(Object.keys(send).map((k) => k.toLowerCase()));
  if (s(ci(send, "password"))) edited.add("emails");
  const kept = Object.entries(cur).filter(([k]) => k.toLowerCase() !== "password" && !edited.has(k.toLowerCase()));
  const text = o(ci(send, "text"));
  const stored = o(ci(cur, "text"));
  const merged = text && stored ? { text: { text: ci(stored, "text"), hidden: ci(stored, "hidden"), ...text } } : {};
  return { ...Object.fromEntries(kept), ...send, ...merged };
}

export function withAuthType(send: Json, cur?: Json, open = false): Json {
  let stored: unknown;
  if (open) stored = 2;
  else if (cur) stored = ci(cur, "authType");
  let authType: number;
  if (s(ci(send, "emails"))) authType = 0;
  else if (s(ci(send, "password"))) authType = 1;
  else if (stored === 0 || stored === 1 || stored === 2) authType = stored;
  else authType = cur && s(ci(cur, "password")) ? 1 : 2;
  return { ...Object.fromEntries(Object.entries(send).filter(([k]) => k.toLowerCase() !== "authtype")), authType };
}

/** A Send's key is in its link and never changes: under another one the server could read what was just typed. */
function refreshSend(id: string, current: Json): void {
  const known = store.sends.get(id);
  upsertSend(current);
  if (!known || known.failed || s(store.sends.get(id)?.urlKey) === s(known.urlKey)) return;
  store.sends.set(id, known);
  throw new Error("The server returned another key for this Send, so nothing was saved");
}

export function prepareSend(send: Json, current?: Json, open = false): Json {
  const id = s(ci(send, "id"));
  if (current && (!id || s(ci(current, "id")) !== id)) throw new Error("send not found");
  if (current) refreshSend(id, current);
  const cur = id ? store.sends.get(id) : undefined;
  if (id && (!cur || cur.failed)) throw new Error("send not found");
  const plain = withAuthType(cur ? sendEdit(cur, send) : send, cur, open);
  return parseJsonObj(core.encryptSend(JSON.stringify(plain)));
}

export const encryptSendFile = (key: string, data: string): string => core.encryptSendFile(key, Uint8Array.fromBase64(data)).toBase64();

export function getSend(id: string): Json {
  const send = store.sends.get(id);
  if (!send || send.failed) throw new Error("send not found");
  return send;
}

export function upsertSend(enc: Json): void {
  const id = s(ci(enc, "id"));
  const r = parseJsonObj(core.decryptSendList(JSON.stringify([enc])));
  const first = jsonList(r.sends)[0];
  store.sends.set(id, first ? normalizeObj(first) : { id, failed: true });
}

export const removeSend = (id: string): void => { store.sends.delete(id); };

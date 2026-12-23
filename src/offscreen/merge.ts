// Merging duplicate logins into one. It runs in the crypto worker because the popup never gets a passkey's private key.
import * as core from "../../dist/wasm/core_wasm.js";
import { duplicateGroups } from "../shared/search.ts";
import { asObject as o, asString as s } from "../shared/validate.ts";
import { getLiveCipher, type Json, jsonList, parseJsonObj } from "./store-state.ts";
import { listSummary } from "./vault.ts";

const loginOf = (c: Json): Json => o(c.login) ?? {};
const passkeysOf = (c: Json): Json[] => jsonList(loginOf(c).fido2Credentials);
const uniqueBy = (list: Json[], key: (x: Json) => string): Json[] => [...new Map(list.toReversed().map((x) => [key(x), x])).values()].toReversed();
const fieldKey = (f: Json): string => JSON.stringify([Number(f.type), s(f.name), s(f.value), f.linkedId ?? null]);

function mergedNotes(items: Json[]): string | null {
  let all = "";
  for (const note of items.map((c) => s(c.notes).trim())) {
    // Whole paragraphs only (merged before): "1234" inside "code 123456" is another note.
    if (note && !`\n\n${all}\n\n`.includes(`\n\n${note}\n\n`)) all = all ? `${all}\n\n${note}` : note;
  }
  return all || null;
}

/** Every replaced password, then the newest of every copy's history up to the five an edit keeps (vault.ts). */
function mergedHistory(items: Json[], password: string, now: string): Json[] {
  const replaced = [...new Set(items.map((c) => s(loginOf(c).password)))].filter((p) => p && p !== password);
  const older = items.flatMap((c) => jsonList(c.passwordHistory)).toSorted((a, b) => s(b.lastUsedDate).localeCompare(s(a.lastUsedDate)));
  return uniqueBy([...replaced.map((p) => ({ password: p, lastUsedDate: now })), ...older], (h) => s(h.password)).slice(0, Math.max(5, replaced.length));
}

/** The copies' passkeys when one copy has them all. Other clients use an item's first passkey only, so two different ones never go into one login. */
function mergedPasskeys(items: Json[]): Json[] | undefined {
  const most = items.map(passkeysOf).toSorted((a, b) => b.length - a.length)[0] ?? [];
  const known = new Set(most.map((p) => s(p.credentialId)));
  return items.flatMap(passkeysOf).every((p) => known.has(s(p.credentialId))) ? most : undefined;
}

function mergedLogin(main: Json, items: Json[], fido2Credentials: Json[]): Json {
  const source = loginOf(items.find((c) => s(loginOf(c).password)) ?? main);
  return {
    ...loginOf(main),
    password: s(source.password) || null,
    passwordRevisionDate: source.passwordRevisionDate ?? null,
    totp: items.map((c) => s(loginOf(c).totp)).find(Boolean) ?? null,
    uris: uniqueBy(items.flatMap((c) => jsonList(loginOf(c).uris)), (u) => s(u.uri)),
    fido2Credentials,
  };
}

/** The copies' custom fields, and an authenticator key the merged login has no room for as a hidden one. */
function mergedFields(items: Json[]): Json[] {
  const [, ...otherTotps] = new Set(items.map((c) => s(loginOf(c).totp)).filter(Boolean));
  return uniqueBy([...items.flatMap((c) => jsonList(c.fields)), ...otherTotps.map((value) => ({ name: "TOTP", value, type: 1, linkedId: null }))], fieldKey);
}

/**
 * One login out of several: the first one's values win, the others fill in what it lacks. It takes the place of the
 * copy with attachments, which cannot move. Undefined when a passkey or an attachment would be lost.
 */
export function mergeLogins(items: Json[], now = new Date().toISOString()): Json | undefined {
  const [main] = items;
  const withFiles = items.filter((c) => jsonList(c.attachments).length);
  const passkeys = mergedPasskeys(items);
  if (!main || !passkeys || withFiles.length > 1) return undefined;
  const login = mergedLogin(main, items, passkeys);
  return {
    ...(withFiles[0] ?? main),
    name: main.name,
    notes: mergedNotes(items),
    folderId: items.map((c) => s(c.folderId)).find(Boolean) ?? null,
    favorite: items.some((c) => c.favorite === true),
    reprompt: items.some((c) => Number(c.reprompt) === 1) ? 1 : 0,
    login,
    fields: mergedFields(items),
    passwordHistory: mergedHistory(items, s(login.password), now),
  };
}

/** The merged login, encrypted, and the copies it replaces. Null when the items are no longer duplicates or would lose something. */
export function prepareMerge(ids: string[]): { cipher: Json; replaced: string[] } | null {
  const items = [...new Set(ids)].map(getLiveCipher);
  if (items.length < 2 || duplicateGroups(items.map(listSummary))[0]?.length !== items.length) return null;
  const merged = mergeLogins(items);
  if (!merged) return null;
  const cipher = parseJsonObj(core.encryptCipher(JSON.stringify(merged), false));
  cipher.lastKnownRevisionDate = merged.revisionDate;
  return { cipher, replaced: items.map((c) => s(c.id)).filter((id) => id !== merged.id) };
}

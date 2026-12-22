// Saves made while the server could not be reached. The worker already encrypted each one: the queue holds the
// request as it would have been sent (ciphertext, like the vault cache it lives in) and the vault shows it at once.
// The next sync sends what the server still lacks. Kept through a logout the user did not choose, for that account's next
// login; gone with the user's own logout and with another account's login (account-core.ts dropCache).
import { ApiError, NetworkError } from "../transport/http.ts";
import { asObject, asString, ci, normalizeKeys } from "../shared/validate.ts";

export interface QueuedSave {
  /** The item's id: the server's, or one made up here for a new item until the server gives it its own. */
  id: string;
  create: boolean;
  /** What `prepareSave` returned. */
  enc: Record<string, unknown>;
  at: number;
  /** Name ciphertexts of the earlier saves this one replaced: one may have reached the server after all. */
  names?: string[];
}

/** No answer, or the proxy in front says the server is down: the save did not (or most likely did not) land. */
export const unreachable = (e: unknown): boolean => e instanceof NetworkError || (e instanceof ApiError && [502, 503, 504].includes(e.status));

/** Only a personal item waits: an organization's item needs its collections and the server's checks on them. */
export const canQueue = (enc: Record<string, unknown>, collectionIds?: readonly string[]): boolean => !ci(enc, "organizationId") && !collectionIds?.length;

/**
 * The queue with `enc` in it. A later save of a waiting item replaces the earlier one: a new item stays new, and an
 * edit keeps the revision the first one was made against (the shown copy may sit on a newer one from another device).
 */
export function enqueue(outbox: readonly QueuedSave[], enc: Record<string, unknown>, at: number): { outbox: QueuedSave[]; entry: QueuedSave } {
  const given = asString(ci(enc, "id"));
  const before = given ? outbox.find((q) => q.id === given) : undefined;
  const entry: QueuedSave = { id: given || crypto.randomUUID(), create: before?.create ?? !given, enc, at };
  if (before) {
    if ("lastKnownRevisionDate" in before.enc) entry.enc = { ...enc, lastKnownRevisionDate: before.enc.lastKnownRevisionDate };
    entry.names = [...(before.names ?? []), String(ci(before.enc, "name"))];
  }
  return { outbox: [...outbox.filter((q) => q.id !== entry.id), entry], entry };
}

/**
 * The item as the vault shows it until the server has it: the stored copy with the new fields. It keeps the stored
 * revision date, so a second edit still names the revision the server knows.
 */
export function localCopy(q: QueuedSave, stored: unknown): Record<string, unknown> {
  const when = new Date(q.at).toISOString();
  const base = asObject(normalizeKeys(stored)) ?? { creationDate: when, revisionDate: when, edit: true, viewPassword: true, attachments: null };
  const { lastKnownRevisionDate: _sent, ...fields } = q.enc;
  return { ...base, ...fields, id: q.id };
}

/** `ciphers` with every waiting save shown on top. */
export function withOutbox(ciphers: readonly unknown[], outbox: readonly QueuedSave[]): unknown[] {
  const out = [...ciphers];
  for (const q of outbox) {
    const i = out.findIndex((c) => ci(c, "id") === q.id);
    if (i < 0) out.push(localCopy(q, undefined));
    else out[i] = localCopy(q, out[i]);
  }
  return out;
}

/** Every save encrypts the name afresh (new IV): the server holding this exact ciphertext means it took this save. */
const landed = (q: QueuedSave, server: readonly unknown[]): boolean => {
  const name = ci(q.enc, "name");
  return typeof name === "string" && server.some((c) => ci(c, "name") === name);
};

/**
 * Try again at the next sync: no answer, a server error, an expired token or a rate limit, and anything that is not
 * the server's answer at all (a lock meanwhile). Only a server's refusal drops a save.
 */
const offline = (e: unknown): boolean => !(e instanceof ApiError) || unreachable(e) || e.status >= 500 || [401, 408, 429].includes(e.status);

/** The server changed or deleted the item since: Vaultwarden's "out of date" and "doesn't exist" refusals. */
const conflict = (e: unknown): boolean => e instanceof ApiError && (e.status === 404 || (e.status === 400 && /out of date|doesn't exist|does not exist/i.test(e.message)));

/** As a new item: for a create, or an edit the server will not take any more. */
const asNew = (q: QueuedSave): Record<string, unknown> => {
  const { id: _id, lastKnownRevisionDate: _rev, ...fields } = q.enc;
  return fields;
};

/** What to send: an earlier save that reached the server after all (its name is there) is edited, never made twice. */
function requestFor(q: QueuedSave, server: readonly unknown[]): Record<string, unknown> {
  const earlier = q.names?.length ? server.find((c) => q.names?.includes(String(ci(c, "name")))) : undefined;
  // Its name is still ours, so no device saved the item since; an archive does not re-encrypt it, so keep that state.
  if (earlier) return { ...asNew(q), id: ci(earlier, "id"), lastKnownRevisionDate: ci(earlier, "revisionDate") ?? null, archivedDate: ci(earlier, "archivedDate") ?? null };
  return q.create ? asNew(q) : q.enc;
}

export interface Replayed {
  /** Saves that need no further sending: sent, kept as a copy, or already on the server. */
  done: QueuedSave[];
  /** New ids of edits the server refused as stale: kept as a new item instead of overwriting the newer one. */
  copies: string[];
  /** Saves the server refused outright (not a conflict, not its own error): they will never go through. */
  refused: QueuedSave[];
  /** The server's copy of each new item sent, under the id made up for it here. */
  created: { id: string; saved: Record<string, unknown> }[];
}

type Send = (enc: Record<string, unknown>) => Promise<Record<string, unknown>>;

async function sendOne(q: QueuedSave, server: readonly unknown[], send: Send, r: Replayed): Promise<"sent" | "offline" | "refused"> {
  const req = requestFor(q, server);
  try {
    const saved = await send(req);
    if (q.create) r.created.push({ id: q.id, saved });
    return "sent";
  } catch (e) {
    if (offline(e)) return "offline";
    if (!ci(req, "id") || !conflict(e)) return "refused";
  }
  try {
    const saved = await send(asNew(q));
    r.copies.push(String(ci(saved, "id")));
    if (q.create) r.created.push({ id: q.id, saved });
    return "sent";
  } catch (e) {
    return offline(e) ? "offline" : "refused";
  }
}

/**
 * Sends the waiting saves `server` (the ciphers of a fresh sync) lacks, oldest first. Stops at the first one that
 * still cannot reach the server (or meets a server error): it and the rest are tried at the next sync.
 */
export async function replay(outbox: readonly QueuedSave[], server: readonly unknown[], send: Send): Promise<Replayed> {
  const r: Replayed = { done: [], copies: [], refused: [], created: [] };
  for (const q of outbox) {
    const outcome = landed(q, server) ? "sent" : await sendOne(q, server, send, r);
    if (outcome === "offline") break;
    (outcome === "sent" ? r.done : r.refused).push(q);
  }
  return r;
}

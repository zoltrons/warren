// Vault orchestration in the service worker: encrypted cache in storage.local, sync, and writes.
// Decryption happens in the offscreen worker; the SW only moves encrypted JSON around.
import { orgPins } from "./account-pins.ts";
import { load, storeAndLoad } from "./load-vault.ts";
import { asSent, dropRetyped } from "./item-types.ts";
import { sendAccessChanged, type PreviousAccess, type SendList } from "../shared/send-access.ts";
import type { CoreRequest, VaultItem, VaultList } from "../shared/messages.ts";
import { revisionDate } from "../transport/auth.ts";
import {
  addAttachment as apiAddAttachment, archiveCipher, createFileSend, createSend,
  deleteAttachment as apiDeleteAttachment, deleteFolder as apiDeleteFolder, deleteSend as apiDeleteSend,
  downloadAttachment as apiDownloadAttachment, fullSync, getSend as apiGetSend, purgeCipher,
  removeSendPassword as apiRemoveSendPassword, restoreCipher, saveCipher, saveFolder as apiSaveFolder,
  setCipherCollections, shareCipher, trashCipher, updateSend, uploadSendFile,
} from "../transport/vault.ts";
import { ApiError } from "../transport/http.ts";
import { asObject, asString, ci } from "../shared/validate.ts";
import { auth, endIfKdfChanged, outboxOwnerOf, relocateRefreshToken, requireServer, UserError } from "./account.ts";
import { msg } from "./errors.ts";
import { coreAlive, coreCall, coreGeneration } from "./core.ts";
import { assertEpoch, lockEpoch, ownerEpoch, tightenAutoLock } from "./lock.ts";
import { readPrivate, updatePrivate } from "./private.ts";
import { REPROMPT_MESSAGE, repromptPending } from "./reprompt.ts";
import { getLocal, getSession, setLocal, vaultCache, type VaultCache } from "./store.ts";
import { addNotice, clearStaleNotices } from "./notices.ts";
import { canQueue, enqueue, localCopy, replay, type Replayed, unreachable, withOutbox } from "./outbox.ts";

export const isUnlocked = async (): Promise<boolean> => (await getSession()).unlocked && (await coreAlive());

export async function requireUnlocked(): Promise<void> {
  if (!(await isUnlocked())) throw new UserError("wrongPhase", msg("errTheVaultIsLocked"));
}

/** Changes this browser made on the server, counted as each one is answered: a sync asked before one may lack it. */
let changes = 0;
export function noteChange(): void {
  changes++;
}
let commits: Promise<unknown> = Promise.resolve();

/**
 * Every write to the vault cache and the worker's copy, one at a time and only in the session (`epoch`) it began
 * in: a read-then-write must not drop another write, and a lock or another account must not get it.
 */
function commit<T>(epoch: number, run: (cache: VaultCache | undefined) => Promise<T>): Promise<T> {
  const step = async (): Promise<T> => {
    const cache = await getLocal("vault");
    assertEpoch(epoch);
    return run(cache);
  };
  const done = commits.then(step, step);
  commits = done.catch(() => undefined);
  return done;
}

/**
 * After the server took a change: updating the local copy may fail (offline, locked meanwhile), but that must not
 * read as a failed change, or a retry would make it twice. The next sync catches up.
 */
export const refreshAfter = (p: Promise<unknown>): Promise<void> => p.then(
  () => undefined,
  (e: unknown) => console.warn("refresh after a saved change", e),
);

/** Syncs in the order they began (a cache counter, see `changes`), and the last one stored. */
let syncsStarted = 0;
let syncStored = 0;

/** Nothing to fetch and nothing waiting to be sent. */
const upToDate = async (cache: VaultCache | undefined, revision: number) => !!cache && cache.revision >= revision && !(await getLocal("outbox"))?.length;

/** Full sync when the server's revision date moved (or `force`). Returns true if data changed. */
export async function sync(force: boolean): Promise<boolean> {
  const epoch = lockEpoch();
  const owner = ownerEpoch();
  const seen = changes;
  const ticket = ++syncsStarted;
  const { base, token } = await auth();
  const cache = await getLocal("vault");
  const revision = await revisionDate(base, token);
  if (!force && (await upToDate(cache, revision))) {
    assertEpoch(epoch);
    await setLocal("syncedAt", Date.now());
    return false;
  }
  const r = await fullSync(base, token);
  await endIfKdfChanged(owner, r.userDecryption?.masterPasswordUnlock?.kdf);
  if (await sendWaiting(r.ciphers, owner, epoch, { base, token })) return sync(true);
  // shortcut: whole vault in one storage.local key (no quota: unlimitedStorage); move to IndexedDB if one set() of it gets slow.
  const next = vaultCache(r, revision);
  const again = await commit(epoch, async () => {
    next.ciphers = await dropRetyped(next.ciphers);
    const known = await orgPins();
    // A change of ours was answered while this was out, and this answer may predate it: ask again, never undo it.
    if (changes !== seen) return true;
    // A sync that began after this one was stored already: its answer is the newer one.
    if (ticket < syncStored) return false;
    syncStored = ticket;
    // Saves still waiting stay on show over the server's copy.
    const outbox = (await getLocal("outbox")) ?? [];
    const shown = outbox.length ? { ...next, ciphers: withOutbox(next.ciphers, outbox) } : next;
    assertEpoch(epoch);
    await chrome.storage.local.set({ vault: shown, syncedAt: Date.now(), orgPolicy: next.orgPolicy ?? {} });
    // Locked, the worker cannot load (no key) and the next unlock does. Unlocked, a failed load must not leave the
    // cache claiming this revision, or every later sync would stop at it while the worker keeps the old vault.
    await load(shown, epoch, known).catch(async (e: unknown) => {
      if (epoch === lockEpoch() && (await isUnlocked())) await setLocal("vault", { ...shown, revision: 0 });
      throw e;
    });
    return false;
  });
  if (again) return sync(true);
  // Forget fill and open stamps of items that no longer exist. Sync also runs locked (no key): skip then.
  const ids = new Set(r.ciphers.map((c) => asObject(c)?.id));
  const keep = <T>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([id]) => ids.has(id)));
  // Any policy re-applies on each full sync: a failed worker load stores it without ever reaching this line.
  const policy = Boolean(cache?.orgPolicy || next.orgPolicy);
  if (await isUnlocked()) await Promise.all([updatePrivate((d) => ((d.lastUsed = keep(d.lastUsed)), (d.opened = keep(d.opened)))), ...(policy ? [tightenAutoLock(epoch), relocateRefreshToken()] : [])]).catch(() => undefined);
  return true;
}

let replaying: Promise<boolean> | undefined;

/** Sends the saves made while the server was out of reach (outbox.ts). True when it took any: the sync asks again. */
function sendWaiting(server: unknown[], owner: number, epoch: number, conn: { base: string; token: string }): Promise<boolean> {
  return (replaying ??= (async () => {
    const [outbox, account] = [await getLocal("outbox"), await getLocal("account")];
    // The queue, the account and the token must be one account's: another one's login empties the queue.
    if (!outbox?.length || !account?.userId || owner !== ownerEpoch()) return false;
    assertEpoch(epoch);
    // Checked before every request: a lock or another login meanwhile stops the replay (the rest stays queued).
    const r = await replay(outbox, server, (enc) => {
      assertEpoch(epoch);
      if (owner !== ownerEpoch()) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
      return saveCipher(conn.base, conn.token, { ...enc, encryptedFor: account.userId }).then((answer) => asSent(enc, answer));
    });
    if (!r.done.length && !r.refused.length) return false;
    changes++;
    await commit(epoch, (cache) => forgetSent(cache, r, epoch));
    for (const itemId of r.copies) await addNotice({ kind: "offlineCopy", itemId });
    for (const q of r.refused) await addNotice({ kind: "offlineRefused", itemId: q.id });
    return true;
  })().finally(() => (replaying = undefined)));
}

async function forgetSent(cache: VaultCache | undefined, r: Replayed, epoch: number): Promise<void> {
  const gone = [...r.done, ...r.refused];
  // By id and time: a save made since replaced its entry and still waits.
  await setLocal("outbox", ((await getLocal("outbox")) ?? []).filter((q) => !gone.some((d) => d.id === q.id && d.at === q.at)));
  // A new item sent: the server's copy takes the place of the made-up id, even if the sync after this fails; an open
  // editor still holding that id finds the new one (sentAs).
  if (r.created.length) {
    const ids: [string, string][] = [...Object.entries((await getLocal("outboxIds")) ?? {}), ...r.created.map((x): [string, string] => [x.id, String(ci(x.saved, "id"))])];
    await setLocal("outboxIds", Object.fromEntries(ids.slice(-50)));
  }
  if (!cache || (!r.created.length && !r.refused.length)) return;
  // A refused save still shows: revision 0 makes the next sync fetch the server's copy even if the one after this fails.
  const next = { ...cache, ...(r.refused.length ? { revision: 0 } : {}), ciphers: cache.ciphers.map((c) => r.created.find((x) => x.id === ci(c, "id"))?.saved ?? c) };
  await storeAndLoad(next, epoch).catch(() => undefined);
}

/** The server's id of an item made offline and sent since (`id` itself otherwise). */
const sentAs = async (id: string): Promise<string> => (await getLocal("outboxIds"))?.[id] ?? id;

/** A waiting item (outbox.ts) goes to the server first: a change on top of it must not race its own offline save. */
async function settle(id: string): Promise<string> {
  const waits = async () => (await getLocal("outbox"))?.some((q) => q.id === id) ?? false;
  if (!(await waits())) return sentAs(id);
  await sync(false).catch(() => undefined);
  if (await waits()) throw new UserError("invalid", msg("errItemWaitsForSync"));
  return sentAs(id);
}

/** Puts a save the server could not be reached for in the queue, and the item in the vault as it will be. */
function queueSave(enc: Record<string, unknown>, epoch: number): Promise<void> {
  return commit(epoch, async (cache) => {
    if (!cache) throw new UserError("invalid", msg("errTheVaultIsLocked"));
    const { outbox, entry } = enqueue((await getLocal("outbox")) ?? [], enc, Date.now());
    const ciphers = withOutbox(cache.ciphers, [entry]);
    const account = await getLocal("account");
    if (!account) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
    const outboxOwner = await outboxOwnerOf(await requireServer(), account);
    // After the reads: a logout meanwhile removed the vault, and it must stay removed.
    assertEpoch(epoch);
    await chrome.storage.local.set({ vault: { ...cache, ciphers }, outbox, outboxOwner });
    // Queued is saved: a lock now must not read as a failure (a retry would queue a new item twice). Unlock reloads.
    await coreCall({ op: "upsertCipher", cipher: localCopy(entry, cache.ciphers.find((c) => ci(c, "id") === entry.id)) }, () => assertEpoch(epoch)).catch(() => undefined);
  });
}

let loading: Promise<void> | undefined;
/** Rebuildable stamp: lockEpoch() + offscreen generation for which the worker already holds the decrypted vault. */
let loadedEpoch = -1;
let loadedGen = -1;

/**
 * Makes sure the worker holds the decrypted vault, without moving the whole list around. Callers at the
 * same time (the popup asks for the list and the site's matches at once) share one load.
 */
export function ensureLoaded(): Promise<void> {
  const epoch = lockEpoch();
  const gen = coreGeneration();
  if (loadedEpoch === epoch && loadedGen === gen)
    return coreAlive().then((alive) => (alive ? undefined : ((loadedEpoch = -1), ensureLoaded())));
  return (loading ??= (async () => {
    const e = lockEpoch();
    if (await coreCall<boolean>({ op: "vaultLoaded" })) {
      if (e === lockEpoch()) [loadedEpoch, loadedGen] = [e, coreGeneration()];
      return;
    }
    const cache = await getLocal("vault");
    if (cache) await load(cache, e, await orgPins());
    else await sync(true);
    if (e === lockEpoch()) [loadedEpoch, loadedGen] = [e, coreGeneration()];
  })().finally(() => (loading = undefined)));
}

export async function list(): Promise<VaultList> {
  await ensureLoaded();
  const l = await coreCall<VaultList>({ op: "listVault" });
  // Usage data that cannot be read is not worth failing the list over.
  return { ...l, syncedAt: await getLocal("syncedAt"), opened: await readPrivate().then((d) => d.opened, () => ({})) };
}

/** A change to an item on the server: its own waiting offline save goes first, then the re-prompt check. The id to use. */
export async function requireWritable(given: string, permission?: "canDelete" | "canRestore"): Promise<string> {
  const id = await settle(given);
  await requireReprompt(id, permission);
  return id;
}

async function requireReprompt(id: string, permission?: "canDelete" | "canRestore"): Promise<void> {
  const epoch = lockEpoch();
  const item = await coreCall<VaultItem>({ op: "cipherSummary", id }, () => assertEpoch(epoch));
  assertEpoch(epoch);
  if (permission && item[permission] === false) throw new UserError("invalid", msg("readOnlyItem"));
  if (repromptPending(item)) throw new UserError("reprompt", REPROMPT_MESSAGE);
}

/** Item reads share the same gate as edits, sharing and attachment operations. */
export async function readItemSecret(op: "getCipher" | "totp", id: string): Promise<unknown> {
  const epoch = lockEpoch();
  await requireReprompt(id);
  return coreCall({ op, id }, () => assertEpoch(epoch));
}

export async function save(edited: Record<string, unknown>, collectionIds?: string[]): Promise<VaultList> {
  const [epoch, given] = [lockEpoch(), ci(edited, "id")];
  const existingId = typeof given === "string" && given ? await sentAs(given) : undefined;
  if (existingId) await requireReprompt(existingId);
  const item = existingId ? { ...edited, id: existingId } : edited;
  const result = await saveEncrypted(await coreCall<Record<string, unknown>>({ op: "prepareSave", item }), () => assertEpoch(epoch), collectionIds);
  const creds = asObject(edited.login)?.fido2Credentials;
  if (existingId && Number(edited.type) === 1) {
    const kept = new Set(Array.isArray(creds) ? creds.map((c) => asString(asObject(c)?.rpId).toLowerCase()).filter(Boolean) : []);
    void clearStaleNotices([existingId], undefined, kept);
  }
  return result;
}

export async function moveToOrg(given: string, organizationId: string, collectionIds: string[]): Promise<VaultList> {
  const epoch = lockEpoch();
  const id = await requireWritable(given);
  const account = await getLocal("account");
  if (!account?.userId) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
  const enc = await coreCall<Record<string, unknown>>({ op: "prepareShare", id, organizationId }, () => assertEpoch(epoch));
  return thenSync((b, t) => shareCipher(b, t, id, { ...enc, encryptedFor: account.userId }, collectionIds), epoch);
}

export async function setCollections(given: string, collectionIds: string[]): Promise<VaultList> {
  const epoch = lockEpoch();
  const id = await requireWritable(given);
  const { base, token } = await auth();
  assertEpoch(epoch);
  const unavailable = await setCipherCollections(base, token, id, collectionIds);
  changes++;
  // Drop revoked access even when the following sync cannot reach the server.
  if (unavailable) await commit(epoch, async (cache) => {
    if (!cache) return;
    const next = { ...cache, revision: 0, ciphers: cache.ciphers.filter((c) => ci(c, "id") !== id) };
    await storeAndLoad(next, epoch);
  });
  await refreshAfter(sync(true));
  return unavailable ? { ...await list(), collectionUnavailable: true } : list();
}

/**
 * Sends an item the worker already encrypted (prepareSave, preparePassword, passkeyCreate) and returns the
 * server's copy. `guard` runs right before the request and throws to call the save off (a cancelled passkey).
 */
export async function putCipher(enc: Record<string, unknown>, guard?: () => void, collectionIds?: string[]): Promise<Record<string, unknown>> {
  const epoch = lockEpoch();
  const owner = ownerEpoch();
  const given = ci(enc, "id");
  if (typeof given === "string") await settle(given);
  const account = await getLocal("account");
  if (!account?.userId) throw new UserError("sessionExpired", msg("errPleaseLogInAgain"));
  // The item, the account it is for and the token are one account's (auth checks `owner` once all are read).
  const { base, token } = await auth(owner);
  // Right before the request, with no await in between: a change a lock overtook is never sent.
  assertEpoch(epoch);
  guard?.();
  const answer = await saveCipher(base, token, { ...enc, encryptedFor: account.userId }, collectionIds).catch(async (e: unknown) => {
    if (!(e instanceof ApiError && e.status === 400 && /out of date/i.test(e.message))) throw e;
    // Fetch the newer copy, so the editor can show what it is overwriting and a second save carries its revision.
    await refreshAfter(sync(false));
    throw new UserError("conflict", msg("errThisItemWasChangedOn"));
  });
  changes++;
  const saved = asSent(enc, answer);
  await refreshAfter(
    commit(epoch, async (cache) => {
      if (cache) await setLocal("vault", { ...cache, ciphers: [...cache.ciphers.filter((c) => asObject(c)?.id !== saved.id), saved] });
      await coreCall({ op: "upsertCipher", cipher: saved }, () => assertEpoch(epoch));
      await dropRetyped([enc]); // remembers its key and type before a sync could send them otherwise
    }),
  );
  return saved;
}

/**
 * A save from the editor or the save bar. With the server out of reach, a personal item waits in the outbox and the
 * vault shows it at once. An item already waiting keeps waiting, behind its earlier save.
 */
export async function saveEncrypted(enc: Record<string, unknown>, guard?: () => void, collectionIds?: string[]): Promise<VaultList> {
  const epoch = lockEpoch();
  // A replay running now may be sending this very item: wait for it, never queue beside it.
  await replaying?.catch(() => undefined);
  const id = ci(enc, "id");
  let queued = (await getLocal("outbox"))?.some((q) => q.id === id) ?? false;
  if (queued) {
    guard?.();
    await queueSave(enc, epoch);
    void sync(false).catch(() => undefined);
  } else await putCipher(enc, guard, collectionIds).catch(async (e: unknown) => {
    if (!unreachable(e) || !canQueue(enc, collectionIds)) throw e;
    await queueSave(enc, epoch);
    queued = true;
  });
  return queued ? { ...(await list()), queued: true } : list();
}

/** Trash, restore, permanent delete and folder changes re-sync instead of patching the cache by hand. */
export async function thenSync(change: (base: string, token: string) => Promise<void>, epoch = lockEpoch()): Promise<VaultList> {
  const { base, token } = await auth();
  assertEpoch(epoch);
  await change(base, token);
  changes++;
  await refreshAfter(sync(true));
  return list();
}

async function changeTrash(given: string, change: typeof trashCipher, permission: "canDelete" | "canRestore") {
  const epoch = lockEpoch();
  const id = await requireWritable(given, permission);
  const result = await thenSync((b, t) => change(b, t, id), epoch);
  if (change === trashCipher || change === purgeCipher) void clearStaleNotices([id]);
  return result;
}
export const trash = (id: string) => changeTrash(id, trashCipher, "canDelete");
export const restore = (id: string) => changeTrash(id, restoreCipher, "canRestore");
export const purge = (id: string) => changeTrash(id, purgeCipher, "canDelete");
export async function archive(given: string, archived: boolean): Promise<VaultList> {
  const epoch = lockEpoch();
  const id = await requireWritable(given);
  return thenSync((b, t) => archiveCipher(b, t, id, archived), epoch);
}
export const deleteFolder = (id: string) => thenSync((b, t) => apiDeleteFolder(b, t, id));

export async function saveFolder(name: string, id?: string): Promise<VaultList> {
  const epoch = lockEpoch();
  // Folder names are encrypted with the user key, like a personal cipher name.
  const [enc] = await coreCall<string[]>({ op: "encryptText", values: [name] });
  if (!enc) throw new Error("folder name could not be encrypted");
  return thenSync((b, t) => apiSaveFolder(b, t, enc, id), epoch);
}

/** Records a user-gesture fill; page-load autofill prefers the login last used for the site. */
export async function markUsed(id: string): Promise<void> {
  // Best effort: a stamp that cannot be written must not turn a done fill into an error.
  await updatePrivate((d) => (d.lastUsed[id] = Date.now())).catch(() => undefined);
}

/** The full decrypted send (for the edit form). */
export const getSend = (id: string) => coreCall<Record<string, unknown>>({ op: "getSend", id });

// ---------- Attachments ----------
// Bodies travel base64 through the message hops like Send files (same size cap).

export async function downloadAttachment(cipherId: string, attachmentId: string): Promise<{ fileName: string; data: string }> {
  const epoch = lockEpoch();
  await requireReprompt(cipherId);
  const { base, token } = await auth();
  assertEpoch(epoch);
  const body = await apiDownloadAttachment(base, token, cipherId, attachmentId);
  return coreCall<{ fileName: string; data: string }>(
    { op: "decryptAttachment", cipherId, attachmentId, data: body.toBase64() },
    () => assertEpoch(epoch),
  );
}

export async function addAttachment(given: string, file: { name: string; data: string }): Promise<VaultList> {
  const epoch = lockEpoch();
  const cipherId = await requireWritable(given);
  const enc = await coreCall<{ key: string; fileName: string; data: string }>(
    { op: "encryptAttachment", cipherId, fileName: file.name, data: file.data },
    () => assertEpoch(epoch),
  );
  return thenSync((b, t) => apiAddAttachment(b, t, cipherId, { key: enc.key, fileName: enc.fileName }, Uint8Array.fromBase64(enc.data)), epoch);
}

export async function deleteAttachment(given: string, attachmentId: string): Promise<VaultList> {
  const epoch = lockEpoch();
  const cipherId = await requireWritable(given);
  return thenSync((b, t) => apiDeleteAttachment(b, t, cipherId, attachmentId), epoch);
}

// ---------- Send ----------

type Json = Record<string, unknown>;


export async function sendList(): Promise<SendList> {
  await ensureLoaded(); // the vault and its sends
  return coreCall<SendList>({ op: "listSends", base: await requireServer() });
}

/** After the server took a send change: the cache and the worker follow, best effort (see refreshAfter). */
function cacheSends(epoch: number, update: (sends: unknown[]) => unknown[], worker: CoreRequest): Promise<void> {
  changes++;
  return refreshAfter(
    commit(epoch, async (cache) => {
      if (cache) await setLocal("vault", { ...cache, sends: update(cache.sends ?? []) });
      await coreCall(worker, () => assertEpoch(epoch));
    }),
  );
}

async function editSend(conn: { base: string; token: string }, id: string, send: Json, epoch: number, previous: PreviousAccess): Promise<void> {
  const { removePassword } = previous;
  // Its access (password, emails) as the server has it now: a stale cache would send another authType and clear it.
  const current = await apiGetSend(conn.base, conn.token, id);
  if (sendAccessChanged(current, previous)) {
    if (ci(current, "id") === id) await coreCall({ op: "upsertSend", send: current }, () => assertEpoch(epoch));
    throw new UserError("invalid", msg("errSendAccessChanged"));
  }
  assertEpoch(epoch);
  // One worker op takes it and merges the edit: a sync landing in between can't put an older copy back.
  const enc = await coreCall<Json>({ op: "prepareSend", send, current, ...(removePassword ? { open: true } : {}) });
  assertEpoch(epoch);
  let saved = await updateSend(conn.base, conn.token, id, enc);
  const cache = (sent: Json) => cacheSends(epoch, (s) => s.map((x) => (asObject(x)?.id === sent.id ? sent : x)), { op: "upsertSend", send: sent });
  if (removePassword && ci(saved, "password")) {
    assertEpoch(epoch);
    const edited = saved;
    // The edit is saved: the cache takes it even when the removal is refused.
    saved = await apiRemoveSendPassword(conn.base, conn.token, id).catch(async (e: unknown) => {
      await cache(edited);
      throw e;
    });
  }
  await cache(saved);
}

async function createNewSend(conn: { base: string; token: string }, send: Json, file: { name: string; data: string } | undefined, epoch: number): Promise<string> {
  let saved: Json;
  if (file) {
    const enc = await coreCall<Json>({ op: "prepareSend", send: { ...send, type: 1, text: undefined, file: { fileName: file.name } } });
    const body = Uint8Array.fromBase64(await coreCall<string>({ op: "encryptSendFile", key: asString(enc.key), data: file.data }));
    assertEpoch(epoch);
    saved = await createFileSend(conn.base, conn.token, { ...enc, fileLength: body.length });
    const f = asObject(saved.file);
    const sendId = asString(saved.id);
    // Without its file the send is useless to a recipient: remove it again if the upload fails.
    await uploadSendFile(conn.base, conn.token, sendId, asString(f?.id), asString(f?.fileName), body).catch(async (e: unknown) => {
      await apiDeleteSend(conn.base, conn.token, sendId).catch(() => undefined);
      throw e;
    });
  } else {
    const enc = await coreCall<Json>({ op: "prepareSend", send: { ...send, type: 0 } });
    assertEpoch(epoch);
    saved = await createSend(conn.base, conn.token, enc);
  }
  await cacheSends(epoch, (s) => [...s, saved], { op: "upsertSend", send: saved });
  return asString(ci(saved, "id"));
}

/**
 * Creates a text send, or a file send when `file` is given (content base64); a send with an id is edited.
 * `removePassword` (an edit): the save drops the access password too, in the same PUT (authType 2), which the next
 * Vaultwarden applies; an older one (1.37.5 also answers with authType but ignores it on a write) keeps the password,
 * so its remove-password route follows. The edit goes first: a send being disabled is never open in between.
 */
export async function saveSend(send: Json, file?: { name: string; data: string }, previous: PreviousAccess = {}): Promise<SendList> {
  const epoch = lockEpoch();
  const conn = await auth();
  let createdId: string | undefined;
  if (typeof send.id === "string") await editSend(conn, send.id, send, epoch, previous);
  else createdId = await createNewSend(conn, send, file, epoch);
  return { ...await sendList(), createdId };
}

export async function deleteSend(id: string): Promise<SendList> {
  const epoch = lockEpoch();
  const { base, token } = await auth();
  assertEpoch(epoch);
  await apiDeleteSend(base, token, id);
  await cacheSends(epoch, (s) => s.filter((x) => asObject(x)?.id !== id), { op: "removeSend", id });
  return sendList();
}

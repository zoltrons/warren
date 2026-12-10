// Text encrypted with the user key for our own storage, padded first (like the official clients' padded data
// packer): a ciphertext's length then tells neither a password's or PIN's length nor how big a record is.
import type { HistoryEntry } from "../shared/messages.ts";
import { coreCall } from "./core.ts";
import { assertOwner, ownerEpoch } from "./lock.ts";
import { getLocal, removeLocal, setLocal } from "./store.ts";

/** Marks padded plaintext. Never part of a real value, so older unpadded values read back unchanged. */
const MARK = "\u0000";

/** `text` as JSON with every non-ASCII character escaped (so characters are bytes), padded to whole blocks. */
export function pad(text: string, block: number): string {
  const body = MARK + JSON.stringify(text).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return body.padEnd(Math.ceil(body.length / block) * block, " ");
}

/** The original text; a value written before padding comes back as it is. */
export function unpad(v: string): string {
  if (!v.startsWith(MARK)) return v;
  try {
    const x: unknown = JSON.parse(v.slice(1));
    return typeof x === "string" ? x : "";
  } catch {
    return "";
  }
}

/** Was this (decrypted) value written padded? */
export const isPadded = (v: string): boolean => v.startsWith(MARK);

export const seal = async (values: string[], block: number): Promise<string[]> =>
  coreCall<string[]>({ op: "encryptText", values: values.map((v) => pad(v, block)) });

/** Decrypts and unpads; a value that does not decrypt comes back empty, as with decryptText. */
export const unseal = async (values: string[]): Promise<string[]> => (await coreCall<string[]>({ op: "decryptText", values })).map(unpad);

/** Block sizes: a secret (PIN, generated value) fits one block; records grow a block at a time. */
export const BLOCK = { secret: 512, record: 1024, wordlist: 64 * 1024 } as const;

// ---------- Generator history: copied generator values, newest first ----------

const HISTORY_MAX = 100;

/** genHistory writes, one at a time: the new-password shortcut and a password change run outside the router's queue. */
let historyWrites: Promise<unknown> = Promise.resolve();
const historyWrite = (write: () => Promise<void>): Promise<null> => (historyWrites = historyWrites.catch(() => undefined).then(write)).then(() => null);

export async function generatorHistory(): Promise<HistoryEntry[]> {
  const h = (await getLocal("genHistory")) ?? [];
  const values = await unseal(h.map((e) => e.value));
  return h.map((e, i) => ({ date: e.date, value: values[i] ?? "" }));
}

export async function addGeneratorHistory(value: string): Promise<null> {
  // A logout meanwhile removed this account's history: its value must not come back after it.
  const owner = ownerEpoch();
  const [enc] = await seal([value], BLOCK.secret);
  if (!enc) throw new Error("generator history could not be encrypted");
  return historyWrite(async () => {
    const before = (await getLocal("genHistory")) ?? [];
    assertOwner(owner);
    await setLocal("genHistory", [{ date: Date.now(), value: enc }, ...before].slice(0, HISTORY_MAX));
  });
}

export const clearGeneratorHistory = () => historyWrite(() => removeLocal("genHistory"));

async function resealHistory(): Promise<void> {
  const owner = ownerEpoch(); // as in addGeneratorHistory: never back after a logout removed it
  const history = (await getLocal("genHistory")) ?? [];
  if (!history.length) return;
  const raw = await coreCall<string[]>({ op: "decryptText", values: history.map((e) => e.value) });
  const old = history.flatMap((e, i) => {
    const plain = raw[i];
    return plain && !isPadded(plain) ? [{ cipher: e.value, plain }] : [];
  });
  if (!old.length) return;
  const fresh = await seal(old.map((o) => o.plain), BLOCK.secret);
  const swap = new Map(old.flatMap((o, i) => (fresh[i] ? [[o.cipher, fresh[i]]] : [])));
  await historyWrite(async () => {
    const now = (await getLocal("genHistory")) ?? [];
    assertOwner(owner);
    await setLocal("genHistory", now.map((e) => ({ ...e, value: swap.get(e.value) ?? e.value })));
  });
}

async function resealValue(cipher: string | undefined, block: number): Promise<string | undefined> {
  if (!cipher) return undefined;
  const [raw] = await coreCall<string[]>({ op: "decryptText", values: [cipher] });
  if (!raw || isPadded(raw)) return undefined;
  const [fresh] = await seal([raw], block);
  return fresh;
}

/**
 * After an unlock: values written before padding existed are padded once, so old ciphertexts stop telling
 * lengths. Each store is re-read before writing and only entries still unchanged are replaced, so a value
 * written meanwhile is never lost.
 */
export async function resealLegacy(): Promise<void> {
  await resealHistory();
  const alias = await getLocal("aliasSettings");
  const freshAlias = await resealValue(alias, BLOCK.record);
  if (freshAlias && (await getLocal("aliasSettings")) === alias) await setLocal("aliasSettings", freshAlias);
  const pin = (await getLocal("account"))?.protectedPin;
  const freshPin = await resealValue(pin, BLOCK.secret);
  if (!freshPin) return;
  const account = await getLocal("account");
  if (account && account.protectedPin === pin) await setLocal("account", { ...account, protectedPin: freshPin });
}

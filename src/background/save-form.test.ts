// Card and identity save prompts: duplicate cards/identities are skipped in one IPC; new ones queue a session save.
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const session: Record<string, unknown> = {};
const area = (data: Record<string, unknown>) => ({
  get: async (k: string | null) => (k === null ? { ...data } : { [k]: data[k] }),
  set: async (v: Record<string, unknown>) => void Object.assign(data, structuredClone(v)),
  remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete data[k]; },
});

const savedKeys = new Set<string>();
const noop = async () => undefined;

(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  storage: { session: area(session), local: area({ settings: { savePrompt: true } }) },
  alarms: { create: noop, clear: noop },
  offscreen: { hasDocument: async () => true },
  runtime: {
    sendMessage: async (msg: { req?: { op: string; kind?: string; key?: string } }) => {
      const op = msg.req?.op;
      if (op === "vaultLoaded") return { ok: true, value: true };
      if (op === "formExists") return { ok: true, value: savedKeys.has(`${msg.req?.kind}:${msg.req?.key}`) };
      return { ok: true, value: null };
    },
  },
};
session.session = { unlocked: true };

const { cardSubmitted, formBarInfo, identitySubmitted } = await import("./save-form.ts");

test("new card queues save bar and skips already-saved card numbers", async () => {
  let shown = 0;
  const show = async () => { shown++; };
  const card = { cardholderName: "Ada", number: "4111111111111111", expMonth: "12", expYear: "2030", code: "123" };
  await cardSubmitted(7, "https://shop.test/pay", card, show);
  assert.equal(shown, 1);
  const saved = session["save:7"] as { kind: "card"; url: string; token: string; expiresAt: number; card: typeof card; brand: string; label: string };
  assert.equal(saved.kind, "card");
  assert.deepEqual(formBarInfo(saved), { kind: "card", host: "shop.test", label: "Visa •••• 1111" });

  savedKeys.add("card:4111111111111111");
  await cardSubmitted(7, "https://shop.test/pay", card, show);
  assert.equal(shown, 1);
});

test("new identity queues save bar and skips already-saved address", async () => {
  let shown = 0;
  const show = async () => { shown++; };
  const ident = {
    firstName: "Ada", lastName: "Lovelace", email: "ada@example.com", phone: "555", company: "",
    address1: "12 Main St", address2: "", city: "London", state: "", postalCode: "SW1A", country: "UK",
  };
  await identitySubmitted(8, "https://shop.test/addr", ident, show);
  assert.equal(shown, 1);
  const saved = session["save:8"] as { kind: "identity"; url: string; token: string; expiresAt: number; identity: typeof ident; label: string; sub: string };
  assert.deepEqual(formBarInfo(saved), { kind: "identity", host: "shop.test", label: "Ada Lovelace", sub: "12 Main St, London, SW1A" });

  savedKeys.add("identity:ada|lovelace|12 main st||sw1a");
  await identitySubmitted(8, "https://shop.test/addr", ident, show);
  assert.equal(shown, 1);
});

test("a login still waiting in the tab keeps its prompt; an expired one gives way", async () => {
  let shown = 0;
  const show = async () => { shown++; };
  const card = { cardholderName: "Ada", number: "5555555555554444", expMonth: "12", expYear: "2030", code: "123" };
  const login = { kind: "add", generated: true, url: "https://shop.test/signup", username: "ada", password: "made-up", token: "t", expiresAt: Date.now() + 60_000 };
  session["save:9"] = login;
  await cardSubmitted(9, "https://shop.test/pay", card, show);
  assert.deepEqual([shown, session["save:9"]], [0, login]);
  session["save:9"] = { ...login, expiresAt: Date.now() - 1 };
  await cardSubmitted(9, "https://shop.test/pay", card, show);
  assert.equal(shown, 1);
  assert.equal((session["save:9"] as { kind: string }).kind, "card");
});

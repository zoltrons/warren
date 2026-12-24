// Logins a page matches only through what the server sends unsigned (a regular-expression match type, equivalent
// domains; SECURITY.md 10a): offered, never filled without the user having seen that they are another site's.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
import { type MenuData, parseFrameRequest } from "../shared/messages.ts";
import { i18n } from "./i18n-stub.test.ts";

const area = (data: Record<string, unknown>) => ({
  get: async (key: string | null) => (key === null ? { ...data } : { [key]: data[key] }),
  set: async (values: Record<string, unknown>) => void Object.assign(data, structuredClone(values)),
  remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete data[k]; },
});
const session: Record<string, unknown> = { session: { unlocked: true } };
const noop = async () => undefined;
const tab = { id: 1, url: "https://shop.test/login", active: true };
const login = { type: 1, name: "Shop", sub: "ada", uris: ["https://bank.test/login"], favorite: false, readOnly: false, hasTotp: false };
let matched: object[] = [];
const ops: string[] = [];
const field = (fieldId: number, type: string) => ({ fieldId, formId: 1, type, htmlName: type === "password" ? "password" : "username", dataAttributes: {}, blockPath: [1] });
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  storage: { session: area(session), local: area({ account: { email: "a@b.test" } }) },
  alarms: { create: noop, clear: noop },
  offscreen: { hasDocument: async () => true },
  tabs: { get: async () => tab, query: async () => [tab], sendMessage: noop },
  runtime: {
    id: "warren",
    sendMessage: async ({ req }: { req: { op: string } }) => {
      ops.push(req.op);
      const answers: Record<string, unknown> = {
        vaultLoaded: true, matchUri: matched, cipherSummary: { ...login, id: "x" }, fillData: { username: "ada", password: "pw" }, customFieldValues: [],
        checkLookalike: { kind: "punycode" }, listVault: { items: [] },
      };
      return { ok: true, value: answers[req.op] ?? null };
    },
  },
  scripting: {
    executeScript: async ({ args }: { args: [string] }) => [{
      frameId: 0, documentId: "d",
      result: { value: args[0] === "collect" ? { origin: "https://shop.test", forms: [{ formId: 1 }], fields: [field(1, "text"), field(2, "password")], buttons: [] } : { filled: true } },
    }],
  },
};
const { fillShownTab, pageMatches } = await import("./autofill.ts");
const { handleFrame } = await import("./inline.ts");

const flagged = [{ regexOnly: true }, { equivOnly: true }];

test("popup and context menu: such a login takes Fill anyway, a direct match does not", async () => {
  for (const flag of flagged) {
    matched = [{ ...login, id: "x", ...flag }];
    assert.deepEqual(await fillShownTab("x", 1, "https://shop.test"), { filled: false, reason: "noMatch" });
    assert.equal((await fillShownTab("x", 1, "https://shop.test", true)).filled, true);
  }
  matched = [{ ...login, id: "x" }];
  assert.equal((await fillShownTab("x", 1, "https://shop.test")).filled, true);
});

test("such a login never mutes the lookalike warning", async () => {
  for (const flag of flagged) {
    matched = [{ ...login, id: "x", ...flag }];
    assert.deepEqual((await pageMatches()).lookalike, { kind: "punycode" });
  }
  matched = [{ ...login, id: "x" }];
  assert.equal((await pageMatches()).lookalike, undefined);
});

test("inline menu: a regular-expression match is not listed, an equivalent-domain one names the site it was saved for", async () => {
  matched = [{ ...login, id: "r", regexOnly: true }, { ...login, id: "e", equivOnly: true }, { ...login, id: "d" }];
  session["inline:1"] = { frameId: 0, fieldId: 1, formId: 1, url: tab.url, kind: "login", nonce: "n", signup: false };
  const { items } = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "n" }), 1)) as MenuData;
  const shown = { type: 1, name: "Shop", sub: "ada" };
  assert.deepEqual(items, [{ id: "e", ...shown, site: "bank.test" }, { id: "d", ...shown }]);
});

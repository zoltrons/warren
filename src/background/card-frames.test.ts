// Cross-origin split payment iframes: HTTPS frames receive cc-* card fields only (never custom fields); HTTP cross-origin frames are refused.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const pslJson = readFileSync(new URL("../../dist/psl.json", import.meta.url), "utf8");

const executed: { docId: string; origin: string; ops: { fieldId: number; value: string }[] }[] = [];
const frames = [
  { frameId: 0, documentId: "top", origin: "https://shop.test", field: { fieldId: 1, formId: 1, type: "text", autocompleteType: "cc-name", dataAttributes: {}, blockPath: [1] } },
  { frameId: 1, documentId: "stripe", origin: "https://js.stripe.com", field: { fieldId: 2, formId: 1, type: "text", autocompleteType: "cc-number", htmlName: "secretCustom", dataAttributes: {}, blockPath: [1] } },
  { frameId: 2, documentId: "insecure", origin: "http://evil.test", field: { fieldId: 3, formId: 1, type: "text", autocompleteType: "cc-csc", dataAttributes: {}, blockPath: [1] } },
];
let customCollect: (() => unknown[]) | undefined;

const noop = async () => undefined;
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  runtime: { getURL: (p: string) => `test-card-frames:${p}` },
  storage: { session: { get: async () => ({}), set: noop, remove: noop }, local: { get: async () => ({}), set: noop, remove: noop } },
  alarms: { create: noop, clear: noop },
  offscreen: { hasDocument: async () => false },
  scripting: {
    executeScript: async ({ target, args }: { target: { documentIds?: string[] }; args: [string, Record<string, unknown>] }) => {
      const [name, arg] = args;
      if (name === "collect" && customCollect) return customCollect();
      if (name === "frameOrigin") return frames.map((f) => ({ frameId: f.frameId, documentId: f.documentId, result: { value: f.origin } }));
      const docId = target.documentIds?.[0];
      const f = frames.find((x) => x.documentId === docId);
      if (!f) return [];
      if (name === "collect") {
        if (arg.origin !== f.origin) return [{ frameId: f.frameId, documentId: f.documentId, result: { value: { filled: false, reason: "origin" } } }];
        return [{ frameId: f.frameId, documentId: f.documentId, result: { value: { origin: f.origin, forms: [{ formId: 1 }], fields: [f.field], buttons: [] } } }];
      }
      if (name === "execute") {
        executed.push({ docId: f.documentId, origin: String(arg.origin), ops: arg.ops as { fieldId: number; value: string }[] });
        return [{ frameId: f.frameId, documentId: f.documentId, result: { value: { filled: true } } }];
      }
      return [];
    },
  },
};

const { fillInFrames } = await import("./engine.ts");
const { lockEpoch } = await import("./lock.ts");

test("cross-origin split card fill writes HTTPS card frames with cc-* only and skips HTTP cross-origin frames", async () => {
  executed.length = 0;
  const results = await fillInFrames(1, { allFrames: true }, {
    mode: "form",
    origin: "https://shop.test",
    crossOriginCard: true,
    values: { "cc-name": "Ada Lovelace", "cc-number": "4111111111111111", "cc-csc": "123", email: "ada@example.com" },
    customFields: [{ name: "secretCustom", value: "LEAK" }],
    epoch: lockEpoch(),
  });
  assert.equal(results.filter((r) => r.result.filled).length, 2);
  assert.deepEqual(executed.map((e) => e.docId), ["top", "stripe"]);
  assert.equal(executed[1]?.origin, "https://js.stripe.com");
  assert.deepEqual(executed[1]?.ops.map(({ fieldId, value }) => ({ fieldId, value })), [{ fieldId: 2, value: "4111111111111111" }]);
});

test("inline card fill opened inside a third-party iframe still withholds customFields from that iframe", async () => {
  executed.length = 0;
  await fillInFrames(1, { allFrames: true }, {
    mode: "form",
    origin: "https://js.stripe.com",
    topOrigin: "https://shop.test",
    crossOriginCard: true,
    values: { "cc-name": "Ada Lovelace", "cc-number": "4111111111111111" },
    customFields: [{ name: "secretCustom", value: "LEAK" }],
    epoch: lockEpoch(),
  });
  const stripe = executed.find((e) => e.docId === "stripe");
  assert.ok(stripe);
  assert.deepEqual(stripe.ops.map(({ fieldId, value }) => ({ fieldId, value })), [{ fieldId: 2, value: "4111111111111111" }]);
});

test("cross-origin card fill aborts when frame 0 navigated to another HTTPS origin", async () => {
  executed.length = 0;
  frames[0]!.origin = "https://evil.test";
  try {
    const res = await fillInFrames(1, { allFrames: true }, {
      mode: "form",
      origin: "https://shop.test",
      crossOriginCard: true,
      values: { "cc-name": "Ada", "cc-number": "4111111111111111" },
      epoch: lockEpoch(),
    });
    assert.equal(res.length, 0);
    assert.equal(executed.length, 0);
  } finally {
    frames[0]!.origin = "https://shop.test";
  }
});

test("page-load login autofill blocks a cross-site form action (including .co.uk via PSL) without being blocked by an unrelated newsletter form", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(pslJson)) as unknown as typeof fetch;
  const loginFields = [
    { fieldId: 1, formId: 1, type: "text", htmlName: "username", dataAttributes: {}, blockPath: [1] },
    { fieldId: 2, formId: 1, type: "password", htmlName: "password", dataAttributes: {}, blockPath: [1] },
  ];
  try {
    // Login form on bank.co.uk posts to evil.co.uk -> refused via real PSL.
    executed.length = 0;
    customCollect = () => [{
      frameId: 0, documentId: "top",
      result: { value: { origin: "https://bank.co.uk", forms: [{ formId: 1, action: "https://evil.co.uk/steal" }], fields: loginFields, buttons: [] } },
    }];
    const blocked = await fillInFrames(1, { frameIds: [0] }, {
      mode: "login", origin: "https://bank.co.uk", username: "ada", password: "pw", onlyEmpty: true, epoch: lockEpoch(),
    });
    assert.equal(blocked[0]?.result.filled, false);
    assert.equal(executed.length, 0);

    // Unrelated form 2 posts to Mailchimp; login form 1 is same-site -> allowed.
    customCollect = () => [{
      frameId: 0, documentId: "top",
      result: {
        value: {
          origin: "https://bank.co.uk",
          forms: [{ formId: 1, action: "/login" }, { formId: 2, action: "https://mailchimp.example/sub" }],
          fields: loginFields,
          buttons: [],
        },
      },
    }];
    const ok = await fillInFrames(1, { frameIds: [0] }, {
      mode: "login", origin: "https://bank.co.uk", username: "ada", password: "pw", onlyEmpty: true, epoch: lockEpoch(),
    });
    assert.equal(ok[0]?.result.filled, true);
    assert.equal(executed.length, 1);
  } finally {
    customCollect = undefined;
    globalThis.fetch = realFetch;
  }
});

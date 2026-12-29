// Guided password change: host pinning, single-form/frame targeting, foreign-action protection,
// website password constraints (preserving org policy), dynamic triggers, and duplicate prevention.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "./i18n-stub.test.ts";

const session: Record<string, unknown> = {};
const local: Record<string, unknown> = {};
const area = (data: Record<string, unknown>) => ({
  get: async (key: string | null) => (key === null ? { ...data } : { [key]: data[key] }),
  set: async (values: Record<string, unknown>) => void Object.assign(data, structuredClone(values)),
  remove: async (keys: string | string[]) => {
    for (const k of [keys].flat()) delete data[k];
  },
});

const noop = async () => undefined;
let offscreen = true;
const coreCalls: { op: string; options?: Record<string, unknown>; id?: string }[] = [];
const executeCalls: { documentIds?: string[]; arg: { origin: string; ops: { fieldId: number; value: string }[]; onlyEmpty?: boolean; allEmpty?: boolean } }[] = [];
let collectHandler: (origin: string) => Promise<{ frameId: number; documentId: string; result: { value: unknown } }[]> = async () => [];
let formUsernameResult = "";
let executeResult: { filled: boolean; reason?: string } = { filled: true };
let genSeq = 0;
let summaryUser = "ada";
const createdTabs: { id: number; url: string }[] = [];
let nextTabId = 100;
let probeHandler: ((url: string) => Promise<Response>) | undefined;

(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  alarms: { create: noop, clear: noop },
  storage: { session: area(session), local: area(local) },
  tabs: {
    sendMessage: noop,
    create: async ({ url }: { url: string }) => {
      const tab = { id: ++nextTabId, url };
      createdTabs.push(tab);
      return tab;
    },
  },
  offscreen: {
    Reason: { WORKERS: "WORKERS", CLIPBOARD: "CLIPBOARD" },
    hasDocument: async () => offscreen,
    createDocument: async () => void (offscreen = true),
    closeDocument: async () => void (offscreen = false),
  },
  runtime: {
    id: "warren",
    getURL: (p: string) => `chrome-extension://warren/${p}`,
    sendMessage: async ({ req }: { req: { op: string; options?: Record<string, unknown>; id?: string; values?: string[] } }) => {
      coreCalls.push(req);
      if (req.op === "vaultLoaded") return { ok: true, value: true };
      if (req.op === "cipherSummary") return { ok: true, value: { id: req.id, type: 1, name: "Example", sub: summaryUser, uris: ["https://example.com"] } };
      if (req.op === "getCipher") return { ok: true, value: { id: req.id, login: { password: "old-password" } } };
      if (req.op === "generate") return { ok: true, value: `FreshPass-${++genSeq}` };
      if (req.op === "encryptText") return { ok: true, value: (req.values ?? []).map((_, i) => `2.enc${i}|iv|mac`) };
      return { ok: true, value: null };
    },
  },
  scripting: {
    executeScript: async ({ target, args }: { target: { documentIds?: string[] }; args: [string, unknown] }) => {
      const [name, arg] = args;
      if (name === "collect") return collectHandler((arg as { origin: string }).origin);
      if (name === "readFormUsername") return [{ frameId: 0, documentId: target.documentIds?.[0] ?? "doc-0", result: { value: formUsernameResult } }];
      executeCalls.push({ documentIds: target.documentIds, arg: arg as typeof executeCalls[number]["arg"] });
      return [{ frameId: 0, documentId: target.documentIds?.[0] ?? "doc-0", result: { value: executeResult } }];
    },
  },
};

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: string | URL) => {
  const href = String(u);
  if (href.endsWith("psl.json")) return new Response(JSON.stringify(["com", "test"]));
  if (probeHandler) return probeHandler(href);
  return realFetch(u);
}) as typeof fetch;

const { accountMatchesForm, continuePasswordChange, continuePasswordChangeFromPage, pendingFor, probeChangePasswordUrl, startPasswordChange } = await import("./change-password.ts");

const start = (tabId: number, at = Date.now(), host = "example.com", https = true) => {
  session[`change:${tabId}`] = { itemId: "item-1", host, https, at };
};

const resetRun = () => {
  session.session = { unlocked: true };
  offscreen = true;
  coreCalls.length = 0;
  executeCalls.length = 0;
  createdTabs.length = 0;
  executeResult = { filled: true };
  formUsernameResult = "";
  summaryUser = "ada";
  probeHandler = undefined;
  genSeq = 0;
  delete local.genHistory;
  delete local.orgPolicy;
  delete local.settings;
};

const field = (fieldId: number, extra: Record<string, unknown>) => ({
  fieldId, formId: 1, type: "password", dataAttributes: {}, blockPath: [1], ...extra,
});

const changePage = (extraForm: Record<string, unknown> = {}, extraFields: Record<string, unknown>[] = []) => ({
  origin: "https://example.com",
  forms: [{ formId: 1, action: "/settings/password", ...extraForm }],
  fields: [
    field(1, { htmlName: "cur", autocompleteType: "current-password" }),
    field(2, { htmlName: "new", autocompleteType: "new-password" }),
    field(3, { htmlName: "rep", autocompleteType: "new-password" }),
    ...extraFields,
  ],
  buttons: [],
});

test("the login's own https host gets the change", async () => {
  start(1);
  assert.deepEqual((await pendingFor(1, new URL("https://example.com/settings/password")))?.itemId, "item-1");
});

test("an http page never gets an https login's password", async () => {
  start(2);
  assert.equal(await pendingFor(2, new URL("http://example.com/settings/password")), undefined);
});

test("after landing on one host, a sibling subdomain gets nothing", async () => {
  start(3);
  assert.ok(await pendingFor(3, new URL("https://accounts.example.com/change")), "the first page of the site pins the host");
  assert.equal(await pendingFor(3, new URL("https://blog.example.com/post")), undefined);
  assert.ok(await pendingFor(3, new URL("https://example.com/password")), "the login's own host still counts");
});

test("a redirect that first leaves the site, or lands in clear text, leaves only the login's own host", async () => {
  for (const [tab, first] of [[4, "https://evil.test/example.com"], [6, "http://accounts.example.com/change"]] as const) {
    start(tab);
    assert.equal(await pendingFor(tab, new URL(first)), undefined);
    assert.equal(await pendingFor(tab, new URL("https://blog.example.com/post")), undefined, "a subdomain reached from there");
    assert.ok(await pendingFor(tab, new URL("https://example.com/password")));
  }
});

test("an expired change is forgotten", async () => {
  start(5, Date.now() - 11 * 60_000);
  assert.equal(await pendingFor(5, new URL("https://example.com/settings/password")), undefined);
  assert.equal(session["change:5"], undefined);
});

test("single-form and single-frame targeting: fills only the change form's document and skips ambiguous frames", async () => {
  resetRun();
  start(10);
  // Top frame has a login form; same-origin iframe has the change-password form beside a separate login form.
  collectHandler = async () => [
    {
      frameId: 0,
      documentId: "doc-top",
      result: { value: { origin: "https://example.com", forms: [{ formId: 1 }], fields: [field(90, { autocompleteType: "current-password" })], buttons: [] } },
    },
    {
      frameId: 4,
      documentId: "doc-frame",
      result: {
        value: {
          origin: "https://example.com",
          forms: [{ formId: 1, action: "/login" }, { formId: 2, action: "/change" }],
          fields: [
            field(10, { formId: 1, autocompleteType: "current-password" }),
            field(20, { formId: 2, autocompleteType: "current-password" }),
            field(21, { formId: 2, autocompleteType: "new-password" }),
            field(22, { formId: 2, autocompleteType: "new-password" }),
          ],
          buttons: [],
        },
      },
    },
  ];
  assert.equal(await continuePasswordChange(10, { id: 10, url: "https://example.com/settings" } as chrome.tabs.Tab), true);
  assert.equal(executeCalls.length, 2);
  assert.deepEqual(executeCalls[0]?.documentIds, ["doc-frame"]);
  assert.deepEqual(executeCalls[0]?.arg.ops, [{ fieldId: 21, value: "FreshPass-1" }, { fieldId: 22, value: "FreshPass-1" }]);
  assert.deepEqual([executeCalls[0]?.arg.onlyEmpty, executeCalls[0]?.arg.allEmpty], [true, true]);
  assert.deepEqual(executeCalls[1]?.documentIds, ["doc-frame"]);
  assert.deepEqual(executeCalls[1]?.arg.ops, [{ fieldId: 20, value: "old-password" }]);
  assert.equal(executeCalls[1]?.arg.onlyEmpty, true);
  assert.equal(session["change:10"], undefined);

  // Two frames both carrying change forms: ambiguous, nothing generated or filled.
  resetRun();
  start(11);
  collectHandler = async () => [
    { frameId: 0, documentId: "doc-a", result: { value: changePage() } },
    { frameId: 2, documentId: "doc-b", result: { value: changePage() } },
  ];
  assert.equal(await continuePasswordChange(11, { id: 11, url: "https://example.com/settings" } as chrome.tabs.Tab), false);
  assert.equal(executeCalls.length, 0);
  assert.equal(coreCalls.some((c) => c.op === "generate" || c.op === "getCipher"), false);
  assert.ok(session["change:11"]);
});

test("foreign form-action protection: refuses cross-site, downgraded, formaction, and truncated forms; allows same-site", async () => {
  const cases = [
    { label: "cross-site action", page: changePage({ action: "https://evil.test/steal" }) },
    { label: "https to http downgrade", page: changePage({ action: "http://example.com/change" }) },
    { label: "foreign button formaction", page: changePage({ action: "/ok", targets: ["/ok", "https://evil.test/steal"] }) },
    { label: "truncated form missing from forms[]", page: { ...changePage(), forms: [] } },
  ];
  for (const c of cases) {
    resetRun();
    start(12);
    collectHandler = async () => [{ frameId: 0, documentId: "doc-0", result: { value: c.page } }];
    assert.equal(await continuePasswordChange(12, { id: 12, url: "https://example.com/settings" } as chrome.tabs.Tab), false, c.label);
    assert.equal(executeCalls.length, 0, c.label);
    assert.equal(coreCalls.some((op) => op.op === "generate" || op.op === "getCipher"), false, c.label);
  }
  // Control: same-site subdomain action passes.
  resetRun();
  start(13);
  collectHandler = async () => [{ frameId: 0, documentId: "doc-0", result: { value: changePage({ action: "https://accounts.example.com/change" }) } }];
  assert.equal(await continuePasswordChange(13, { id: 13, url: "https://example.com/settings" } as chrome.tabs.Tab), true);
  assert.equal(executeCalls.length, 2);
});

test("website-aware password generation applies form rules while preserving organization policy", async () => {
  resetRun();
  start(14);
  const constrained = {
    origin: "https://example.com",
    forms: [{ formId: 1, action: "/change" }],
    fields: [
      field(1, { htmlName: "cur", autocompleteType: "current-password", maxLength: 8 }),
      field(2, { htmlName: "new", autocompleteType: "new-password", minLength: 10, maxLength: 16, passwordRules: "required: digit; allowed: lower; max-consecutive: 2" }),
      field(3, { htmlName: "rep", autocompleteType: "new-password", maxLength: 16 }),
    ],
    buttons: [],
  };
  collectHandler = async () => [{ frameId: 0, documentId: "doc-0", result: { value: constrained } }];
  assert.equal(await continuePasswordChange(14, { id: 14, url: "https://example.com/settings" } as chrome.tabs.Tab), true);
  const gen = coreCalls.find((c) => c.op === "generate")?.options;
  assert.equal(gen?.length, 16);
  assert.equal(gen?.maxConsecutive, 2);
  assert.equal(Array.isArray(gen?.sets) && gen.sets.length, 2);

  // Organization policy outranks the site's tighter maxlength and custom sets.
  resetRun();
  local.orgPolicy = { generator: { minLength: 22, useSpecial: true } };
  start(15);
  assert.equal(await continuePasswordChange(15, { id: 15, url: "https://example.com/settings" } as chrome.tabs.Tab), true);
  const orgGen = coreCalls.find((c) => c.op === "generate")?.options;
  assert.equal(orgGen?.length, 22);
  assert.equal(orgGen?.special, true);
  assert.equal(orgGen?.sets, undefined);
});

test("dynamic password-form detection works with autofillOnPageLoad off and rejects prerendered or cross-origin frames", async () => {
  resetRun();
  local.settings = { autofillOnPageLoad: false };
  start(16);
  collectHandler = async () => [{ frameId: 0, documentId: "doc-0", result: { value: changePage() } }];

  const prerender = { tab: { id: 16, url: "https://example.com/settings" }, frameId: 0, url: "https://example.com/settings", documentLifecycle: "prerender" } as chrome.runtime.MessageSender;
  assert.equal(await continuePasswordChangeFromPage(prerender), false);

  const foreignFrame = { tab: { id: 16, url: "https://example.com/settings" }, frameId: 3, url: "https://other.test/embed" } as chrome.runtime.MessageSender;
  assert.equal(await continuePasswordChangeFromPage(foreignFrame), false);

  const active = { tab: { id: 16, url: "https://example.com/settings" }, frameId: 0, url: "https://example.com/settings", documentLifecycle: "active" } as chrome.runtime.MessageSender;
  assert.equal(await continuePasswordChangeFromPage(active), true);
  assert.equal(executeCalls.length, 2);
});

test("duplicate-attempt prevention: concurrent triggers generate and fill once; SPA race retries once; non-empty fields are never overwritten", async () => {
  resetRun();
  start(17);
  let release!: () => void;
  let collects = 0;
  collectHandler = async () => {
    collects++;
    await new Promise<void>((r) => (release = r));
    return [{ frameId: 0, documentId: "doc-0", result: { value: changePage() } }];
  };
  const tab = { id: 17, url: "https://example.com/settings" } as chrome.tabs.Tab;
  const sender = { tab, frameId: 0, url: "https://example.com/settings" } as chrome.runtime.MessageSender;
  const p1 = continuePasswordChange(17, tab);
  for (let i = 0; i < 100 && collects === 0; i++) await new Promise((r) => setTimeout(r, 2));
  const p2 = continuePasswordChangeFromPage(sender);
  release();
  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  assert.equal(collects, 1, "overlapping trigger did not re-collect after first succeeded");
  assert.equal(coreCalls.filter((c) => c.op === "generate").length, 1);
  assert.equal(executeCalls.length, 2);
  assert.equal((local.genHistory as unknown[]).length, 1);

  // SPA race: first attempt sees empty shell; second arrives mid-flight as form mounts -> single coalesced retry fills it.
  resetRun();
  start(18);
  collects = 0;
  collectHandler = async () => {
    collects++;
    if (collects === 1) {
      await new Promise<void>((r) => (release = r));
      return [{ frameId: 0, documentId: "doc-0", result: { value: { origin: "https://example.com", forms: [], fields: [], buttons: [] } } }];
    }
    return [{ frameId: 0, documentId: "doc-0", result: { value: changePage() } }];
  };
  const spaTab = { id: 18, url: "https://example.com/settings" } as chrome.tabs.Tab;
  const spa1 = continuePasswordChange(18, spaTab);
  for (let i = 0; i < 100 && collects === 0; i++) await new Promise((r) => setTimeout(r, 2));
  const spa2 = continuePasswordChangeFromPage({ tab: spaTab, frameId: 0, url: "https://example.com/settings" } as chrome.runtime.MessageSender);
  release();
  assert.deepEqual(await Promise.all([spa1, spa2]), [true, true]);
  assert.equal(collects, 2);
  assert.equal(coreCalls.filter((c) => c.op === "generate").length, 1);

  // User already typed a value (allEmpty aborted executeFill): keeps change pending, adds no history, reads no current password.
  resetRun();
  start(19);
  executeResult = { filled: false, reason: "noFields" };
  collectHandler = async () => [{ frameId: 0, documentId: "doc-0", result: { value: changePage() } }];
  assert.equal(await continuePasswordChange(19, { id: 19, url: "https://example.com/settings" } as chrome.tabs.Tab), false);
  assert.ok(session["change:19"]);
  assert.equal(local.genHistory, undefined);
  assert.equal(coreCalls.some((c) => c.op === "getCipher"), false);
});

const fakeResponse = (opts: { status?: number; url: string; redirected?: boolean; body?: string; contentType?: string }): Response => {
  const res = new Response(opts.body ?? "", {
    status: opts.status ?? 200,
    headers: { "content-type": opts.contentType ?? "text/html; charset=utf-8" },
  });
  Object.defineProperty(res, "url", { value: opts.url });
  Object.defineProperty(res, "redirected", { value: opts.redirected ?? false });
  return res;
};

test("change-password URL probing: detects unsupported 404s, soft-404s, SPA shells, and unsafe redirects; falls back to homepage without arming guided change", async () => {
  const site = new URL("https://example.com");

  resetRun();
  probeHandler = async () => fakeResponse({ status: 200, url: "https://example.com/settings/password", redirected: true });
  assert.equal(await probeChangePasswordUrl(site), true, "redirect to settings page");
  await startPasswordChange("item-1");
  assert.equal(createdTabs.at(-1)?.url, "https://example.com/.well-known/change-password");
  assert.ok(session[`change:${createdTabs.at(-1)!.id}`], "guided change armed when supported");

  resetRun();
  probeHandler = async () => fakeResponse({ status: 404, url: "https://example.com/.well-known/change-password" });
  assert.equal(await probeChangePasswordUrl(site), false, "explicit 404");
  await startPasswordChange("item-1");
  assert.equal(createdTabs.at(-1)?.url, "https://example.com");
  assert.equal(session[`change:${createdTabs.at(-1)!.id}`], undefined, "guided change cancelled on homepage fallback");

  probeHandler = async () => fakeResponse({ status: 200, url: "https://example.com/.well-known/change-password", body: "<title>404 Not Found</title>" });
  assert.equal(await probeChangePasswordUrl(site), false, "soft 404");

  probeHandler = async (u) => fakeResponse({ status: 200, url: u, body: "<title>My App</title><div id=root></div>" });
  assert.equal(await probeChangePasswordUrl(site), false, "catch-all SPA shell matches random probe");

  probeHandler = async () => fakeResponse({ status: 200, url: "https://example.com/.well-known/change-password", body: '<form><input type="password" autocomplete="new-password"></form>' });
  assert.equal(await probeChangePasswordUrl(site), true, "direct change form on 200");

  probeHandler = async () => fakeResponse({ status: 200, url: "https://example.com/.well-known/change-password", body: '<meta http-equiv="refresh" content="0;url=/settings">' });
  assert.equal(await probeChangePasswordUrl(site), true, "meta refresh on 200");

  probeHandler = async () => fakeResponse({ status: 200, url: "https://evil.test/steal", redirected: true });
  assert.equal(await probeChangePasswordUrl(site), false, "off-site redirect");

  probeHandler = async () => fakeResponse({ status: 200, url: "http://example.com/settings/password", redirected: true });
  assert.equal(await probeChangePasswordUrl(site), false, "https to http downgrade redirect");

  probeHandler = async () => fakeResponse({ status: 200, url: "https://example.com/", redirected: true });
  assert.equal(await probeChangePasswordUrl(site), false, "redirect to bare root");

  probeHandler = async () => fakeResponse({ status: 200, url: "https://example.com/404", redirected: true });
  assert.equal(await probeChangePasswordUrl(site), false, "redirect to /404");

  probeHandler = async () => fakeResponse({ status: 200, url: "https://example.com/.well-known/change-password", body: '{"error":"not found"}', contentType: "application/json" });
  assert.equal(await probeChangePasswordUrl(site), false, "non-HTML 200 response");

  probeHandler = async () => fakeResponse({ status: 401, url: "https://example.com/.well-known/change-password" });
  assert.equal(await probeChangePasswordUrl(site), true, "cookie-gated 401 keeps well-known URL");

  probeHandler = async () => { throw new Error("network"); };
  assert.equal(await probeChangePasswordUrl(site), true, "network error keeps well-known URL");
});

test("hidden username matching: refuses guided fill when the form names a different account, allows match or email-vs-handle", async () => {
  assert.equal(accountMatchesForm("ada@example.com", "ADA@example.com"), true);
  assert.equal(accountMatchesForm("work@example.com", "personal@example.com"), false);
  assert.equal(accountMatchesForm("alice", "bob"), false);
  assert.equal(accountMatchesForm("ada@example.com", "ada-dev"), true);
  assert.equal(accountMatchesForm("ada@example.com", ""), true);

  resetRun();
  summaryUser = "work@example.com";
  formUsernameResult = "personal@example.com";
  start(20);
  collectHandler = async () => [{ frameId: 0, documentId: "doc-0", result: { value: changePage() } }];
  assert.equal(await continuePasswordChange(20, { id: 20, url: "https://example.com/settings" } as chrome.tabs.Tab), false);
  assert.equal(executeCalls.length, 0);
  assert.equal(coreCalls.some((c) => c.op === "generate" || c.op === "getCipher"), false);

  resetRun();
  summaryUser = "work@example.com";
  formUsernameResult = "work@example.com";
  start(21);
  assert.equal(await continuePasswordChange(21, { id: 21, url: "https://example.com/settings" } as chrome.tabs.Tab), true);
  assert.equal(executeCalls.length, 2);
});

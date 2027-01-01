// The in-page side of the inline menu and the save bar (SECURITY.md invariants 1 and 4): the site comes from the
// browser's sender, and a frame without the per-document secret (a copy of menu.html / bar.html a page framed
// itself) can neither list nor act. Runs the real inline.ts, engine.ts (with the autofill wasm) and store.ts.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type MenuData, parseFrameRequest, parsePageRequest } from "../shared/messages.ts";
import { i18n } from "./i18n-stub.test.ts";

const session: Record<string, unknown> = {};
const local: Record<string, unknown> = { account: { email: "a@b.test" } };
const area = (data: Record<string, unknown>) => ({
  get: async (key: string | null) => (key === null ? { ...data } : { [key]: data[key] }),
  set: async (values: Record<string, unknown>) => void Object.assign(data, structuredClone(values)),
  remove: async (keys: string | string[]) => {
    for (const k of [keys].flat()) delete data[k];
  },
});
const noop = async () => undefined;
let offscreen = false;
/** The worker's matchUri answer, released by the test. */
let matched: ((items: unknown[]) => void) | undefined;
const tabMessages: string[] = [];
let popupOpens = 0;
(globalThis as { chrome?: unknown }).chrome = {
  i18n,
  action: { openPopup: async () => { popupOpens++; } },
  storage: { session: area(session), local: area(local) },
  alarms: { create: noop, clear: noop },
  offscreen: {
    Reason: { WORKERS: "WORKERS", CLIPBOARD: "CLIPBOARD" },
    hasDocument: async () => offscreen,
    createDocument: async () => void (offscreen = true),
    closeDocument: async () => void (offscreen = false),
  },
  runtime: {
    id: "warren",
    sendMessage: async ({ req }: { req: { op: string } }) =>
      req.op === "matchUri" ? { ok: true, value: await new Promise((r) => (matched = r)) } : { ok: true, value: req.op === "vaultLoaded" ? true : req.op === "fillData" ? { password: "old" } : null },
  },
  tabs: { query: async () => [], sendMessage: async (_tab: number, m: { type: string }) => void tabMessages.push(m.type), get: async () => ({ url: "https://evil.test/" }) },
};
const { handleFrame, handlePage, resumeSaves, showBar } = await import("./inline.ts");
const { lockNow } = await import("./lock.ts");
const { getSession } = await import("./store.ts");
const { unpad } = await import("./seal.ts");

const password = { fieldId: 1, formId: 1, type: "password", htmlName: "password", isActive: true, dataAttributes: {}, blockPath: [1] };
// The page claims to be the bank; the browser says the frame is on evil.test inside a bank tab.
const focus = parsePageRequest({ type: "inlineFocus", nonce: "n1", details: { origin: "https://bank.test", forms: [{ formId: 1 }], fields: [password], buttons: [] } });
const sender = { tab: { id: 1, url: "https://bank.test/" }, frameId: 3, url: "https://evil.test/frame" } as chrome.runtime.MessageSender;

test("sender: the inline menu belongs to the frame the browser reports, not to the page's claim or the tab", async () => {
  assert.deepEqual(await handlePage(focus, sender), { kind: "login", rows: 1 }); // locked: Unlock
  const ctx = session["inline:1"] as { url: string; frameId: number; nonce: string };
  assert.equal(ctx.url, "https://evil.test/frame");
  assert.equal(ctx.frameId, 3);
});

test("frame secret: a menu without this document's nonce cannot list", async () => {
  await assert.rejects(handleFrame(parseFrameRequest({ type: "inlineList", nonce: "guessed" }), 1), /not the one opened/);
  // The right nonce gets as far as the lock check.
  assert.deepEqual(await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "n1" }), 1), { kind: "login", locked: true, items: [], create: false, alias: false, signup: false, generator: false });
});

test("inline unlock opens the popup without scheduling or resuming a fill", async () => {
  await handlePage(focus, sender);
  const open = parseFrameRequest({ type: "inlineOpen", nonce: "n1" });
  const before = popupOpens;
  session.session = { resume: { tabId: 1, origin: "https://evil.test", at: Date.now() } };
  await handleFrame(open, 1);
  assert.equal(popupOpens, before + 1);
  assert.equal((await getSession()).resume, undefined);
});

test("inline identity fill inside an iframe targets that iframe, not frame 0", async () => {
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string } }) => Promise<unknown> }; scripting?: unknown };
  const prevSend = c.runtime.sendMessage;
  const prevScripting = c.scripting;
  const seenFrames: number[][] = [];
  const email = { fieldId: 7, formId: 1, type: "text", htmlName: "email", autocompleteType: "given-name", isActive: true, dataAttributes: {}, blockPath: [1] };
  const details = { origin: "https://evil.test", forms: [{ formId: 1 }], fields: [email], buttons: [] };
  session.session = { unlocked: true };
  offscreen = true;
  c.runtime.sendMessage = async (m) => {
    if (m.req.op === "listVault") return { ok: true, value: { items: [{ id: "id1", type: 4, name: "Me", sub: "Ada", readOnly: false }] } };
    if (m.req.op === "cipherSummary") return { ok: true, value: { id: "id1", type: 4, name: "Me", sub: "Ada", reprompt: 0 } };
    if (m.req.op === "formValues") return { ok: true, value: { "given-name": "Ada" } };
    if (m.req.op === "customFields") return { ok: true, value: [] };
    return prevSend(m);
  };
  c.scripting = {
    executeScript: async (i: { target: { frameIds?: number[] }; args?: unknown[] }) => {
      if (i.target.frameIds) seenFrames.push(i.target.frameIds);
      return [{ frameId: 3, documentId: "d3", result: { value: i.args?.[0] === "collect" ? details : { filled: true } } }];
    },
  };
  try {
    session["inline:1"] = { frameId: 3, fieldId: 7, formId: 1, url: "https://evil.test/profile", kind: "identity", nonce: "id-n1", signup: false };
    const res = await handleFrame(parseFrameRequest({ type: "inlineFill", id: "id1", nonce: "id-n1" }), 1);
    assert.deepEqual(res, { filled: true });
    assert.deepEqual(seenFrames, [[3]]);
  } finally {
    c.runtime.sendMessage = prevSend;
    c.scripting = prevScripting;
  }
});

test("frame secret: a save bar without the token of the bar this tab was shown cannot read or save", async () => {
  session["save:1"] = { kind: "add", url: "https://bank.test/login", username: "u", password: "typed", token: "t1", expiresAt: Date.now() + 60_000 };
  await assert.rejects(handleFrame(parseFrameRequest({ type: "barInfo", token: "guessed" }), 1), /no longer active/);
  await assert.rejects(handleFrame(parseFrameRequest({ type: "barAction", token: "guessed", action: "save" }), 1), /no longer active/);
  assert.deepEqual(await handleFrame(parseFrameRequest({ type: "barInfo", token: "t1" }), 1), { kind: "add", host: "bank.test", username: "u" });
  // A password that is another site's login: the bar names that login and its site.
  session["save:1"] = { ...(session["save:1"] as object), reusedFrom: { name: "My bank", site: "mybank.com" } };
  assert.deepEqual(await handleFrame(parseFrameRequest({ type: "barInfo", token: "t1" }), 1), { kind: "add", host: "bank.test", username: "u", reusedFrom: { name: "My bank", site: "mybank.com" } });
});

test("epoch: a lock while a submitted login is matched leaves no save prompt holding the typed password", async () => {
  delete session["save:1"];
  session.session = { unlocked: true };
  offscreen = true;
  const submitted = handlePage(parsePageRequest({ type: "loginSubmitted", username: "u", password: "typed" }), sender);
  for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
  await lockNow();
  matched!([]);
  await submitted;
  assert.equal(session["save:1"], undefined);
  assert.ok(!tabMessages.includes("barShow"));
});

test("two-step sign-in: the username of the first page names the login the password page saves", async () => {
  delete session["save:1"];
  session.session = { unlocked: true };
  offscreen = true;
  matched = undefined;
  const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/signin" } as chrome.runtime.MessageSender;
  await handlePage(parsePageRequest({ type: "loginSubmitted", username: "ali@evil.test", password: "" }), page);
  assert.equal((session["ident:1"] as { username?: string }).username, "ali@evil.test");
  const submitted = handlePage(parsePageRequest({ type: "loginSubmitted", username: "", password: "typed" }), page);
  for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
  matched!([]);
  await submitted;
  assert.deepEqual([(session["save:1"] as { kind?: string }).kind, (session["save:1"] as { username?: string }).username], ["add", "ali@evil.test"]);
});

test("locked: a submitted login waits behind an unlock prompt and is matched once the vault is open", async () => {
  delete session["save:1"];
  delete session["ident:1"];
  tabMessages.length = 0;
  session.session = { unlocked: false };
  offscreen = false;
  matched = undefined;
  const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/signin" } as chrome.runtime.MessageSender;
  await handlePage(parsePageRequest({ type: "loginSubmitted", username: "u", password: "typed" }), page);
  assert.equal((session["save:1"] as { kind?: string }).kind, "locked");
  assert.ok(tabMessages.includes("barShow"), "the bar asks for an unlock");
  session.session = { unlocked: true };
  offscreen = true;
  const resuming = resumeSaves();
  for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
  matched!([]);
  await resuming;
  assert.equal((session["save:1"] as { kind?: string }).kind, "add");
});

test("logged out: a submitted login is not kept, there is nothing to unlock", async () => {
  delete session["save:1"];
  session.session = { unlocked: false };
  const account = local.account;
  delete local.account;
  const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/signin" } as chrome.runtime.MessageSender;
  await handlePage(parsePageRequest({ type: "loginSubmitted", username: "u", password: "typed" }), page);
  local.account = account;
  assert.equal(session["save:1"], undefined);
});

test("several logins, none with the typed password: the update bar offers them, and saves only one of them", async () => {
  delete session["save:1"];
  delete session["ident:1"];
  session.session = { unlocked: true };
  offscreen = true;
  matched = undefined;
  const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/change" } as chrome.runtime.MessageSender;
  const submitted = handlePage(parsePageRequest({ type: "loginSubmitted", username: "", password: "new" }), page);
  for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
  matched!([
    { id: "a", type: 1, name: "site", sub: "ann", readOnly: false },
    { id: "b", type: 1, name: "site", sub: "bob", readOnly: false },
  ]);
  await submitted;
  const p = session["save:1"] as { kind: string; choices?: { id: string }[]; token: string };
  assert.deepEqual([p.kind, p.choices?.map((c) => c.id)], ["update", ["a", "b"]]);
  const info = (await handleFrame(parseFrameRequest({ type: "barInfo", token: p.token }), 1)) as { choices?: unknown[] };
  assert.equal(info.choices?.length, 2);
  await assert.rejects(handleFrame(parseFrameRequest({ type: "barAction", action: "save", token: p.token, itemId: "not-offered" }), 1), /Pick the login/);
});

test("the generator panel: never filled into another kind of field, filled into the menu's own frame as a password only", async () => {
  session.session = { unlocked: true };
  offscreen = true;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  c.runtime.sendMessage = async (m) => (m.req.op === "generate" ? { ok: true, value: "Gen-pw" } : m.req.op === "encryptText" ? { ok: true, value: ["2.e|e|e"] } : worker(m));
  const injected: { target: { frameIds?: number[] }; args?: unknown[] }[] = [];
  c.scripting = { executeScript: async (i: { target: { frameIds?: number[] }; args?: unknown[] }) => (injected.push(i), []) };
  try {
    session["inline:1"] = { frameId: 3, url: "https://evil.test/login", kind: "login", nonce: "g1", signup: false };
    await assert.rejects(handleFrame(parseFrameRequest({ type: "inlineGenerate", nonce: "g1", value: "Gen-pw" }), 1), /password field/);
    assert.equal(injected.length, 0);
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", nonce: "g1", signup: true };
    await handleFrame(parseFrameRequest({ type: "inlineGenerate", nonce: "g1", value: "Gen-pw" }), 1);
    assert.ok(injected.length > 0 && injected.every((i) => JSON.stringify(i.target.frameIds) === "[3]"), "only the menu's frame");
    assert.equal((local.genHistory as unknown[]).length, 1, "kept in the generator history");
  } finally {
    c.runtime.sendMessage = worker;
    delete c.scripting;
  }
});

test("the generator panel: on any password box, within the site's length, stored only when asked, filled as shown", async () => {
  session.session = { unlocked: true };
  offscreen = true;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string; options?: Record<string, unknown>; text?: string } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  const asked: Record<string, unknown>[] = [];
  const copied: unknown[] = [];
  const sealed: string[] = [];
  c.runtime.sendMessage = async (m) => {
    if (m.req.op === "generate") return (asked.push(m.req.options!), { ok: true, value: "Panel-pw" });
    if (m.req.op === "encryptText") return (sealed.push(JSON.stringify(m.req)), { ok: true, value: ["2.e|e|e"] });
    if (m.req.op === "matchUri") return { ok: true, value: [] };
    if (m.req.op === "writeClipboard") return (copied.push(m.req.text), { ok: true, value: false });
    return worker(m);
  };
  c.scripting = { executeScript: async () => [] };
  const ask = (req: Record<string, unknown>) => handleFrame(parseFrameRequest({ nonce: "w1", ...req }), 1);
  const stored = local.private;
  try {
    const ctx = { frameId: 3, url: "https://site.test/login", kind: "login", nonce: "w1", signup: false };
    session["inline:1"] = { ...ctx, autofillType: "Email" };
    await assert.rejects(ask({ type: "inlineGenerator" }), /password field/);
    await assert.rejects(ask({ type: "inlineCopy", value: "x" }), /password field/);
    const menu = async () => (await ask({ type: "inlineList" })) as MenuData;
    const signup = { ...ctx, signup: true, autofillType: "NewPassword" };
    session["inline:1"] = signup;
    assert.equal((await menu()).quickGenerate, true);
    session["inline:1"] = { ...signup, suspiciousAction: "other.test" };
    assert.equal((await menu()).quickGenerate, undefined);
    session["inline:1"] = { ...ctx, autofillType: "CurrentPassword", password: { maxLength: 12 } };
    const list = await menu();
    assert.deepEqual([list.signup, list.generator, list.quickGenerate], [false, true, undefined]);
    assert.equal(asked.length, 0, "opening the menu never generates a password");
    const panel = (await ask({ type: "inlineGenerator", options: { length: 40, special: false } })) as { value: string; options: Record<string, unknown> };
    assert.deepEqual([panel.value, panel.options.type, panel.options.length, panel.options.special], ["Panel-pw", "password", 12, false]);
    assert.deepEqual([asked.at(-1)?.length, asked.at(-1)?.special, asked.at(-1)?.minNumber], [12, false, 1]);
    await ask({ type: "inlineGenerator", options: { type: "pin", pinLength: 6 } });
    assert.deepEqual([asked.at(-1)?.type, asked.at(-1)?.length], ["pin", 6]);
    assert.equal(local.private, stored, "nothing stored without the switch");
    await ask({ type: "inlineGenerator", options: { special: false }, save: true });
    assert.notEqual(local.private, stored);
    await ask({ type: "inlineCopy", value: "Panel-pw" });
    assert.deepEqual(copied, ["Panel-pw"]);
    await ask({ type: "inlineGenerate", value: "Shown-pw" });
    assert.ok(sealed.at(-1)?.includes("Shown-pw"), "the value on screen is the one used and kept in the history");
  } finally {
    c.runtime.sendMessage = worker;
    delete c.scripting;
    local.private = stored;
  }
});

test("a generated password: a form's passwordrules shape the password; a rule it cannot meet falls back", async () => {
  session.session = { unlocked: true };
  offscreen = true;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string; options?: Record<string, unknown> } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  const asked: Record<string, unknown>[] = [];
  let refuse = false;
  c.runtime.sendMessage = async (m) =>
    m.req.op === "generate"
      ? (asked.push(m.req.options!), refuse && m.req.options!.sets ? { ok: false, error: "no password meets the rule" } : { ok: true, value: "Gen-pw" })
      : m.req.op === "encryptText" ? { ok: true, value: ["2.e|e|e"] } : worker(m);
  c.scripting = { executeScript: async () => [] };
  try {
    const password = { rules: "required: digit; allowed: lower; max-consecutive: 2", maxLength: 12 };
    session["inline:1"] = { frameId: 3, url: "https://site.test/signup", kind: "login", nonce: "r1", signup: true, password };
    await handleFrame(parseFrameRequest({ type: "inlineGenerator", nonce: "r1" }), 1);
    assert.deepEqual([asked[0]?.type, asked[0]?.length, asked[0]?.maxConsecutive, (asked[0]?.sets as unknown[]).length], ["password", 12, 2, 2]);
    assert.equal(asked[0]?.minNumber, 1, "the user's minimums do not outgrow the site's maxlength");
    refuse = true;
    asked.length = 0;
    session["inline:1"] = { frameId: 3, url: "https://site.test/signup", kind: "login", nonce: "r2", signup: true, password };
    await handleFrame(parseFrameRequest({ type: "inlineGenerator", nonce: "r2" }), 1);
    assert.deepEqual(asked.map((o) => !!o.sets), [true, false], "the user's own settings after the refusal");
  } finally {
    c.runtime.sendMessage = worker;
    delete c.scripting;
  }
});

test("the generator panel: the site's limits hold through a changed length and a passphrase default, and never become the user's default", async () => {
  session.session = { unlocked: true };
  offscreen = true;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string; options?: Record<string, unknown>; values?: string[] } }) => Promise<unknown> } };
  const worker = c.runtime.sendMessage;
  const asked: Record<string, unknown>[] = [];
  let stored = "";
  const prefs = (options: Record<string, unknown>, tag: string) => {
    local.private = tag; // another ciphertext: the worker's cache is not used
    stored = JSON.stringify({ generator: { options, email: "", domain: "", wordlist: 0 } });
  };
  const saved = () => (JSON.parse(unpad(stored)) as { generator: { options: Record<string, unknown> } }).generator.options;
  c.runtime.sendMessage = async (m) => {
    if (m.req.op === "generate") return (asked.push(m.req.options!), { ok: true, value: "Gen-pw" });
    if (m.req.op === "encryptText") return ((stored = m.req.values![0]!), { ok: true, value: [`sealed-${asked.length}`] });
    if (m.req.op === "decryptText") return { ok: true, value: [stored] };
    return worker(m);
  };
  const ask = async (req: Record<string, unknown>) =>
    (await handleFrame(parseFrameRequest({ type: "inlineGenerator", nonce: "l1", ...req }), 1)) as { bits?: number; options: Record<string, unknown> };
  try {
    prefs({ type: "passphrase", length: 24 }, "sealed-a");
    session["inline:1"] = { frameId: 3, url: "https://site.test/signup", kind: "login", nonce: "l1", signup: true, password: { rules: "maxlength: 10; required: digit; allowed: lower" } };
    const opened = await ask({});
    assert.deepEqual([opened.options.type, opened.options.length, opened.bits], ["password", 10, undefined], "a password that fits, and no strength counted from other characters");
    await ask({ options: { length: 9 } });
    assert.deepEqual([asked.at(-1)?.length, (asked.at(-1)?.sets as unknown[]).length], [9, 2], "a new length keeps the site's characters");
    await ask({ options: { special: false } });
    assert.deepEqual([asked.at(-1)?.length, asked.at(-1)?.sets, asked.at(-1)?.special], [10, undefined, false], "the user's own characters outrank them, within the length");
    await ask({ options: { special: false }, save: true });
    assert.deepEqual([saved().length, saved().special, saved().type], [24, false, "passphrase"], "the site's length is not the user's default");
    await ask({ options: { type: "pin" }, save: true });
    assert.equal(saved().type, "passphrase", "a PIN is no default");
  } finally {
    c.runtime.sendMessage = worker;
    delete local.private;
  }
});

test("a generated password: the save bar asks at once, with the form's account name, and the submit keeps both", async () => {
  delete session["save:1"];
  delete session["ident:1"];
  session.session = { unlocked: true };
  offscreen = true;
  tabMessages.length = 0;
  matched = undefined;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  c.runtime.sendMessage = async (m) => (m.req.op === "generate" ? { ok: true, value: "Gen-pw" } : m.req.op === "encryptText" ? { ok: true, value: ["2.e|e|e"] } : worker(m));
  const field = { ...password, autocompleteType: "new-password" };
  const details = { origin: "https://evil.test", forms: [{ formId: 1 }], fields: [field], buttons: [] };
  const answers: Record<string, unknown> = { collect: details, execute: { filled: true }, readFocusedLogin: { url: "https://evil.test/signup", username: "me@evil.test", password: "page's own" } };
  c.scripting = { executeScript: async (i: { args?: unknown[] }) => [{ frameId: 3, documentId: "d", result: { value: answers[i.args?.[0] as string] } }] };
  try {
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", fieldId: 1, formId: 1, nonce: "s1", signup: true };
    const generating = handleFrame(parseFrameRequest({ type: "inlineGenerate", nonce: "s1", value: "Gen-pw" }), 1);
    for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
    matched!([]);
    await generating;
    const p = session["save:1"] as { kind: string; username: string; password: string; generated?: boolean; expiresAt: number; token: string };
    assert.deepEqual([p.kind, p.username, p.password, p.generated], ["add", "me@evil.test", "Gen-pw", true], "Warren's password, not the field's value");
    assert.ok(p.expiresAt - Date.now() > 10 * 60_000, "kept longer than a typed one");
    assert.ok(tabMessages.includes("barShow"));
    assert.equal(((await handleFrame(parseFrameRequest({ type: "barInfo", token: p.token }), 1)) as { generated?: boolean }).generated, true);
    // The page's own submit reports no account name: the one found at generation stays, and so does the prompt.
    matched = undefined;
    const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/signup" } as chrome.runtime.MessageSender;
    const submitted = handlePage(parsePageRequest({ type: "loginSubmitted", username: "", password: "Gen-pw" }), page);
    for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
    matched!([]);
    await submitted;
    const q = session["save:1"] as { username: string; generated?: boolean };
    assert.deepEqual([q.username, q.generated], ["me@evil.test", true]);
  } finally {
    c.runtime.sendMessage = worker;
    delete c.scripting;
  }
});

test("save bar: the form's other values are offered as the username, within the validator's caps", async () => {
  delete session["save:1"];
  session.session = { unlocked: true };
  offscreen = true;
  matched = undefined;
  const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/signup" } as chrome.runtime.MessageSender;
  const submitted = handlePage(parsePageRequest({ type: "loginSubmitted", username: "ali", password: "typed", usernames: ["ali@evil.test", "ali"] }), page);
  for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
  matched!([]);
  await submitted;
  const p = session["save:1"] as { usernames?: string[]; token: string };
  assert.deepEqual(p.usernames, ["ali@evil.test"], "the chosen username is not offered twice");
  assert.deepEqual(((await handleFrame(parseFrameRequest({ type: "barInfo", token: p.token }), 1)) as { usernames?: string[] }).usernames, ["ali@evil.test"]);
  assert.throws(() => parsePageRequest({ type: "loginSubmitted", username: "", password: "x", usernames: ["1", "2", "3", "4", "5", "6"] }), /too many/);
});

test("save bar: a saved login without a username and this password gets the name, not a second copy", async () => {
  delete session["save:1"];
  session.session = { unlocked: true };
  offscreen = true;
  matched = undefined;
  const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/signup" } as chrome.runtime.MessageSender;
  // The worker stub answers every fillData with the password "old".
  const submitted = handlePage(parsePageRequest({ type: "loginSubmitted", username: "me@evil.test", password: "old" }), page);
  for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
  matched!([{ id: "a", type: 1, name: "evil.test", sub: "", readOnly: false }]);
  await submitted;
  const p = session["save:1"] as { kind: string; itemId?: string; addUsername?: boolean; token: string };
  assert.deepEqual([p.kind, p.itemId, p.addUsername], ["update", "a", true]);
  const info = (await handleFrame(parseFrameRequest({ type: "barInfo", token: p.token }), 1)) as { addUsername?: boolean; username: string };
  assert.deepEqual([info.addUsername, info.username], [true, "me@evil.test"]);
  // Update writes the name as the user left it in the bar, with the password unchanged.
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: Record<string, unknown> }) => Promise<unknown> } };
  const worker = c.runtime.sendMessage;
  const prepared: Record<string, unknown>[] = [];
  c.runtime.sendMessage = async (m) =>
    m.req.op === "cipherSummary" ? { ok: true, value: { id: "a", type: 1, reprompt: 0 } } : m.req.op === "preparePassword" ? (prepared.push(m.req), { ok: true, value: {} }) : worker(m as never);
  try {
    // No server here: the upload fails after the item was prepared.
    await handleFrame(parseFrameRequest({ type: "barAction", action: "save", token: p.token, username: "me2@evil.test" }), 1).catch(() => undefined);
    assert.deepEqual([prepared[0]?.id, prepared[0]?.password, prepared[0]?.username], ["a", "old", "me2@evil.test"]);
  } finally {
    c.runtime.sendMessage = worker;
  }
});

test("a lock takes the suggested username away", async () => {
  session.session = { unlocked: true };
  session["suggest:1"] = { nonce: "p1", username: "quiet-otter" };
  await lockNow();
  assert.equal(session["suggest:1"], undefined);
});

test("save bar: after a sign-up's redirect to another host of the same site the bar still shows; never on another site", async () => {
  const c = chrome as unknown as { runtime: { getURL?: (p: string) => string }; tabs: { get: () => Promise<{ url: string }> } };
  const realFetch = globalThis.fetch;
  const realGet = c.tabs.get;
  c.runtime.getURL = (p) => `chrome-extension://warren/${p}`;
  globalThis.fetch = (async (u: string) => (String(u).endsWith("psl.json") ? new Response(JSON.stringify(["test", "com"])) : realFetch(u))) as typeof fetch;
  try {
    for (const [tab, shown] of [["https://evil.test/welcome", true], ["https://other.test/", false], ["http://evil.test/", false]] as const) {
      tabMessages.length = 0;
      c.tabs.get = async () => ({ url: tab });
      session["save:1"] = { kind: "add", url: "https://accounts.evil.test/signup", username: "u", password: "p", token: "", expiresAt: Date.now() + 60_000 };
      await showBar(1);
      assert.equal(tabMessages.includes("barShow"), shown, tab);
    }
  } finally {
    globalThis.fetch = realFetch;
    c.tabs.get = realGet;
    delete c.runtime.getURL;
  }
});

test("save bar: a login sent from another site's frame never replaces the prompt that waits in the tab", async () => {
  const c = chrome as unknown as { runtime: { getURL?: (p: string) => string } };
  const realFetch = globalThis.fetch;
  c.runtime.getURL = (p) => `chrome-extension://framed/${p}`;
  globalThis.fetch = (async () => new Response(JSON.stringify(["test"]))) as unknown as typeof fetch;
  const waiting = { kind: "add", url: "https://bank.test/login", username: "u", password: "typed", token: "t", expiresAt: Date.now() + 60_000 };
  const submit = parsePageRequest({ type: "loginSubmitted", username: "x", password: "y" });
  const from = (url: string, frameId = 3) => ({ tab: { id: 1, url: "https://bank.test/" }, frameId, url }) as chrome.runtime.MessageSender;
  session.session = {}; // locked: a submit is kept as it is
  try {
    session["save:1"] = { ...waiting };
    await handlePage(submit, from("https://evil.test/frame"));
    assert.deepEqual(session["save:1"], waiting);
    // Control: a frame of the tab's own site, and an expired prompt, give way.
    await handlePage(submit, from("https://sso.bank.test/frame"));
    assert.equal((session["save:1"] as { password: string }).password, "y");
    session["save:1"] = { ...waiting, expiresAt: Date.now() - 1 };
    await handlePage(submit, from("https://evil.test/frame"));
    assert.equal((session["save:1"] as { password: string }).password, "y");
  } finally {
    globalThis.fetch = realFetch;
    delete c.runtime.getURL;
    delete session["save:1"];
  }
});

test("a page that never answers holds up neither a lock nor the save bar", async () => {
  const c = chrome as unknown as { tabs: { query: () => Promise<unknown[]>; sendMessage: unknown } };
  const real = { ...c.tabs };
  c.tabs.query = async () => [{ id: 1, url: "https://frozen.test/" }];
  c.tabs.sendMessage = (_tab: number, m: { type: string }) => (tabMessages.push(m.type), new Promise(() => undefined));
  const inTime = (p: Promise<unknown>) => Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(r, 200, "stuck"))]);
  tabMessages.length = 0;
  try {
    assert.equal(await inTime(lockNow()), "done");
    assert.deepEqual(tabMessages, ["inlineClose", "barHide"]);
    session["save:1"] = { kind: "add", url: "https://evil.test/", username: "u", password: "p", token: "", expiresAt: Date.now() + 60_000 };
    assert.equal(await inTime(showBar(1)), "done");
    const { token } = session["save:1"] as { token: string };
    assert.equal(await inTime(handleFrame(parseFrameRequest({ type: "barAction", token, action: "close" }), 1)), "done");
    assert.deepEqual(tabMessages.slice(2), ["barShow", "barHide"]);
  } finally {
    Object.assign(c.tabs, real);
  }
});

test("Use a private username: a sign-up's username field gets one from the generator; an e-mail box no plain word", async () => {
  delete session["save:1"];
  session.session = { unlocked: true };
  offscreen = true;
  matched = undefined;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string; options?: Record<string, unknown> } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  const asked: Record<string, unknown>[] = [];
  c.runtime.sendMessage = async (m) =>
    m.req.op === "generate" ? (asked.push(m.req.options!), { ok: true, value: m.req.options!.type === "username" ? "quiet-otter" : "Gen-pw" }) : m.req.op === "encryptText" ? { ok: true, value: ["2.e|e|e"] } : worker(m);
  c.scripting = { executeScript: async () => [] };
  const list = async (nonce: string) => {
    matched = undefined;
    const listing = handleFrame(parseFrameRequest({ type: "inlineList", nonce }), 1);
    for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
    matched!([]);
    return (await listing) as { username?: string };
  };
  try {
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", nonce: "u1", signup: true, account: "username" };
    assert.equal((await list("u1")).username, "quiet-otter");
    assert.deepEqual([asked.at(-1)?.type, asked.at(-1)?.usernameType], ["username", "word"]);
    await handleFrame(parseFrameRequest({ type: "inlineUsername", nonce: "u1" }), 1);
    assert.equal(asked.filter((o) => o.type === "username").length, 1, "the shown name, not a new one");
    // No generator e-mail set: a word is no address, so an e-mail box gets no row.
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", nonce: "u2", signup: true, account: "email" };
    assert.equal((await list("u2")).username, undefined);
    await assert.rejects(handleFrame(parseFrameRequest({ type: "inlineUsername", nonce: "u2" }), 1), /no private username/);
    // With the generator's e-mail set, an e-mail box gets a plus address of it; an address the generator refuses, no row.
    const prefs = (email: string, tag: string) => {
      local.private = tag;
      const generator = { options: { usernameType: "word" }, email, domain: "", wordlist: 0 };
      return JSON.stringify({ neverSave: [], blocked: [], lastUsed: {}, opened: {}, generator });
    };
    let stored = prefs("me@mail.test", "sealed-1");
    const inner = c.runtime.sendMessage;
    c.runtime.sendMessage = async (m) => (m.req.op === "decryptText" ? { ok: true, value: [stored] } : inner(m));
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", nonce: "u4", signup: true, account: "email" };
    assert.equal((await list("u4")).username, "quiet-otter");
    assert.deepEqual([asked.at(-1)?.usernameType, asked.at(-1)?.email], ["plus", "me@mail.test"]);
    stored = prefs("me@", "sealed-2");
    assert.equal((await list("u4")).username, undefined);
    // Turned off in Settings.
    local.settings = { signupUsernames: "off" };
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", nonce: "u3", signup: true, account: "username" };
    assert.equal((await list("u3")).username, undefined);
  } finally {
    delete local.private; // a failed assert above must not leave later tests an undecryptable record
    delete local.settings;
    c.runtime.sendMessage = worker;
    delete c.scripting;
    matched = undefined;
  }
});

test("a generated password on a login that exists: the update waits for the submit, it never shows before the site took it", async () => {
  delete session["save:1"];
  delete session["ident:1"];
  session.session = { unlocked: true };
  offscreen = true;
  matched = undefined;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  c.runtime.sendMessage = async (m) => (m.req.op === "generate" ? { ok: true, value: "Gen-pw" } : m.req.op === "encryptText" ? { ok: true, value: ["2.e|e|e"] } : worker(m));
  const field = { ...password, autocompleteType: "new-password" };
  const answers: Record<string, unknown> = { collect: { origin: "https://evil.test", forms: [{ formId: 1 }], fields: [field], buttons: [] }, execute: { filled: true }, readFocusedLogin: { url: "https://evil.test/change", username: "me@evil.test", password: "x" } };
  c.scripting = { executeScript: async (i: { args?: unknown[] }) => [{ frameId: 3, documentId: "d", result: { value: answers[i.args?.[0] as string] } }] };
  const saved = [{ id: "a", type: 1, name: "evil.test", sub: "me@evil.test", readOnly: false }];
  try {
    session["inline:1"] = { frameId: 3, url: "https://evil.test/change", kind: "login", fieldId: 1, formId: 1, nonce: "w1", signup: true };
    tabMessages.length = 0;
    const generating = handleFrame(parseFrameRequest({ type: "inlineGenerate", nonce: "w1", value: "Gen-pw" }), 1);
    for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
    matched!(saved);
    await generating;
    assert.deepEqual([(session["save:1"] as { kind: string }).kind, tabMessages.includes("barShow")], ["update", false]);
    // Leaving the page without submitting: the next page load shows nothing either.
    await showBar(1);
    assert.equal(tabMessages.includes("barShow"), false, "a page load showed a password the site never took");
    // The site's submit (or its next page) asks.
    matched = undefined;
    const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/change" } as chrome.runtime.MessageSender;
    const submitted = handlePage(parsePageRequest({ type: "loginSubmitted", username: "me@evil.test", password: "Gen-pw" }), page);
    for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
    matched!(saved);
    await submitted;
    assert.ok(tabMessages.includes("barShow"));
  } finally {
    c.runtime.sendMessage = worker;
    delete c.scripting;
    matched = undefined;
  }
});

test("a generated password: a sign-up whose account box is still empty asks to add, even beside the site's saved logins", async () => {
  delete session["save:1"];
  delete session["ident:1"];
  session.session = { unlocked: true };
  offscreen = true;
  matched = undefined;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  c.runtime.sendMessage = async (m) => (m.req.op === "generate" ? { ok: true, value: "Gen-pw" } : m.req.op === "encryptText" ? { ok: true, value: ["2.e|e|e"] } : worker(m));
  const field = { ...password, autocompleteType: "new-password" };
  const read = { url: "https://evil.test/signup", username: "", password: "x", accountBox: true };
  const answers: Record<string, unknown> = { collect: { origin: "https://evil.test", forms: [{ formId: 1 }], fields: [field], buttons: [] }, execute: { filled: true }, readFocusedLogin: read };
  c.scripting = { executeScript: async (i: { args?: unknown[] }) => [{ frameId: 3, documentId: "d", result: { value: answers[i.args?.[0] as string] } }] };
  const saved = [
    { id: "a", type: 1, name: "evil.test", sub: "work@evil.test", readOnly: false },
    { id: "b", type: 1, name: "evil.test", sub: "old@evil.test", readOnly: false },
  ];
  const generate = async (nonce: string) => {
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", fieldId: 1, formId: 1, nonce, signup: true };
    tabMessages.length = 0;
    matched = undefined;
    const generating = handleFrame(parseFrameRequest({ type: "inlineGenerate", nonce, value: "Gen-pw" }), 1);
    for (let i = 0; i < 200 && !matched; i++) await new Promise((r) => setTimeout(r, 5));
    matched!(saved);
    await generating;
    return session["save:1"] as { kind: string; untilSubmit?: boolean };
  };
  try {
    const p = await generate("e1");
    assert.deepEqual([p.kind, p.untilSubmit, tabMessages.includes("barShow")], ["add", undefined, true]);
    // A password reset (no account box): which login changed is unknown, so it waits for the submit.
    read.accountBox = false;
    const q = await generate("e2");
    assert.deepEqual([q.kind, q.untilSubmit, tabMessages.includes("barShow")], ["update", true, false]);
  } finally {
    c.runtime.sendMessage = worker;
    delete c.scripting;
    matched = undefined;
  }
});

test("locked menu actions reject instead of returning a MenuData payload", async () => {
  session.session = { unlocked: false };
  offscreen = false;
  session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", nonce: "lk1", signup: true, autofillType: "NewPassword" };
  await assert.rejects(handleFrame(parseFrameRequest({ type: "inlineGenerator", nonce: "lk1" }), 1), /locked/i);
  await assert.rejects(handleFrame(parseFrameRequest({ type: "inlineGenerate", nonce: "lk1", value: "Gen-pw" }), 1), /locked/i);
});

test("finishing an inline fill does not clear a newer field's menu context", async () => {
  session.session = { unlocked: true };
  offscreen = true;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  c.runtime.sendMessage = async (m) => {
    if (m.req.op === "encryptText") return { ok: true, value: ["2.e|e|e"] };
    if (m.req.op === "listVault") return { ok: true, value: { items: [{ id: "id1", type: 4, name: "Me", sub: "Ada", readOnly: false }] } };
    if (m.req.op === "cipherSummary") return { ok: true, value: { id: "id1", type: 4, name: "Me", sub: "Ada", reprompt: 0 } };
    if (m.req.op === "formValues") return { ok: true, value: { "given-name": "Ada" } };
    if (m.req.op === "customFields") return { ok: true, value: [] };
    return worker(m);
  };
  let releaseFill: (() => void) | undefined;
  const nextCtx = { frameId: 3, url: "https://evil.test/signup", kind: "login", nonce: "next-field", signup: true };
  c.scripting = {
    executeScript: async () => {
      // User clicks the next field while this fill is still in flight.
      session["inline:1"] = nextCtx;
      await new Promise<void>((r) => (releaseFill = r));
      return [{ frameId: 3, documentId: "d", result: { value: { filled: false } } }];
    },
  };
  try {
    session["inline:1"] = { frameId: 3, url: "https://evil.test/signup", kind: "login", fieldId: 1, formId: 1, nonce: "gen-old", signup: true };
    const genFill = handleFrame(parseFrameRequest({ type: "inlineGenerate", nonce: "gen-old", value: "Gen-pw" }), 1);
    for (let i = 0; i < 200 && !releaseFill; i++) await new Promise((r) => setTimeout(r, 5));
    releaseFill!();
    await genFill;
    assert.deepEqual(session["inline:1"], nextCtx, "inlineGenerate kept the next field's menu");

    releaseFill = undefined;
    session["inline:1"] = { frameId: 3, url: "https://evil.test/profile", kind: "identity", fieldId: 7, formId: 1, nonce: "id-old", signup: false };
    const idFill = handleFrame(parseFrameRequest({ type: "inlineFill", id: "id1", nonce: "id-old" }), 1);
    for (let i = 0; i < 200 && !releaseFill; i++) await new Promise((r) => setTimeout(r, 5));
    releaseFill!();
    await idFill;
    assert.deepEqual(session["inline:1"], nextCtx, "inlineFill kept the next field's menu");
  } finally {
    c.runtime.sendMessage = worker;
    delete c.scripting;
  }
});

test("rejected password change: loginRejected drops a premature save and re-arms a guided update, ignoring other origins", async () => {
  session.session = { unlocked: true };
  offscreen = true;
  tabMessages.length = 0;
  const page = { tab: { id: 1, url: "https://evil.test/" }, frameId: 0, url: "https://evil.test/change" } as chrome.runtime.MessageSender;
  const other = { tab: { id: 1, url: "https://other.test/" }, frameId: 0, url: "https://other.test/change" } as chrome.runtime.MessageSender;

  // Normal pending save: another origin cannot drop it; same origin drops it and hides the bar.
  session["save:1"] = { kind: "add", url: "https://evil.test/change", username: "ada", password: "bad", token: "t1", expiresAt: Date.now() + 60_000 };
  await handlePage(parsePageRequest({ type: "loginRejected" }), other);
  assert.ok(session["save:1"], "different origin ignored");
  await handlePage(parsePageRequest({ type: "loginRejected" }), page);
  assert.equal(session["save:1"], undefined);
  assert.ok(tabMessages.includes("barHide"));

  // Guided generated update: hides the bar and restores untilSubmit so a successful retry still links to the item.
  tabMessages.length = 0;
  session["save:1"] = { kind: "update", url: "https://evil.test/change", username: "ada", password: "fresh", token: "t2", expiresAt: Date.now() + 60_000, itemId: "item-1", generated: true };
  await handlePage(parsePageRequest({ type: "loginRejected" }), page);
  const kept = session["save:1"] as { kind: string; untilSubmit?: boolean; token: string; itemId?: string };
  assert.deepEqual([kept.kind, kept.untilSubmit, kept.token, kept.itemId], ["update", true, "", "item-1"]);
  assert.ok(tabMessages.includes("barHide"));

  // A lock overtaking loginRejected must never write the pending save back into session storage.
  session["save:1"] = { kind: "update", url: "https://evil.test/change", username: "ada", password: "fresh", token: "t3", expiresAt: Date.now() + 60_000, itemId: "item-1", generated: true };
  const realGet = chrome.storage.session.get;
  let releaseGet!: () => void;
  chrome.storage.session.get = (async (k: string) => {
    const val = await realGet(k);
    if (k === "save:1") await new Promise<void>((r) => (releaseGet = r));
    return val;
  }) as typeof chrome.storage.session.get;
  try {
    const rejecting = handlePage(parsePageRequest({ type: "loginRejected" }), page);
    for (let i = 0; i < 100 && !releaseGet; i++) await new Promise((r) => setTimeout(r, 2));
    await lockNow();
    releaseGet();
    await rejecting;
    assert.equal(session["save:1"], undefined, "lock wiped save; loginRejected must not restore it");
  } finally {
    chrome.storage.session.get = realGet;
  }
});

test("multi-step login: picking an account on step 1 narrows password and OTP inline menus, while step 1 still lists all", async () => {
  delete session["step:1"];
  delete session["ident:1"];
  session.session = { unlocked: true };
  offscreen = true;
  const c = chrome as unknown as { runtime: { sendMessage: (m: { req: { op: string; id?: string } }) => Promise<unknown> }; scripting?: unknown };
  const worker = c.runtime.sendMessage;
  const saved = [
    { id: "a1", type: 1, name: "Site", sub: "alice@evil.test", uris: ["https://evil.test"], hasTotp: true, readOnly: false },
    { id: "b2", type: 1, name: "Site", sub: "bob@evil.test", uris: ["https://evil.test"], hasTotp: true, readOnly: false },
  ];
  const emailField = { fieldId: 1, formId: 1, type: "email", htmlName: "email", autocompleteType: "username", isActive: true, dataAttributes: {}, blockPath: [1] };
  const passField = { fieldId: 2, formId: 2, type: "password", htmlName: "password", autocompleteType: "current-password", isActive: true, dataAttributes: {}, blockPath: [2] };
  const otpField = { fieldId: 3, formId: 3, type: "text", htmlName: "otp", autocompleteType: "one-time-code", isActive: true, dataAttributes: {}, blockPath: [3] };
  const step1Details = { origin: "https://evil.test", forms: [{ formId: 1 }], fields: [emailField], buttons: [{ fieldId: 10, formId: 1, text: "Next", isSubmit: true, blockPath: [1] }] };
  const step2Details = { origin: "https://evil.test", forms: [{ formId: 2 }], fields: [passField], buttons: [] };
  const step3Details = { origin: "https://evil.test", forms: [{ formId: 3 }], fields: [otpField], buttons: [] };
  const page = { tab: { id: 1, url: "https://evil.test/signin" }, frameId: 0, url: "https://evil.test/signin" } as chrome.runtime.MessageSender;

  c.runtime.sendMessage = async (m) => {
    if (m.req.op === "matchUri") return { ok: true, value: saved };
    if (m.req.op === "cipherSummary") return { ok: true, value: saved.find((s) => s.id === m.req.id) };
    if (m.req.op === "fillData") return { ok: true, value: { username: "bob@evil.test", password: "secret" } };
    if (m.req.op === "customFieldValues") return { ok: true, value: [] };
    if (m.req.op === "encryptText") return { ok: true, value: ["2.e|e|e"] };
    return worker(m as never);
  };
  c.scripting = {
    executeScript: async (i: { args?: unknown[] }) => [
      { frameId: 0, documentId: "d1", result: { value: i.args?.[0] === "collect" ? step1Details : { filled: true } } },
    ],
  };

  try {
    // Step 1: email field lists both accounts.
    const f1 = (await handlePage(parsePageRequest({ type: "inlineFocus", nonce: "ms1", details: step1Details }), page)) as { rows: number };
    assert.equal(f1.rows, 2);
    const l1 = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "ms1" }), 1)) as MenuData;
    assert.deepEqual(l1.items.map((i) => i.id), ["a1", "b2"]);

    // User picks bob (b2) on Step 1.
    const res = await handleFrame(parseFrameRequest({ type: "inlineFill", id: "b2", nonce: "ms1" }), 1);
    assert.deepEqual(res, { filled: true });

    // Step 2: password field narrows to only bob (b2).
    const f2 = (await handlePage(parsePageRequest({ type: "inlineFocus", nonce: "ms2", details: step2Details }), page)) as { rows: number };
    assert.equal(f2.rows, 1);
    const l2 = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "ms2" }), 1)) as MenuData;
    assert.deepEqual(l2.items.map((i) => i.id), ["b2"]);

    // Step 3: OTP field also narrows to only bob (b2).
    const f3 = (await handlePage(parsePageRequest({ type: "inlineFocus", nonce: "ms3", details: step3Details }), page)) as { rows: number };
    assert.equal(f3.rows, 1);
    const l3 = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "ms3" }), 1)) as MenuData;
    assert.deepEqual(l3.items.map((i) => i.id), ["b2"]);

    // Going back to Step 1 (email field) shows all accounts again so the user can switch.
    const fBack = (await handlePage(parsePageRequest({ type: "inlineFocus", nonce: "ms4", details: step1Details }), page)) as { rows: number };
    assert.equal(fBack.rows, 2);
    const lBack = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "ms4" }), 1)) as MenuData;
    assert.deepEqual(lBack.items.map((i) => i.id), ["a1", "b2"]);

    // Typed identifier (even with savePrompt off) narrows a login password box carrying autocomplete="new-password".
    local.settings = { savePrompt: false };
    await handlePage(parsePageRequest({ type: "loginSubmitted", username: "alice@evil.test", password: "" }), page);
    const antiAutoPass = { ...passField, autocompleteType: "new-password" };
    const antiAutoDetails = { origin: "https://evil.test", forms: [{ formId: 2 }], fields: [antiAutoPass], buttons: [{ fieldId: 11, formId: 2, text: "Sign in", isSubmit: true, blockPath: [2] }] };
    const fAnti = (await handlePage(parsePageRequest({ type: "inlineFocus", nonce: "ms5", details: antiAutoDetails }), page)) as { rows: number };
    assert.equal(fAnti.rows, 1);
    const lAnti = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "ms5" }), 1)) as MenuData;
    assert.deepEqual(lAnti.items.map((i) => i.id), ["a1"]);

    // A foreign iframe submitting an email must not overwrite the tab's tracked account.
    const foreign = { tab: { id: 1, url: "https://evil.test/signin" }, frameId: 3, url: "https://other.test/embed" } as chrome.runtime.MessageSender;
    await handlePage(parsePageRequest({ type: "loginSubmitted", username: "bob@evil.test", password: "" }), foreign);
    const lStill = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "ms5" }), 1)) as MenuData;
    assert.deepEqual(lStill.items.map((i) => i.id), ["a1"]);

    // Submitting a single-step login with another account updates the follow-up OTP step.
    await handlePage(parsePageRequest({ type: "loginSubmitted", username: "bob@evil.test", password: "typed" }), page);
    const fOtp2 = (await handlePage(parsePageRequest({ type: "inlineFocus", nonce: "ms6", details: step3Details }), page)) as { rows: number };
    assert.equal(fOtp2.rows, 1);
    const lOtp2 = (await handleFrame(parseFrameRequest({ type: "inlineList", nonce: "ms6" }), 1)) as MenuData;
    assert.deepEqual(lOtp2.items.map((i) => i.id), ["b2"]);

    // Shortcut fill without an explicit id uses the tracked step account (b2), not the first alphabetical match (a1).
    const filledIds: string[] = [];
    const innerSend = c.runtime.sendMessage;
    c.runtime.sendMessage = async (m) => {
      if (m.req.op === "fillData" && m.req.id) filledIds.push(m.req.id);
      return innerSend(m);
    };
    const { autofillFromGesture } = await import("./autofill.ts");
    const tab = { id: 1, url: "https://evil.test/signin", active: true } as chrome.tabs.Tab;
    c.scripting = {
      executeScript: async (i: { args?: unknown[] }) => [
        { frameId: 0, documentId: "d2", result: { value: i.args?.[0] === "collect" ? step2Details : { filled: true } } },
      ],
    };
    const gestureRes = await autofillFromGesture(tab);
    assert.equal(gestureRes.filled, true);
    assert.deepEqual(filledIds, ["b2"]);
  } finally {
    delete local.settings;
    c.runtime.sendMessage = worker;
    delete c.scripting;
    delete session["step:1"];
    delete session["ident:1"];
  }
});

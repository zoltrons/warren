// The relay between a page and the worker: what a page's own message may start (SECURITY.md 11).
import assert from "node:assert/strict";
import { mock, test } from "node:test";

const set = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
const page = { hidden: false, focused: true, active: false };
const answered: string[] = [];
const sent: string[] = [];
let receive: (e: unknown) => void = () => undefined;
const port = { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage: (m: { kind?: string }) => void (m.kind && sent.push(m.kind)), disconnect() {} };
set("window", globalThis);
set("top", globalThis);
set("chrome", { runtime: { connect: () => port } });
set("document", { get hidden() { return page.hidden; }, hasFocus: () => page.focused, addEventListener() {}, removeEventListener() {} });
set("navigator", { userActivation: { get isActive() { return page.active; } } });
set("postMessage", (m: { id: string }) => void answered.push(m.id));
set("addEventListener", (_type: string, fn: typeof receive) => void (receive = fn));
mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
await import("./passkey-relay.ts");

let n = 0;
/** Whether the call reached the worker; otherwise the browser got it at once. Aborted after, as a nagging page does. */
const asks = (kind: string, over: object = {}, abort = true) => {
  const id = `c${n++}`;
  const before = sent.length;
  receive({ source: globalThis, data: { warren: "req", id, kind, options: {}, ...over } });
  assert.equal(sent.length > before, !answered.includes(id));
  if (abort) receive({ source: globalThis, data: { warren: "abort", id } });
  return sent.length > before;
};

test("a sign-in opens our window only for a page in focus, and not again at once without a click or key press", () => {
  page.focused = false;
  assert.equal(asks("get"), false);
  assert.equal(asks("get", { conditional: true }), true, "waits in the menu, opens nothing");
  page.focused = true;
  page.hidden = true;
  assert.equal(asks("get"), false);
  page.hidden = false;
  assert.equal(asks("get", { immediate: true }), false, "immediate UI requires transient user activation");
  page.active = true;
  assert.equal(asks("get", { immediate: true }), true);
  page.active = false;
  assert.equal(asks("get"), true, "sign-in pages ask on load, also after an immediate call");
  assert.equal(asks("get"), false);
  page.active = true;
  assert.equal(asks("get"), true);
  page.active = false;
  mock.timers.tick(10_000);
  assert.equal(asks("get"), true);
  mock.timers.tick(10_000);
  assert.equal(asks("get", {}, false), true);
  assert.equal(asks("get", {}, false), true, "the worker answers a second one while the first is open");
  assert.equal(asks("create"), false, "a new passkey always takes a gesture");
});

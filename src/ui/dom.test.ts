// guardClicks (SECURITY.md invariant 4): a click in menu.html / bar.html counts only once the browser has reported the
// frame really visible (IntersectionObserver v2) for 300 ms, and the wait starts again when the menu moves.
import assert from "node:assert/strict";
import { mock, test } from "node:test";

let report: ((es: { isVisible?: boolean }[]) => void) | undefined;
let observerOptions: { trackVisibility?: boolean } | undefined;
const listeners: Record<string, ((e: unknown) => void)[]> = {};
const set = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
set("chrome", { i18n: { getMessage: () => "" } });
set("localStorage", { getItem: () => null });
set("location", { search: "" });
set("document", { documentElement: { dataset: {} }, body: { classList: { contains: () => false } } });
set(
  "IntersectionObserver",
  class {
    constructor(cb: typeof report, options: typeof observerOptions) {
      report = cb;
      observerOptions = options;
    }
    observe() {}
  },
);
set("addEventListener", (type: string, fn: (e: unknown) => void) => (listeners[type] ??= []).push(fn));

let now = 1000;
Date.now = () => now;
const { ago, debounced, guardClicks, h, isDoubleClick, leave, plural, wordsStartWith, when } = await import("./dom.ts");
guardClicks();

test("a lock during the initial snapshot retries once without extending the timeout", async (t) => {
  const original = chrome;
  t.after(() => set("chrome", original));
  Object.assign(document, { addEventListener: () => undefined });
  const { stateRequest, getState } = await import("./popup-state.ts");
  const requests: unknown[] = [];
  const runtime = { sendMessage: async (req: unknown) => {
    requests.push(req);
    if (requests.length === 1) return { ok: false, code: "sessionExpired", error: "locked" };
    return { ok: true, data: { phase: "locked" } };
  } };
  set("chrome", { ...chrome, runtime });
  await stateRequest({ type: "getState" });
  assert.equal(getState()?.phase, "locked");
  assert.deepEqual(requests, [{ type: "getState" }, { type: "getState", passive: true }]);
});

/** True when the guard let the click through to the buttons. */
function click(): boolean {
  let blocked = false;
  for (const fn of listeners.click ?? []) fn({ stopImmediatePropagation: () => (blocked = true), preventDefault: () => undefined });
  return !blocked;
}

test("clickjacking: the frame asks the browser to track real visibility", () => {
  assert.equal(observerOptions?.trackVisibility, true);
});

test("clickjacking: no click before the frame was reported visible, and none in its first 300 ms", () => {
  assert.equal(click(), false, "no visibility report yet");
  report!([{ isVisible: true }]);
  now += 299;
  assert.equal(click(), false, "299 ms after it became visible");
  now += 1;
  assert.equal(click(), true, "300 ms after it became visible");
});

test("clickjacking: a covered or transparent frame takes no click, and the wait starts over", () => {
  report!([{ isVisible: false }]);
  now += 10_000;
  assert.equal(click(), false);
  report!([{ isVisible: true }]);
  now += 100;
  assert.equal(click(), false);
  now += 200;
  assert.equal(click(), true);
});

test("clickjacking: a menu that moved waits 300 ms again", () => {
  for (const fn of listeners.message ?? []) fn({});
  now += 299;
  assert.equal(click(), false);
  now += 1;
  assert.equal(click(), true);
});

test("leave: a second removal while a row is still leaving is ignored, so it cannot remove the wrong row", () => {
  set("matchMedia", () => ({ matches: false }));
  let leaving: string | null = null;
  (document as unknown as { querySelector: (s: string) => unknown }).querySelector = (s) => (s === ".leaving" ? leaving : null);
  const row = (name: string) => ({ classList: { add: (c: string) => c === "leaving" && (leaving = name) } }) as unknown as Element;
  const removed: string[] = [];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    leave(row("a"), () => removed.push("a"));
    leave(row("b"), () => removed.push("b"));
    mock.timers.tick(120);
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(removed, ["a"]);
});

test("settings search matches the start of words only", () => {
  assert.ok(wordsStartWith("Lock when the computer locks", "lock"));
  assert.ok(wordsStartWith("Auto-lock", "lock"));
  assert.ok(!wordsStartWith("Blocked websites", "lock"));
  assert.ok(wordsStartWith("Kilit ekranı", "KILIT EKRANI"));
  assert.ok(wordsStartWith("Unlock with PIN", "pin unl"));
  assert.ok(!wordsStartWith("Unlock with PIN", "pin lock"));
  assert.ok(wordsStartWith("anything", "  "));
});

test("plural picks the _one message for a count of one only", () => {
  assert.equal(plural("days", 1), "days_one");
  assert.equal(plural("days", 0), "days");
  assert.equal(plural("days", 2), "days");
});

test("h() preserves spellcheck: false and sets novalidate and minlength as attributes", () => {
  const attrs: Record<string, string> = {};
  const fakeEl: Record<string, unknown> = {
    spellcheck: true,
    setAttribute: (k: string, v: string) => (attrs[k] = v),
    addEventListener: () => undefined,
    append: () => undefined,
  };
  const doc = document as unknown as { createElement: (...a: unknown[]) => unknown };
  const orig = doc.createElement;
  doc.createElement = () => fakeEl;
  try {
    h("form", { novalidate: true, spellcheck: false, minlength: 8, disabled: false });
  } finally {
    doc.createElement = orig;
  }
  assert.equal(fakeEl.spellcheck, false);
  assert.equal(attrs.novalidate, "");
  assert.equal(attrs.minlength, "8");
  assert.equal(fakeEl.disabled, undefined);
});

test("ago: minutes, hours and days in words; the date once a week has passed", () => {
  const at = 1_800_000_000_000;
  assert.equal(ago(at, at + 20_000), "this minute");
  assert.equal(ago(at, at + 90_000), "1 minute ago"); // Math.round(-1.5) is -1
  assert.equal(ago(at, at + 120_000), "2 minutes ago");
  assert.equal(ago(at, at + 3 * 3_600_000), "3 hours ago");
  assert.equal(ago(at, at + 86_400_000), "yesterday");
  assert.equal(ago(at, at + 8 * 86_400_000), when(at));
});

test("debounced: runs once after the pause, at once on flush, never after a cancel", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let runs = 0;
    const d = debounced(() => runs++, 120);
    d.flush();
    assert.equal(runs, 0, "nothing was waiting");
    d.later();
    mock.timers.tick(100);
    d.later();
    mock.timers.tick(100);
    assert.equal(runs, 0, "a new key starts the pause again");
    d.flush();
    assert.equal(runs, 1);
    mock.timers.tick(200);
    assert.equal(runs, 1, "a flushed run does not come twice");
    d.later();
    d.cancel();
    mock.timers.tick(200);
    assert.equal(runs, 1);
    d.later();
    mock.timers.tick(120);
    assert.equal(runs, 2);
  } finally {
    mock.timers.reset();
  }
});

test("isDoubleClick: a double-click or a held key, never two separate clicks", () => {
  // dom.ts's own listener is the first; guardClicks added the others.
  const fire = (type: string, e: unknown) => (listeners[type]?.[0]?.(e), isDoubleClick());
  assert.equal(fire("click", { detail: 1 }), false);
  assert.equal(fire("click", { detail: 2 }), true);
  assert.equal(fire("click", { detail: 1 }), false, "a second click of its own");
  assert.equal((fire("keydown", { repeat: true, key: "Enter" }), fire("click", { detail: 0 })), true, "Enter held down");
  assert.equal((fire("keydown", { repeat: false, key: "Enter" }), fire("click", { detail: 0 })), false, "Enter pressed again");
  assert.equal((fire("keydown", { repeat: true, key: " " }), fire("click", { detail: 0 })), false, "Space held long: one click, on release");
});

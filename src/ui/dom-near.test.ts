// whenNear: a long vault list asks the icon service only for rows on screen, once each, and forgets rows a
// re-render dropped (a search per keystroke would otherwise pile up hundreds of observed rows).
import assert from "node:assert/strict";
import { test } from "node:test";

type Entry = { target: object; isIntersecting: boolean };
let report: ((es: Entry[]) => void) | undefined;
const observed = new Set<object>();
const set = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
set("chrome", { i18n: { getMessage: () => "" } });
set("localStorage", { getItem: () => null });
set("location", { search: "" });
set("document", { documentElement: { dataset: {} }, body: { classList: { contains: () => false } } });
set(
  "IntersectionObserver",
  class {
    constructor(cb: typeof report) {
      report = cb;
    }
    observe(el: object) {
      observed.add(el);
    }
    unobserve(el: object) {
      observed.delete(el);
    }
    disconnect() {
      observed.clear();
    }
  },
);

const { clearNear, pruneNear, whenNear } = await import("./dom.ts");
const row = (isConnected = true) => ({ isConnected }) as unknown as Element;

test("runs once when the row comes on screen, then stops watching it", () => {
  const a = row();
  const b = row();
  let runs = 0;
  whenNear(a, () => runs++);
  whenNear(b, () => runs++);
  report?.([
    { target: a, isIntersecting: false },
    { target: b, isIntersecting: false },
  ]);
  assert.equal(runs, 0, "off screen: nothing loads");
  report?.([{ target: a, isIntersecting: true }]);
  report?.([{ target: a, isIntersecting: true }]);
  assert.equal(runs, 1);
  assert.equal(observed.has(a), false);
  assert.equal(observed.has(b), true, "still waiting to be scrolled to");
});

test("rows a re-render dropped are let go without running", () => {
  const r = { isConnected: true };
  const gone = r as unknown as Element;
  let runs = 0;
  whenNear(gone, () => runs++);
  report?.([{ target: gone, isIntersecting: false }]);
  r.isConnected = false;
  report?.([]);
  assert.equal(runs, 0);
  assert.equal(observed.has(gone), false);
});

test("a row built now and attached a frame later still loads", () => {
  const r = { isConnected: false };
  const late = r as unknown as Element;
  let runs = 0;
  whenNear(late, () => runs++);
  report?.([{ target: late, isIntersecting: false }]);
  assert.equal(observed.has(late), true, "not mistaken for a dropped row");
  r.isConnected = true;
  report?.([{ target: late, isIntersecting: true }]);
  assert.equal(runs, 1);
});

test("pruneNear drops detached rows immediately even before the observer ever reported them", () => {
  const stay = { isConnected: true };
  const dropped = { isConnected: false };
  whenNear(stay as unknown as Element, () => {});
  whenNear(dropped as unknown as Element, () => {});
  pruneNear();
  assert.equal(observed.has(stay), true);
  assert.equal(observed.has(dropped), false);
});

test("clearNear disconnects and drops every watched row on lock", () => {
  const live = row(true);
  whenNear(live, () => {});
  assert.equal(observed.has(live), true);
  clearNear();
  assert.equal(observed.size, 0);
});

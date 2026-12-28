// What the user did themself, from trusted events only: a page can focus, empty or submit its fields from script.
import { shadowOf, up } from "./collector/shadow-dom.ts";

export const eventElement = (e: Event): Element | undefined => {
  const first = e.composedPath()[0];
  return first instanceof Element ? first : undefined;
};

/**
 * The user's own last pointer press or Tab. A page can focus a field from script and measure the menu it gets
 * (how many cards, locked or not): only a focus the user caused opens one.
 */
// Suppress focus changes from the fill itself only until the next real gesture (e.g. alias → password).
let gesture: { target: Element | undefined; at: number; x?: number; y?: number; quietUntil: number } = { target: undefined, at: 0, quietUntil: 0 };
let lastKey: { target: Element | undefined; at: number } = { target: undefined, at: 0 };
let presses = 0;

addEventListener("pointerdown", (e) => {
  if (!e.isTrusted) return;
  gesture = { target: eventElement(e), at: Date.now(), x: e.clientX, y: e.clientY, quietUntil: 0 };
  presses++;
}, true);
addEventListener("keydown", (e) => {
  if (!e.isTrusted) return;
  if (e.key === "Tab") gesture = { target: undefined, at: Date.now(), quietUntil: 0 };
  if (!e.repeat && (e.key === "Enter" || e.key === " ")) presses++;
  lastKey = { target: eventElement(e), at: Date.now() };
}, true);

export const isQuiet = (): boolean => Date.now() < gesture.quietUntil;
export const setQuiet = (ms: number): void => { gesture.quietUntil = ms > 0 ? Date.now() + ms : 0; };

/** The press landed on the field's box: a floating label or icon drawn over it took the press, the page focused it. */
const pressedOn = (el: Element) => {
  const r = el.getBoundingClientRect();
  return gesture.x !== undefined && gesture.y !== undefined && gesture.x >= r.left && gesture.x <= r.right && gesture.y >= r.top && gesture.y <= r.bottom;
};

/** An event in a closed shadow root reports only its host: it counts for the fields inside that root. */
const closedHostOf = (a: Element, el: Element) => {
  if (a.shadowRoot || !shadowOf(a)) return false;
  for (let n: Element | null = el; n; n = up(n)) if (n === a) return true;
  return false;
};

export const userFocused = (el: HTMLInputElement): boolean => {
  const t = gesture.target;
  return Date.now() - gesture.at < 1000 && (!t || el.contains(t) || pressedOn(el) || closedHostOf(t, el) || [...(el.labels ?? [])].some((l) => l.contains(t)));
};

/** A key press or a click in the field just now: input events alone may come from the page's document.execCommand. */
export const userEdited = (el: HTMLInputElement): boolean => {
  const { target: t, at } = lastKey;
  return (Date.now() - at < 1000 && !!t && (t === el || closedHostOf(t, el))) || userFocused(el);
};

/** The user's presses so far that can submit a form (pointer, Enter, Space). */
export const submitPresses = (): number => presses;

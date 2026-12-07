// Writes a fill plan into the page. Everything is checked again here: the page has had time to change
// since it was collected, and only what is still on screen in this origin gets a value.
import { allButtons, isFillable } from "../collector/collect-frame.ts";
import { deepFields, type Field, idOf, up } from "../collector/shadow-dom.ts";
import type { ExecuteFill, FillResult, ValueFormat } from "../types.ts";

/** Writes through the prototype setter, so framework-controlled inputs see the change. */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc?.set) {
    desc.set.call(el, value);
    return;
  }
  el.value = value;
}

/** Marks a filled field, in a colour that shows on its background, until the user edits it. */
function applyAutofillHighlight(el: Field): void {
  let dark = false;
  for (let p: Element | null = el; p; p = up(p)) {
    const c = getComputedStyle(p).backgroundColor.match(/^rgba?\((.+)\)$/)?.[1];
    if (!c) continue;
    const [r = 0, g = 0, b = 0, a = 1] = c.split(/[\s,/]+/).map(Number);
    // Most inputs and pages are transparent: the colour that shows is an ancestor's.
    if (a === 0) continue;
    dark = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 <= 0.5;
    break;
  }
  el.setAttribute("data-warren-autofilled", dark ? "dark" : "light");
  el.style.setProperty("outline", `2px solid ${dark ? "#ff4f7b" : "#c2113f"}`, "important");
  el.style.setProperty("outline-offset", "-2px", "important");
  // once: a later fill's own input event drops this listener, and the fill then adds a new one.
  el.addEventListener(
    "input",
    () => {
      el.removeAttribute("data-warren-autofilled");
      el.style.removeProperty("outline");
      el.style.removeProperty("outline-offset");
    },
    { once: true },
  );
}

const isToggle = (el: Field): el is HTMLInputElement => el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio");
const TRUE_VALUES = ["true", "y", "1", "yes", "✓"];

/** Fills the way typing looks to a page: click, focus, key events, value, input, change. */
function fillFieldWithEvents(el: Field, value: string): void {
  if (isToggle(el)) {
    // A click, so that the page sees the change as it would a user's. A radio button cannot be cleared.
    const want = TRUE_VALUES.includes(value.toLowerCase());
    if (el.checked !== want && (want || el.type === "checkbox")) el.click();
    return;
  }
  el.focus();
  if (el instanceof HTMLSelectElement) {
    el.value = value;
  } else {
    el.click();
    const key = { bubbles: true, composed: true, cancelable: true, key: "Unidentified" };
    el.dispatchEvent(new KeyboardEvent("keydown", key));
    el.dispatchEvent(new KeyboardEvent("keypress", key));
    el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, composed: true, inputType: "insertText", data: value }));
    setNativeValue(el, value);
  }
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
  if (!(el instanceof HTMLSelectElement)) el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, composed: true, key: "Unidentified" }));
  el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  if (el.value) applyAutofillHighlight(el); // a page may have refused the value
  el.blur(); // forms that validate, or update their model, on blur
}

/** Enter in `el`, then the submit a real one would cause: synthetic keys do not submit a form by themselves. */
function simulateEnterSubmit(el: Field): void {
  el.focus();
  const init: KeyboardEventInit = { code: "Enter", key: "Enter", keyCode: 13, bubbles: true, cancelable: true, composed: true, view: window };
  const handled = !el.dispatchEvent(new KeyboardEvent("keydown", init));
  el.dispatchEvent(new KeyboardEvent("keypress", { ...init, charCode: 13 }));
  el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertLineBreak", composed: true }));
  el.dispatchEvent(new KeyboardEvent("keyup", init));
  if (!handled && el.form) HTMLFormElement.prototype.requestSubmit.call(el.form);
}

function formatted(value: string, format: ValueFormat | undefined): string {
  switch (format) {
    case "digits":
      return value.replace(/\D/g, "");
    case "expCompact":
      return value.replace("/", "");
    case "expLong":
      return value.replace(/\/(\d\d)$/, "/20$1");
    case "yearShort":
      return value.slice(-2);
    case undefined:
      return value;
  }
}

/** Sites use `01`, `1`, `January`-free numbers and `2030` / `30` for the same option. */
function selectOption(el: HTMLSelectElement, v: string): string | undefined {
  const same = (a: string) => a === v || (/^\d+$/.test(v) && /^\d+$/.test(a) && (Number(a) === Number(v) || (v.length === 4 && a === v.slice(-2))));
  return [...el.options].find((o) => same(o.value) || same(o.text.trim()))?.value;
}

function resolveOpValue(el: Field, op: ExecuteFill["ops"][number], onlyEmpty: boolean | undefined): string | undefined {
  if (!el.isConnected || !isFillable(el)) return undefined;
  if (onlyEmpty && (isToggle(el) ? el.checked : el.value !== "")) return undefined;
  const value = formatted(op.value, op.format);
  return el instanceof HTMLSelectElement ? selectOption(el, value) : value;
}

/** Submit only a form whose password really got written: a username alone is not a login. */
function submitAfterFill(submit: ExecuteFill["submit"], filled: Set<number>, byId: Map<number, Field>): void {
  if (submit?.kind === "click" && filled.has(submit.passwordFieldId)) {
    // The button the engine checked, or none: if the fill made it go away, Enter could press one nobody looked at.
    allButtons().find((b) => idOf(b) === submit.fieldId && b.checkVisibility())?.click();
  } else if (submit?.kind === "enter" && filled.has(submit.fieldId)) {
    const field = byId.get(submit.fieldId);
    if (field?.isConnected) simulateEnterSubmit(field);
  }
}

export function executeFill(req: ExecuteFill): FillResult {
  if (location.origin !== req.origin) return { filled: false, reason: "origin" };
  const byId = new Map(deepFields().map((el) => [idOf(el), el]));
  const filled = new Set<number>();
  for (const op of req.ops) {
    const el = byId.get(op.fieldId);
    const value = el ? resolveOpValue(el, op, req.onlyEmpty) : undefined;
    if (!el || value === undefined) continue;
    fillFieldWithEvents(el, value);
    filled.add(op.fieldId);
  }
  submitAfterFill(req.submit, filled, byId);
  // Nothing written is no fill, however the fields were skipped (gone, disabled, no such option): the caller then
  // tries other frames, keeps the popup open and copies no code.
  return filled.size ? { filled: true } : { filled: false, reason: "noFields" };
}

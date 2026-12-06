// CollectedPageDetails: what the classification engine gets to know about this frame. Field values are
// not part of it: nothing outside the page needs them to decide what a field is.
import type { ButtonDetails, CollectedPageDetails, FieldDetails, FormDetails } from "../../shared/messages.ts";
import { MAX_BUTTONS, MAX_DATA_ATTRS, MAX_FIELDS, MAX_FORM_TEXT, MAX_FORMS, MAX_PAGE_STRING } from "../../shared/page-limits.ts";
import { blockPath, deepAll, deepFieldsAndButtons, type Field, hostOf, idOf, up } from "./shadow-dom.ts";
import { extractAriaLabel, extractExplicitLabels, walkDomForLabel } from "./tree-walker.ts";

export type CollectMode = "ActiveFieldOnly" | "FullPage";

const BUTTONS = "button,input[type=submit],input[type=button],[role=button]";
const SUBMITS = "button:not([type=button],[type=reset]),input[type=submit]";
const TEXTISH_TYPES = new Set(["text", "tel", "number", ""]);
const ZERO_CLIP_SHAPE = /^(?:circle\(\s*0(?:px|%)?\b|ellipse\(\s*0(?:px|%)?\b|polygon\(\s*(?:0(?:px|%)?\s+0(?:px|%)?\s*(?:,\s*)?)+\)|rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\))/i;
const MASKED_SECURITY = new Set(["disc", "circle", "square"]);

/** True when a CSS `clip-path` collapses the element's painted area to nothing (while keeping `inset(0)` visible). */
function isClippedAway(clip: string, width: number, height: number): boolean {
  if (!clip || clip === "none") return false;
  const inset = /^inset\(\s*([^)]+)\)/i.exec(clip);
  if (inset) {
    const parts = inset[1]!.split(/\bround\b/i)[0]!.trim().split(/\s+/).filter(Boolean);
    if (!parts.length || parts.length > 4) return false;
    const [a, b = a, c = a, d = b] = parts;
    const px = (tok: string, dim: number): number | undefined => {
      const m = /^(-?\d+(?:\.\d+)?)(px|%)?$/i.exec(tok);
      if (!m) return undefined;
      const n = Number(m[1]);
      return m[2] === "%" ? (n / 100) * dim : n;
    };
    const [t, r, bo, l] = [px(a!, height), px(b!, width), px(c!, height), px(d!, width)];
    if (t === undefined || r === undefined || bo === undefined || l === undefined) return false;
    return width - l - r < 1 || height - t - bo < 1;
  }
  return ZERO_CLIP_SHAPE.test(clip);
}

const cap = (s: string | null | undefined, max = MAX_PAGE_STRING) => (s ? s.slice(0, max) : undefined) || undefined;

/** The parent in the flat tree: through slots and out of shadow roots. */
const flatParent = (el: Element): Element | null => el.assignedSlot ?? el.parentElement ?? (el.parentNode instanceof ShadowRoot ? el.parentNode.host : null);

const CLIPS = ["hidden", "clip"];

/** Holds fixed-position descendants itself (a transform, a filter, containment): its overflow clips them. */
const holdsFixed = (s: CSSStyleDeclaration) =>
  [s.transform, s.translate, s.rotate, s.scale, s.perspective, s.filter, s.backdropFilter].some((v) => v && v !== "none") ||
  /paint|layout|strict|content/.test(s.contain) ||
  /transform|perspective|filter/.test(s.willChange) ||
  (!!s.containerType && s.containerType !== "normal");

const styleOf = (el: Element, cache?: Map<Element, CSSStyleDeclaration>): CSSStyleDeclaration => {
  let s = cache?.get(el);
  if (!s) {
    s = getComputedStyle(el);
    cache?.set(el, s);
  }
  return s;
};

/**
 * What of `r` is left after the ancestors that hide their overflow: a normal-size input in a zero-size
 * `overflow: hidden` box is a decoy too. Scrolling boxes are not clips (the user can scroll the field in).
 * Above a fixed box only the ancestor that holds it (holdsFixed) clips again.
 * shortcut: an absolutely positioned field that escapes a clipping ancestor without being its containing block is
 * judged by that ancestor too. Upgrade if a real form trips it.
 */
function visibleRect(el: Element, r: DOMRect, styles?: Map<Element, CSSStyleDeclaration>, rects?: Map<Element, DOMRect>): { width: number; height: number } {
  let { left, top, right, bottom } = r;
  let fixed = false;
  for (let p = flatParent(el); p && p !== document.body && p !== document.documentElement; p = flatParent(p)) {
    const s = styleOf(p, styles);
    if (fixed && !holdsFixed(s)) continue;
    fixed = false;
    const x = CLIPS.includes(s.overflowX);
    const y = CLIPS.includes(s.overflowY);
    if (x || y) {
      let c = rects?.get(p);
      if (!c) {
        c = p.getBoundingClientRect();
        rects?.set(p, c);
      }
      if (x) [left, right] = [Math.max(left, c.left), Math.min(right, c.right)];
      if (y) [top, bottom] = [Math.max(top, c.top), Math.min(bottom, c.bottom)];
    }
    if (s.position === "fixed") fixed = true;
  }
  return { width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** False for fields nobody can see: zero-size decoys are a favourite of login pages. */
export function isElementVisible(el: Field, styles?: Map<Element, CSSStyleDeclaration>, rects?: Map<Element, DOMRect>): boolean {
  if (el.disabled || (el instanceof HTMLInputElement && el.type === "hidden") || el.getAttribute("aria-hidden") === "true") return false;
  // Fast native C++ visibility filter first: skips display:none / visibility:hidden / opacity:0 with 0 style walks.
  if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  const box = el.getBoundingClientRect();
  // Too small to type in: a decoy. A checkbox is meant to be that small.
  const toggle = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio");
  if (toggle ? !box.width || !box.height : box.width < 24 || box.height < 8) return false;
  // Off the page's origin (document coordinates, so scrolled-away fields still count): unreachable decoys.
  if (box.right + scrollX <= 0 || box.bottom + scrollY <= 0) return false;
  // Parked beyond the scrollable document width: a trap field, not a form (keeps horizontally scrolled forms valid).
  const docRight = Math.max(innerWidth, document.documentElement?.scrollWidth ?? innerWidth);
  if (box.left + scrollX >= docRight) return false;
  const clip = styleOf(el, styles).clipPath;
  if (isClippedAway(clip, box.width, box.height)) return false;
  const r = visibleRect(el, box, styles, rects);
  return toggle ? !!(r.width && r.height) : r.width >= 24 && r.height >= 8;
}

/** True for non-password text inputs visually masked as a password via CSS `-webkit-text-security`. */
export function isMaskedInput(el: Element, styles?: Map<Element, CSSStyleDeclaration>): boolean {
  if (!(el instanceof HTMLInputElement) || !TEXTISH_TYPES.has(el.type)) return false;
  const sec = styleOf(el, styles).getPropertyValue("-webkit-text-security").trim().toLowerCase();
  return MASKED_SECURITY.has(sec);
}

/** A field a fill may write to: shown, and not a read-only copy the page only displays. */
export const isFillable = (el: Field) => isElementVisible(el) && !(!(el instanceof HTMLSelectElement) && el.readOnly);

function normalizeType(el: Field): string {
  if (el instanceof HTMLSelectElement) return "select";
  if (el instanceof HTMLTextAreaElement) return "textarea";
  return el.type;
}

function populateFieldLabels(el: Field, target: FieldDetails): void {
  target.label = cap(extractExplicitLabels(el));
  target.labelAria = cap(extractAriaLabel(el));
  target.labelData = cap(el.getAttribute("data-label"));
  target.labelBefore = cap(walkDomForLabel(el, "BACKWARD"));
  target.labelAfter = cap(walkDomForLabel(el, "FORWARD"));
}

function dataAttributes(el: Field): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(el.dataset).slice(0, MAX_DATA_ATTRS)) if (v !== undefined) out[k.slice(0, MAX_PAGE_STRING)] = v.slice(0, MAX_PAGE_STRING);
  return out;
}

function extractFieldDetails(
  el: Field,
  isActive: boolean,
  mode: CollectMode,
  styles: Map<Element, CSSStyleDeclaration>,
  rects: Map<Element, DOMRect>,
): FieldDetails {
  const input = el instanceof HTMLInputElement ? el : undefined;
  const text = el instanceof HTMLSelectElement ? undefined : el;
  const visible = isElementVisible(el, styles, rects);
  const masked = visible && isMaskedInput(el, styles);
  const details: FieldDetails = {
    fieldId: idOf(el),
    formId: el.form ? idOf(el.form) : undefined,
    type: normalizeType(el),
    htmlId: cap(el.id),
    htmlName: cap(el.name),
    htmlClass: typeof el.className === "string" ? cap(el.className) : undefined,
    autocompleteType: cap(el.getAttribute("autocomplete")),
    placeholder: cap(text?.placeholder),
    maxLength: text && text.maxLength > 0 ? text.maxLength : undefined,
    minLength: text && text.minLength > 0 ? text.minLength : undefined,
    tabIndex: el.tabIndex || undefined,
    title: cap(el.title),
    passwordRules: cap(input?.getAttribute("passwordrules")),
    dataAttributes: dataAttributes(el),
    isActive: isActive || undefined,
    isChecked: input?.checked || undefined,
    isHidden: !visible || undefined,
    isMasked: masked || undefined,
    isReadOnly: text?.readOnly || undefined,
    isDisabled: el.disabled || undefined,
    isAriaDisabled: el.getAttribute("aria-disabled") === "true" || undefined,
    isAriaHasPopup: el.getAttribute("aria-haspopup") === "true" || undefined,
    isAriaHidden: el.getAttribute("aria-hidden") === "true" || undefined,
    label: undefined,
    labelAria: undefined,
    labelData: undefined,
    labelBefore: undefined,
    labelAfter: undefined,
    blockPath: blockPath(el),
  };
  // Walking for labels is the expensive part, and a focus only asks about one field.
  if (mode === "FullPage" || isActive) populateFieldLabels(el, details);
  return details;
}

const getFormElements = typeof HTMLFormElement !== "undefined" ? Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")?.get : undefined;

/** Visible text inside `root`, bounded to `max` chars, skipping hidden descendants without `innerText`'s layout flush. */
function visibleFormText(root: Element, max: number): string | undefined {
  const parts: string[] = [];
  let len = 0;
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let t = tw.nextNode(); t && len < max; t = tw.nextNode()) {
    const chunk = (t.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!chunk || !t.parentElement?.checkVisibility({ checkVisibilityCSS: true })) continue;
    parts.push(chunk);
    len += chunk.length + 1;
  }
  return cap(parts.join(" "), max);
}

function extractForm(form: HTMLFormElement): FormDetails {
  // Named inputs clobber form.id, form.innerText and the like: read attributes via prototypes and visible text via TreeWalker.
  const attr = (name: string) => cap(Element.prototype.getAttribute.call(form, name));
  return { formId: idOf(form), htmlId: attr("id"), htmlName: attr("name"), action: attr("action"), text: visibleFormText(form, MAX_FORM_TEXT) };
}

function extractButton(el: HTMLElement): ButtonDetails {
  const b = el as HTMLButtonElement;
  const form = b.form instanceof HTMLFormElement ? b.form : el.closest("form");
  return {
    fieldId: idOf(el),
    formId: form ? idOf(form) : undefined,
    text: cap((el.textContent || b.value || el.getAttribute("aria-label") || "").trim(), MAX_PAGE_STRING),
    isSubmit: Element.prototype.matches.call(el, SUBMITS) || undefined,
    isHidden: !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || undefined,
    blockPath: blockPath(el),
  };
}

/** Nearest enclosing `<form>` of `el`, stepping out of shadow roots if needed. */
function formScopeOf(el: Element | undefined): HTMLFormElement | null {
  if (!el) return null;
  if ("form" in el && (el as Field).form instanceof HTMLFormElement) return (el as Field).form;
  for (let n: Element | null = el; n; n = hostOf(n)) {
    const f = Element.prototype.closest.call(n, "form");
    if (f instanceof HTMLFormElement) return f;
  }
  return null;
}

const DIALOG_OR_MAIN = 'dialog, [role="dialog"], [role="alertdialog"], main, [role="main"]';

/** Nearest semantic container for a form-less SPA field (avoids walking unrelated header/nav/feed DOM on focus). */
function formlessScopeOf(el: Element | undefined): Element | null {
  for (let n: Element | null = el ? up(el) : null; n && n !== document.body && n !== document.documentElement; n = up(n)) {
    if (Element.prototype.matches.call(n, DIALOG_OR_MAIN)) return n;
  }
  return null;
}

/** Everything the engine needs about this frame. `active` is the field the user is in. */
export function collectFrame(active: Element | undefined, mode: CollectMode): CollectedPageDetails {
  // On focus (ActiveFieldOnly), narrow to the field's `<form>` or enclosing dialog/main container to avoid walking
  // thousands of unrelated page nodes on large SPAs.
  const scopeForm = mode === "ActiveFieldOnly" ? formScopeOf(active) : null;
  const scopeRoot = scopeForm ?? (mode === "ActiveFieldOnly" ? formlessScopeOf(active) : null) ?? document;
  const collected = deepFieldsAndButtons(scopeRoot, BUTTONS);
  let found = collected.fields;
  let buttons = collected.buttons;
  if (scopeForm) {
    // Include any external inputs/buttons linked via the HTML `form="id"` attribute.
    const seenF = new Set<Element>(found);
    const seenB = new Set<Element>(buttons);
    const controls = getFormElements ? (getFormElements.call(scopeForm) as ArrayLike<Element>) : scopeForm.elements;
    for (const c of Array.from(controls)) {
      if ((c instanceof HTMLInputElement && c.type !== "hidden") || c instanceof HTMLSelectElement || c instanceof HTMLTextAreaElement) {
        if (!seenF.has(c)) found.push(c);
      }
      if (c instanceof HTMLElement && Element.prototype.matches.call(c, BUTTONS) && !seenB.has(c)) buttons.push(c);
    }
  }
  if (found.length > MAX_FIELDS) {
    // A huge page must not lose the one field it is about.
    const keep = found.slice(0, MAX_FIELDS);
    if (active && found.includes(active as Field) && !keep.includes(active as Field)) keep[MAX_FIELDS - 1] = active as Field;
    found = keep;
  }
  const forms = new Set<HTMLFormElement>();
  if (scopeForm) forms.add(scopeForm);
  for (const el of found) if (el.form && forms.size < MAX_FORMS) forms.add(el.form);
  const styles = new Map<Element, CSSStyleDeclaration>();
  const rects = new Map<Element, DOMRect>();
  return {
    origin: location.origin,
    forms: [...forms].map(extractForm),
    fields: found.map((el) => extractFieldDetails(el, el === active, mode, styles, rects)),
    buttons: buttons.slice(0, MAX_BUTTONS).map(extractButton),
    // The engine then never plans Enter: it would press whatever submit button was left out.
    buttonsTruncated: buttons.length > MAX_BUTTONS || undefined,
  };
}

export const allButtons = () => deepAll(document, BUTTONS) as HTMLElement[];

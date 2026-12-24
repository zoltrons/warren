// "Pick from page": the user points at a field instead of finding out what it is called in the page's HTML.
// Also what the context menu's "Copy custom field name" reads.
import type { CollectedPageDetails } from "../shared/messages.ts";
import type { PageApi } from "./page.ts";
import { deepAll, shadowOf } from "./collector/shadow-dom.ts";
import { overlayHost } from "./inline-trigger.ts";

export interface PickedField {
  name: string;
  fieldType: string;
  /** What the page calls it, for the editor to say so. */
  label?: string;
  /** For the engine, to tell what the field holds. */
  details: CollectedPageDetails;
}

const NOT_PICKABLE = ["hidden", "button", "submit", "reset", "image", "file"];
// Inside the host's closed shadow root, so the page's rules cannot reach these and they need no !important.
const SEA = "position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;pointer-events:none";
const BANNER = "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;font:13px system-ui,sans-serif;color:#fff;background:#c2113f;padding:10px 16px;border-radius:12px;box-shadow:0 1px 2px rgba(0,0,0,.3),0 2px 6px 2px rgba(0,0,0,.15)";
const SVG = "http://www.w3.org/2000/svg";

type Pickable = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const pickable = (el: unknown): el is Pickable =>
  (el instanceof HTMLInputElement && !NOT_PICKABLE.includes(el.type) && !el.readOnly && !el.disabled) || ((el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) && !el.disabled && !(el instanceof HTMLTextAreaElement && el.readOnly));

/**
 * Generated per page load: React's useId (`:r3:`, `«r3»`, `_r_3_`), UI kits' counters (`mat-input-0`,
 * `headlessui-input-3`), `input-1234`, `a1b2c3d4`. A custom field named after one fails next time.
 */
export const looksGenerated = (id: string) => /^:|:r\w*:|[«»]|^_r_\w*_$|^(mat|headlessui|radix|react-aria|downshift)-|\d{3,}|[0-9a-f]{8,}/i.test(id);

/** The best name for a custom field that fills `el`: an attribute unique on the page, else what its label says. */
export function fieldName(el: Pickable, pw: PageApi): string {
  const root = el.getRootNode();
  const qRoot = root instanceof Document || root instanceof ShadowRoot ? root : document;
  const names = ["id", "name", "aria-label", "placeholder"].flatMap((a) => {
    const v = el.getAttribute(a);
    return v ? [{ v, a, unique: qRoot.querySelectorAll(`[${a}="${CSS.escape(v)}"]`).length === 1 }] : [];
  });
  const stable = names.find((n) => n.unique && !(n.a === "id" && looksGenerated(n.v)));
  if (stable) return stable.v;
  const f = pw.collectActive(el).fields.find((d) => d.isActive);
  return (f?.label || f?.labelBefore || f?.labelAfter || names[0]?.v || "").trim();
}

/** The field a clicked element stands for: a label and what is inside one point at their control. */
export function fieldOf(clicked: Element | undefined): Pickable | undefined {
  const label = clicked?.closest("label");
  const el = clicked instanceof HTMLLabelElement || (clicked instanceof HTMLSpanElement && label) ? label?.control : clicked;
  return pickable(el) ? el : undefined;
}

/**
 * The field under the pointer. A floating label, an icon or a styled box drawn over a field takes the click, not the
 * field: look through the stack at that point, into shadow roots (closed ones too).
 */
export function fieldAt(x: number, y: number, root: Document | ShadowRoot = document): Pickable | undefined {
  for (const el of root.elementsFromPoint(x, y)) {
    if (el.getRootNode() !== root) continue; // a shadow root's list also holds its host's ancestors
    const inner = shadowOf(el);
    const f = (inner && fieldAt(x, y, inner)) || fieldOf(el);
    if (f) return f;
  }
  return undefined;
}

let stopCurrent: (() => void) | undefined;

export const picking = () => !!stopCurrent;

export const stopPicker = () => stopCurrent?.();

const boxPath = (b: DOMRect) => `M${b.left} ${b.top}h${b.width}v${b.height}h${-b.width}z`;

/** A frame's hole is its inner box: its border stays dark, the frame darkens the rest. */
const frameHole = (f: Element) => {
  const b = f.getBoundingClientRect();
  return boxPath(new DOMRect(b.left + f.clientLeft, b.top + f.clientTop, f.clientWidth, f.clientHeight));
};

const eventTarget = (e: Event): Pickable | undefined => {
  const first = e.composedPath()[0];
  return fieldOf(first instanceof Element ? first : undefined) ?? (e instanceof MouseEvent ? fieldAt(e.clientX, e.clientY) : undefined);
};

const swallow = (e: Event) => {
  if (!e.isTrusted) return;
  e.preventDefault();
  e.stopImmediatePropagation();
};

const hush = (e: Event) => e.isTrusted && e.stopImmediatePropagation();

// Like uBlock Origin's picker, the page hears nothing of the pointer: no menu opens on hover, no link follows a
// middle click. (uBlock covers the page with a layer that takes the pointer; one over a cross-site frame keeps
// Chrome from sending that frame the click, and a frame picks its own fields.)
const BLOCKED_EVENTS = [
  "mousedown", "mouseup", "pointerdown", "pointerup", "pointermove", "auxclick", "dblclick", "contextmenu", "submit",
  ...["over", "out", "enter", "leave"].flatMap((edge) => [`mouse${edge}`, `pointer${edge}`]),
];
// A touch screen's tap is kept from the page, not cancelled: cancelling it would also cancel the click that picks.
const TOUCH_EVENTS = ["touchstart", "touchmove", "touchend"];

function createOverlay(): { host: HTMLElement; ocean: SVGPathElement; island: SVGPathElement } {
  const host = overlayHost("picker");
  host.style.cssText = "all:initial!important;display:block!important";
  const shadow = host.attachShadow({ mode: "closed" });
  // Like uBlock Origin's picker: the page goes dark, with a lit hole where the pick would land.
  const sea = document.createElementNS(SVG, "svg");
  sea.style.cssText = SEA;
  const ocean = document.createElementNS(SVG, "path");
  ocean.setAttribute("fill", "rgba(0,0,0,.5)");
  ocean.setAttribute("fill-rule", "evenodd");
  const island = document.createElementNS(SVG, "path");
  island.setAttribute("fill", "rgba(255,79,123,.2)");
  island.setAttribute("stroke", "#c2113f");
  island.setAttribute("stroke-width", "2");
  // Each frame darkens its own part of the page and leaves its child frames to darken theirs: a field in an iframe gets
  // its lit hole from its own frame, under one layer of dark like any other.
  sea.append(ocean, island);
  shadow.append(sea);
  if (window === top) {
    const banner = document.createElement("div");
    banner.setAttribute("role", "status");
    banner.style.cssText = BANNER;
    banner.textContent = chrome.i18n.getMessage("pickFieldBanner");
    shadow.append(banner);
  }
  document.documentElement.append(host);
  // The top layer, like the inline menu: above a modal <dialog> or a fullscreen element, whose fields can be picked too.
  host.popover = "manual";
  try {
    host.showPopover();
  } catch {
    // The page took the attribute off: z-index it is.
  }
  return { host, ocean, island };
}

function buildPicked(el: Pickable, pw: PageApi): PickedField | undefined {
  const name = fieldName(el, pw);
  // Nothing to call it by: stay in the picker, the user can point at another one.
  if (!name) return undefined;
  const details = pw.collectActive(el);
  const f = details.fields.find((d) => d.isActive);
  return { name, fieldType: el.type, label: (f?.label || f?.labelAria || f?.labelBefore || f?.labelAfter || f?.placeholder)?.trim(), details };
}

function buildListeners(
  onClick: EventListener,
  onMove: EventListener,
  onKey: EventListener,
  redraw: EventListener,
): [string, EventListener, boolean][] {
  const onHover: EventListener = (e) => {
    swallow(e);
    onMove(e);
  };
  return [
    ...BLOCKED_EVENTS.map((type): [string, EventListener, boolean] => [type, swallow, true]),
    ...TOUCH_EVENTS.map((type): [string, EventListener, boolean] => [type, hush, true]),
    ["click", onClick, true],
    ["mousemove", onHover, true],
    ["focusin", onMove, true], // Tab and Enter pick too
    ["keydown", onKey, true],
    ["scroll", redraw, true],
    ["resize", redraw, false],
  ];
}

/** Lets the user pick a field of this frame. `done` gets it, or nothing on Escape; `stopPicker` is silent. */
export function startPicker(pw: PageApi, done: (field: PickedField | undefined) => void): void {
  stopCurrent?.();
  const { host, ocean, island } = createOverlay();
  // Only frames the content script runs in darken themselves; about:blank, srcdoc, data: and the like stay under ours.
  const frames = deepAll(document, "iframe, frame").filter(
    (f) => (f instanceof HTMLIFrameElement || f instanceof HTMLFrameElement) && /^https?:/.test(f.src),
  );
  let shown: Pickable | undefined;
  const show = (el: Pickable | undefined) => {
    shown = el;
    const hole = el ? boxPath(el.getBoundingClientRect()) : "";
    ocean.setAttribute("d", `M0 0h${innerWidth}v${innerHeight}h${-innerWidth}z${hole}${frames.map(frameHole).join("")}`);
    island.setAttribute("d", hole);
  };
  const pick = (el: Pickable) => {
    const picked = buildPicked(el, pw);
    if (!picked) return;
    stop();
    done(picked);
  };
  const onClick = (e: Event) => {
    if (!e.isTrusted) return;
    swallow(e);
    const el = eventTarget(e);
    if (el) pick(el);
  };
  const onKey = (e: Event) => {
    if (!(e instanceof KeyboardEvent) || !e.isTrusted) return;
    if (e.key === "Escape") {
      swallow(e);
      stop();
      done(undefined);
    } else if (e.key === "Enter") {
      const el = eventTarget(e);
      if (el) {
        swallow(e);
        pick(el);
      }
    }
  };
  const listeners = buildListeners(onClick, (e) => show(eventTarget(e)), onKey, () => show(shown));
  const stop = () => {
    stopCurrent = undefined;
    host.remove();
    for (const [type, fn, cap] of listeners) removeEventListener(type, fn, cap);
    clearTimeout(timer);
  };
  // A forgotten picker must not keep eating the page's clicks.
  const timer = setTimeout(() => {
    stop();
    done(undefined);
  }, 120_000);
  for (const [type, fn, cap] of listeners) addEventListener(type, fn, cap);
  show(undefined);
  stopCurrent = stop;
}

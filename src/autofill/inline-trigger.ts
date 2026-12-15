// Top-layer overlay helpers for content.ts: popover menu/bar mounting, fade teardown, and optional field trigger icon.
import { up } from "./collector/shadow-dom.ts";

const HOST_BASE_CSS = "all:initial!important;position:fixed!important;z-index:2147483647!important;display:block!important;opacity:1!important;transform:none!important;filter:none!important;";
const SVG_NS = "http://www.w3.org/2000/svg";

function buildKeyIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of [["width", "14"], ["height", "14"], ["viewBox", "0 0 24 24"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2.2"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]] as const) {
    svg.setAttribute(k, v);
  }
  const circle = document.createElementNS(SVG_NS, "circle");
  for (const [k, v] of [["cx", "8"], ["cy", "15"], ["r", "4"]] as const) circle.setAttribute(k, v);
  svg.append(circle);
  for (const d of ["m10.85 12.15 8.15-8.15", "m17 6 2 2", "m14 9 2 2"]) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

/** Where the menu goes: inside the modal the field is in, or the page. */
export function containerOf(el: Element): Element {
  for (let n: Element | null = el; n; n = up(n))
    if (n.matches('dialog:modal, [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) return n;
  return document.documentElement;
}

/** The top layer: above modals, popovers and fullscreen elements. */
function raise(el: HTMLElement): void {
  try {
    if (el.isConnected && !el.matches(":popover-open")) el.showPopover();
  } catch {
    // The page removed the popover attribute: the menu stays where z-index puts it.
  }
}

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const appear = (el: HTMLElement) => {
  if (!reducedMotion()) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100, easing: "cubic-bezier(.2,0,0,1)" });
};

export function fadeRemove(h: HTMLElement | undefined, f: HTMLIFrameElement | undefined): void {
  if (!h || !f || reducedMotion()) return h?.remove();
  f.style.pointerEvents = "none";
  f.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: "cubic-bezier(.3,0,.8,.15)" }).finished.then(
    () => h.remove(),
    () => h.remove(),
  );
}

export function mountOverlay(opts: { tag: string; hostCss: string; src: string; frameCss: string; container: Element; allow?: string }) {
  const el = document.createElement(opts.tag);
  el.popover = "manual";
  el.style.cssText = HOST_BASE_CSS + opts.hostCss;
  const f = document.createElement("iframe");
  f.src = opts.src;
  if (opts.allow) f.allow = opts.allow;
  f.style.cssText = opts.frameCss;
  const shadow = el.attachShadow({ mode: "closed" });
  shadow.append(f);
  opts.container.append(el);
  raise(el);
  appear(f);
  return { host: el, frame: f, shadow };
}

export interface TriggerIcon {
  el: HTMLInputElement;
  remove(): void;
  /** Repositions the icon; returns false when the input is detached or scrolled offscreen. */
  reposition(): boolean;
  open(): void;
}

export function mountTriggerIcon(el: HTMLInputElement, container: Element, onClick: () => void): TriggerIcon {
  const host = document.createElement("warren-icon");
  host.popover = "manual";
  host.style.cssText = `${HOST_BASE_CSS}margin:0!important;padding:0!important;border:0!important;background:transparent!important;overflow:visible!important;`;
  const root = host.attachShadow({ mode: "closed" });
  const btn = document.createElement("button");
  btn.type = "button";
  btn.tabIndex = -1;
  btn.setAttribute("aria-label", "Warren");
  btn.style.cssText = "all:initial;box-sizing:border-box;width:22px;height:22px;border-radius:6px;display:flex;align-items:center;justify-content:center;cursor:pointer;background:#c2113f;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,.28);border:0;padding:0;";
  btn.append(buildKeyIcon());
  btn.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); });
  btn.addEventListener("click", (e) => { if (e.isTrusted) { e.preventDefault(); e.stopPropagation(); onClick(); } });
  root.append(btn);
  container.append(host);
  raise(host);

  const reposition = (): boolean => {
    if (!el.isConnected || !host.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
    const size = 22;
    host.style.setProperty("left", `${Math.max(4, Math.min(r.right - size - 6, innerWidth - size - 4))}px`, "important");
    host.style.setProperty("top", `${Math.max(4, Math.min(r.top + (r.height - size) / 2, innerHeight - size - 4))}px`, "important");
    return true;
  };
  reposition();
  return { el, reposition, open: onClick, remove: () => host.remove() };
}

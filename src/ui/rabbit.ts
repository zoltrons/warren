// The rabbit of the logo (brand/icon.svg), peeking over a sign-in screen's first field with its paws on the edge. In the
// logo that edge is the padlock's. Decoration: hidden from screen readers and from clicks.
import { h } from "./dom.ts";

const NS = "http://www.w3.org/2000/svg";
type Shape = [tag: "rect" | "circle" | "ellipse" | "path", cls: string, attrs: Record<string, number | string>];
const ear = (x: number, turn: string): Shape[] => [
  ["rect", "fur", { x, y: 8, width: 20, height: 54, rx: 10, transform: turn }],
  ["rect", "inner", { x: x + 6, y: 17, width: 8, height: 34, rx: 4, transform: turn }],
];
const HEAD: Shape[] = [
  ...ear(40, "rotate(-8 50 60)"),
  ...ear(68, "rotate(8 78 60)"),
  // The logo's round head (64 66, r 29), cut flat at the edge it peeks over (y 76).
  ["path", "fur", { d: "M36.8 76A29 29 0 1 1 91.2 76Z" }],
  ["circle", "eye", { cx: 53, cy: 57, r: 5 }],
  ["circle", "eye", { cx: 75, cy: 57, r: 5 }],
  ["ellipse", "fur", { cx: 42, cy: 77, rx: 9, ry: 7 }],
  ["ellipse", "fur", { cx: 86, cy: 77, rx: 9, ry: 7 }],
];

/** `field` with the rabbit over it. */
export function peeking(field: HTMLElement): HTMLElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "28 6 72 78");
  svg.setAttribute("class", "rabbit");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, cls, attrs] of HEAD) {
    const el = document.createElementNS(NS, tag);
    el.setAttribute("class", cls);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return h("div", { class: "peek" }, svg, field);
}

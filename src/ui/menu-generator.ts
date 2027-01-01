// The inline menu's generator panel: a password, passphrase or PIN made to the user's options, filled or copied.
import type { GeneratorPanel, PanelOptions } from "../shared/generator-panel.ts";
import { levelForBits } from "../shared/strength.ts";
import { checkedOf, h, inputVal, rangeInput, send as ask, switchOf, t, withChevron } from "./dom.ts";
import { strengthOfLevel } from "./vault-schema.ts";
import { colorize, iconButton } from "./vault-ui.ts";

type PanelType = GeneratorPanel["options"]["type"];
type SliderSpec = readonly ["length" | "numWords" | "pinLength", string, number, number];
type SwitchSpec = readonly ["numbers" | "special" | "capitalize" | "includeNumber", string];
type Change = (patch: PanelOptions) => void;
export interface PanelHost { app: HTMLElement; nonce: string; back: () => void; fail: (error: string) => void }

const TYPES: readonly (readonly [PanelType, string])[] = [["password", "typePassword"], ["passphrase", "typePassphrase"], ["pin", "typePin"]];
// Bounds as in the popup's generator (generator.ts).
const CONTROLS: Record<PanelType, { slider: SliderSpec; switches: readonly SwitchSpec[] }> = {
  password: { slider: ["length", "length", 5, 128], switches: [["numbers", "digits"], ["special", "symbols"]] },
  passphrase: { slider: ["numWords", "words", 3, 20], switches: [["capitalize", "capitalize"], ["includeNumber", "includeNumber"]] },
  pin: { slider: ["pinLength", "length", 3, 12], switches: [] },
};
const typeOf = (v: string): PanelType | undefined => TYPES.find(([type]) => type === v)?.[0];

const title = (label: string) => h("div", { class: "body" }, h("span", { class: "title" }, label));
const switchRow = (label: string, checked: boolean, set: (on: boolean) => void) =>
  h("label", { class: "row" }, title(label), switchOf(h("input", { type: "checkbox", checked, onchange: (e: Event) => set(checkedOf(e)) })));

function sliderRow([key, label, min, max]: SliderSpec, value: number, change: Change): HTMLElement {
  const name = t(label);
  const typed = (e: Event) => change({ [key]: Math.min(max, Math.max(min, Math.round(Number(inputVal(e))) || value)) });
  const box = h("input", { type: "number", class: "value-badge", min, max, value: String(value), "aria-label": name, onchange: typed });
  const range = rangeInput(name, [min, max], value, (v) => (box.value = String(v)), (v) => change({ [key]: v }));
  return h("div", { class: "row slider-row" }, title(name), range, h("span", { class: "stepper" }, box));
}

/** The rows are new on every value, the control in use is not: it keeps the focus. */
function drawControls(into: HTMLElement, options: GeneratorPanel["options"], change: Change): void {
  const at = [...into.querySelectorAll("input")].findIndex((el) => el === document.activeElement);
  const { slider, switches } = CONTROLS[options.type];
  into.classList.toggle("paired", options.type === "password");
  into.replaceChildren(
    sliderRow(slider, options[slider[0]], change),
    ...switches.map(([key, label]) => switchRow(t(label), options[key], (on) => change({ [key]: on }))),
  );
  if (at >= 0) into.querySelectorAll("input")[at]?.focus();
}

function drawMeter(meter: HTMLElement, bits: number | undefined): void {
  const strength = bits === undefined ? undefined : strengthOfLevel(levelForBits(bits));
  meter.hidden = !strength;
  meter.dataset.level = String(strength?.level ?? 0);
  meter.setAttribute("aria-label", strength?.label ?? "");
}

/** Copy and fill use only the value on screen, never a previous generation. */
function actions({ nonce, fail }: PanelHost) {
  let value: string | undefined;
  const copy = h("button", { type: "button", class: "btn tonal small wide", onclick: () => {
    if (value) void ask<boolean>({ type: "inlineCopy", nonce, value }).then((r) => {
      if (!r.ok) fail(r.error);
      else if (r.data) copy.textContent = t("copiedOnly");
    });
  } }, t("copy"));
  const fill = h("button", { type: "button", class: "btn filled small wide", onclick: () => {
    if (value) void ask({ type: "inlineGenerate", nonce, value }).then((r) => { if (!r.ok) fail(r.error); });
  } }, t("fill"));
  const show = (next: string | undefined) => {
    value = next;
    copy.disabled = fill.disabled = !next;
    copy.textContent = t("copy");
  };
  return { bar: h("div", { class: "row-actions" }, copy, fill), show };
}

/** Draws the panel in the list's place. The options are stored only while "Use as default" is on. */
export function openGenerator(host: PanelHost): void {
  let changed: PanelOptions | undefined;
  let save = false;
  let latest = 0;
  const output = h("output", { class: "mono pw break", "aria-live": "polite" }, "…");
  const meter = h("div", { class: "meter", role: "img" }, h("i"));
  const controls = h("div", { class: "panel-rows" });

  async function generate(): Promise<void> {
    const mine = ++latest;
    buttons.show(undefined); // never the value of options already changed
    const r = await ask<GeneratorPanel>({ type: "inlineGenerator", nonce: host.nonce, ...(changed ? { options: changed } : {}), save });
    if (mine !== latest || !panel.isConnected) return;
    if (!r.ok) return host.fail(r.error);
    output.replaceChildren(...colorize(r.data.value));
    drawMeter(meter, r.data.bits);
    if (type.value !== r.data.options.type) {
      type.value = r.data.options.type;
      type.dispatchEvent(new Event("input")); // withChevron's label follows
    }
    defaults.hidden = r.data.options.type === "pin"; // the panel never opens on a PIN
    drawControls(controls, r.data.options, change);
    buttons.show(r.data.value);
  }
  const change: Change = (patch) => {
    changed = { ...changed, ...patch };
    void generate();
  };

  const buttons = actions(host);
  const type = h("select", { "aria-label": t("generatorType"), onchange: (e: Event) => change({ type: typeOf(inputVal(e)) }) }, ...TYPES.map(([value, key]) => h("option", { value }, t(key))));
  const defaults = switchRow(t("useAsDefault"), false, (on) => { save = on; if (on) void generate(); });
  const panel = h(
    "div",
    { class: "gen-panel", role: "group", tabindex: "-1", "aria-label": t("generator") },
    h("div", { class: "row panel-top" }, iconButton("back", t("back"), host.back), withChevron(type), iconButton("refresh", t("regenerate"), () => void generate())),
    h("div", { class: "panel-value" }, output),
    meter,
    buttons.bar,
    controls,
    defaults,
  );
  host.app.replaceChildren(h("div", { class: "panel-scroll" }, panel));
  // The page sizes the frame (content.ts): it follows the panel, whose rows depend on the type.
  new ResizeObserver(() => { if (panel.isConnected) parent.postMessage({ menuHeight: panel.offsetHeight + 12 }, "*"); }).observe(panel);
  panel.focus();
  void generate();
}

// Generator tab UI: password / passphrase / PIN / username / identity / forwarded email alias controls.
import { ALIAS_INFO, ALIAS_VENDORS, type AliasField, type AliasSettings, type AliasVendor } from "../shared/alias.ts";
import { SUGGESTED_LISTS } from "../shared/wordlists.ts";
import { checkedOf, type Child, detailsOpen, firstFile, h, inputVal, plural, type Props, send, switchOf, t, withChevron, withReveal } from "./dom.ts";
import {
  aliasFieldPatch, aliasReadyFor, currentAliasVendor, decode, ensureGeneratorLoaded, generateAliasNow,
  genErrorBox, gst, historyScreen, importWordlist, isAliasVendor, makeSetter, metaLine, openHistory, pickWordlist,
  previewLength, regenerate, SEPARATORS, type GeneratorPick, type SetOpt,
} from "./generator-state.ts";
import { icon } from "./icons.ts";
import { startEdit } from "./vault-edit.ts";
import { actionRow } from "./vault-item-parts.ts";
import { colorize, copy, copyButton, copyOnClick, type Ctx, iconButton, progress, sectionTitle, st, str, topBar } from "./vault-shared.ts";

export { type GeneratorPick, resetGenerator, startGeneratorPick } from "./generator-state.ts";
export const generatorSubScreen = (): boolean => Boolean(gst.history);

const CHAR_SETS = [["uppercase", "A–Z"], ["lowercase", "a–z"], ["numbers", "0–9"], ["special", "!@#$%"]] as const;
const GEN_TYPES = [
  ["password", "typePassword"], ["passphrase", "typePassphrase"], ["pin", "typePin"],
  ["username", "username"], ["alias", "forwardedEmailShort"], ["identity", "typeIdentity"],
] as const;

/** A generated email address (an alias, a plus or catch-all address) or a plain username. */
const customFieldName = (value: string) => (value.includes("@") ? t("email") : t("username"));

// `sub` names what the option does in the characters themselves, set in the secret face so they look as they would.
const toggleOpt = (set: SetOpt, k: string, label: string, sub?: string) =>
  h(
    "label",
    { class: "row" },
    h("div", { class: "body" }, h("span", { class: "title" }, label), sub ? h("span", { class: "sub mono" }, sub) : null),
    switchOf(h("input", { type: "checkbox", checked: gst.gen[k] === true, onchange: (e: Event) => set(k, checkedOf(e)) })),
  );

// −/+ for exact values: a 5–128 slider is too coarse to hit one number.
function stepper(set: SetOpt, k: string, label: string, bounds: [number, number], badge?: HTMLElement): HTMLElement {
  const [min, max] = bounds;
  const v = Number(gst.gen[k]);
  return h(
    "span",
    { class: "stepper", role: "group", "aria-label": label },
    iconButton("remove", t("decrease", label), () => set(k, Math.max(min, v - 1)), { disabled: v <= min }),
    badge ?? h("span", { class: "value-badge" }, String(v)),
    iconButton("plus", t("increase", label), () => set(k, Math.min(max, v + 1)), { disabled: v >= max }),
  );
}

const stepRow = (set: SetOpt, k: string, label: string, bounds: [number, number]) =>
  h("div", { class: "row" }, h("div", { class: "body" }, h("span", { class: "title" }, label)), stepper(set, k, label, bounds));

function sliderOpt(set: SetOpt, k: string, label: string, bounds: [number, number], onLengthPreview?: (n: number) => void): HTMLElement {
  const [min, max] = bounds;
  const cur = Number(gst.gen[k]);
  // A number box, not a label: typing 64 beats dragging to it.
  const badge = h("input", {
    type: "number",
    class: "value-badge",
    min,
    max,
    value: String(cur),
    "aria-label": label,
    onchange: () => {
      const v = Math.round(Number(badge.value));
      set(k, Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : cur); // regenerate re-renders: clamped value, new minimums
    },
    onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") badge.blur(); },
  });
  const input = h("input", { type: "range", min, max, value: String(cur), "aria-label": label });
  // The filled part of the track is a CSS gradient driven by --fill.
  const paint = (v: number) => {
    const ratio = max === min ? 0 : (v - min) / (max - min);
    input.style.setProperty("--fill", `${Math.round(Math.min(Math.max(ratio, 0), 1) * 100)}%`);
  };
  paint(cur);
  input.addEventListener("input", () => {
    const v = Number(input.value);
    badge.value = String(v);
    paint(v);
    if (k === "length") onLengthPreview?.(v);
  });
  input.addEventListener("change", () => set(k, Number(input.value)));
  return h("div", { class: "row slider-row" }, h("div", { class: "body" }, h("span", { class: "title" }, label)), input, stepper(set, k, label, bounds, badge));
}

const textOpt = (set: SetOpt, k: string, label: string, props: Props = {}) =>
  h("label", { class: "row" }, h("div", { class: "body" }, h("span", { class: "title" }, label)), h("input", { ...props, value: str(gst.gen[k]), "aria-label": label, spellcheck: false, onchange: (e: Event) => set(k, inputVal(e)) }));

function passwordOptions(set: SetOpt, onLengthPreview: (n: number) => void): HTMLElement {
  const g = gst.gen;
  const onSets = CHAR_SETS.filter(([k]) => g[k] === true).length;
  const setChip = ([k, lbl]: (typeof CHAR_SETS)[number]) =>
    h("button", { type: "button", class: "chip", "aria-pressed": String(g[k] === true), disabled: g[k] === true && onSets === 1, onclick: () => set(k, g[k] !== true) }, lbl);
  return h(
    "div",
    { class: "group" },
    sliderOpt(set, "length", t("length"), [5, 128], onLengthPreview),
    h("div", { class: "row" }, h("div", { class: "body" }, h("span", { class: "title" }, t("include"))), h("div", { class: "chips", role: "group", "aria-label": t("include") }, ...CHAR_SETS.map(setChip))),
    toggleOpt(set, "avoidAmbiguous", t("avoidAmbiguous"), "l I O 0 1"), // what core-wasm generator.rs *_AMBIGUOUS leave out
    h(
      "details",
      { class: "row-details", open: gst.minimumsOpen, ontoggle: (e: Event) => (gst.minimumsOpen = detailsOpen(e)) },
      h("summary", { class: "row" }, h("div", { class: "body" }, h("span", { class: "title" }, t("minimums"))), icon("chevronDown")),
      g.uppercase === true ? stepRow(set, "minUppercase", t("minUppercase"), [0, 9]) : null,
      g.lowercase === true ? stepRow(set, "minLowercase", t("minLowercase"), [0, 9]) : null,
      g.numbers === true ? stepRow(set, "minNumber", t("minDigits"), [0, 20]) : null,
      g.special === true ? stepRow(set, "minSpecial", t("minSymbols"), [0, 20]) : null,
    ),
  );
}

function passphraseOptions(ctx: Ctx, set: SetOpt): HTMLElement {
  const g = gst.gen;
  const custom = gst.wordlist >= 100;
  // Common separators to pick from; typing one is the last resort.
  const sepCustom = gst.customSeparator || !SEPARATORS.some(([v]) => v === g.wordSeparator);
  const sepRow = h(
    "div",
    { class: "row" },
    h("div", { class: "body" }, h("span", { class: "title" }, t("separator"))),
    withChevron(
      h(
        "select",
        {
          "aria-label": t("separator"),
          onchange: (e: Event) => {
            const v = inputVal(e);
            gst.customSeparator = v === "custom";
            if (v === "custom") ctx.rerender();
            else set("wordSeparator", v);
          },
        },
        ...SEPARATORS.map(([v, key]) => h("option", { value: v, selected: !sepCustom && v === g.wordSeparator }, t(key))),
        h("option", { value: "custom", selected: sepCustom }, t("separatorCustom")),
      ),
    ),
  );
  return h(
    "div",
    { class: "group" },
    sliderOpt(set, "numWords", t("words"), [3, 20]),
    sepRow,
    sepCustom ? textOpt(set, "wordSeparator", t("separatorCustom"), { type: "text", class: "small-input", maxLength: 3, "data-autofocus": "1" }) : null,
    toggleOpt(set, "capitalize", t("capitalize")),
    toggleOpt(set, "includeNumber", t("includeNumber")),
    ...wordlistRows(ctx, custom),
    custom ? toggleOpt(set, "plainLetters", t("plainLetters"), "ç ğ ı ö ş ü → c g i o s u") : null,
  );
}

/** The list picker (built-in, a suggested list downloaded on pick, or the imported file) and the import button. */
function wordlistRows(ctx: Ctx, custom: boolean): HTMLElement[] {
  const source = custom ? str(gst.gen.wordlistSource) || "file" : "";
  const suggested = SUGGESTED_LISTS.some((l) => l.id === source);
  let note = t(suggested ? "wordlistSourceNote" : "wordlistTooShort");
  if (gst.wordlistBusy) note = t("wordlistDownloading");
  const picker = h(
    "select",
    { "aria-label": t("wordlist"), disabled: gst.wordlistBusy, onchange: (e: Event) => void pickWordlist(ctx, inputVal(e)) },
    h("option", { value: "", selected: source === "" }, t("wordlistDefault")),
    ...SUGGESTED_LISTS.map((l) => h("option", { value: l.id, selected: source === l.id }, t(l.label))),
    source === "file" ? h("option", { value: "file", selected: true, disabled: true }, t("wordlistCustom", String(gst.wordlist))) : null,
  );
  return [
    h("div", { class: "row" }, h("div", { class: "body" }, h("span", { class: "title" }, t("wordlist"))), withChevron(picker)),
    h(
      "div",
      { class: "row" },
      h("div", { class: "body" }, h("span", { class: "sub wrap" }, note)),
      h("label", { class: "btn text small" }, t("wordlistImport"), h("input", { type: "file", class: "sr-only", accept: ".txt,.wordlist,text/plain", disabled: gst.wordlistBusy, onchange: (e: Event) => void importWordlist(ctx, firstFile(e)) })),
    ),
  ];
}

function identityOptions(ctx: Ctx, set: SetOpt): HTMLElement {
  const g = gst.gen;
  const p = gst.identity;
  const line = (key: string, title: string, value: string, sub?: string) =>
    h("div", { class: "row" }, h("div", copyOnClick(ctx, `id.${key}`, () => value, title), h("span", { class: "label" }, title), h("span", { class: "value" }, value), sub ? h("span", { class: "sub" }, sub) : null), copyButton(ctx, `id.${key}`, value, t("copyField", title)));
  const country = h(
    "div",
    { class: "row" },
    h("div", { class: "body" }, h("span", { class: "title" }, t("field_country"))),
    withChevron(
      h(
        "select",
        { "aria-label": t("field_country"), onchange: (e: Event) => set("identityCountry", inputVal(e)) },
        h("option", { value: "", selected: !g.identityCountry }, t("anyCountry")),
        ...gst.identityCountries.map(([code, name]) => h("option", { value: code, selected: g.identityCountry === code }, name)),
      ),
    ),
  );
  return h(
    "div",
    { class: "stack" },
    p
      ? h("div", { class: "group" }, line("first", t("field_firstName"), p.firstName), line("last", t("field_lastName"), p.lastName), line("birth", t("birthDate"), p.birthDate, plural("ageYears", p.age)), line("user", t("field_username"), p.username), line("city", t("field_city"), p.city), line("country", t("field_country"), p.country))
      : null,
    h("div", { class: "group" }, country, stepRow(set, "identityMinAge", t("minAge"), [13, Number(g.identityMaxAge)]), stepRow(set, "identityMaxAge", t("maxAge"), [Number(g.identityMinAge), 99])),
  );
}

function aliasOptions(ctx: Ctx, set: SetOpt, vendor: AliasVendor): HTMLElement {
  const info = ALIAS_INFO[vendor];
  const saved = gst.alias;
  // `typing`: saved as it is typed, since closing the popup fires no change event and would lose a
  // pasted key. A re-render would take the focus, so that and any error wait for the change event.
  const save = (patch: Partial<AliasSettings>, typing = false) => {
    if (!saved) return;
    // gst.alias, not `saved`: a field typed into before the last re-render must not undo another.
    const next: AliasSettings = { ...(gst.alias ?? saved), ...patch, vendor };
    Object.assign(gst, { alias: next, generated: "", error: undefined });
    void send({ type: "setAliasSettings", settings: next }).then((r) => {
      if (typing) return;
      if (!r.ok) gst.error = r.error;
      ctx.rerender();
    });
  };
  const input = (field: AliasField, label: string, hint: string, props: Props) => {
    const el = h("input", { ...props, value: saved ? str(saved[field]) : "", disabled: !saved, "aria-label": label, spellcheck: false, autocomplete: "off", oninput: (e: Event) => save(aliasFieldPatch(field, inputVal(e)), true), onchange: (e: Event) => save(aliasFieldPatch(field, inputVal(e))) });
    return h(
      "div",
      { class: "row stack" },
      h("div", { class: "body" }, h("span", { class: "title" }, label), h("span", { class: "sub wrap" }, hint)),
      props.type === "password" ? withReveal(el) : el,
    );
  };
  const switchAlias = (v: string) => {
    if (!isAliasVendor(v)) return;
    Object.assign(gst, { alias: undefined, generated: "", error: undefined });
    set("aliasVendor", v);
  };
  const helpUrl = info.help;
  return h(
    "div",
    { class: "stack" },
    h(
      "div",
      { class: "group" },
      h(
        "div",
        { class: "row" },
        h("div", { class: "body" }, h("span", { class: "title" }, t("aliasService")), h("span", { class: "sub wrap" }, t("aliasServiceHint"))),
        withChevron(h("select", { "aria-label": t("aliasService"), onchange: (e: Event) => switchAlias(inputVal(e)) }, ...ALIAS_VENDORS.map((v) => h("option", { value: v, selected: v === vendor }, ALIAS_INFO[v].name)))),
      ),
      input("token", t("aliasApiKey"), t("aliasApiKeyHint"), { type: "password" }),
      info.fields.includes("domain") ? input("domain", t("aliasDomain"), t("aliasDomainHint"), { type: "text", placeholder: "example.com" }) : null,
      info.selfHost ? input("baseUrl", t("aliasBaseUrl"), t("aliasBaseUrlHint"), { type: "text", placeholder: info.baseUrl }) : null,
      info.fields.includes("prefix")
        ? h("label", { class: "row" }, h("div", { class: "body" }, h("span", { class: "title" }, t("aliasWebsitePrefix")), h("span", { class: "sub wrap" }, t("aliasWebsitePrefixHint"))), switchOf(h("input", { type: "checkbox", checked: saved?.prefix === true, disabled: !saved, "aria-label": t("aliasWebsitePrefix"), onchange: (e: Event) => save({ prefix: checkedOf(e) }) })))
        : null,
    ),
    helpUrl ? h("button", { type: "button", class: "btn text small add-page", onclick: () => void chrome.tabs.create({ url: helpUrl }) }, t("aliasGetToken", info.name), icon("external")) : null,
  );
}

function usernameOptions(set: SetOpt): HTMLElement {
  const g = gst.gen;
  const chip = (type: string, label: string) => h("button", { type: "button", class: "chip", "aria-pressed": String(g.usernameType === type), onclick: () => set("usernameType", type) }, label);
  let fields: Child[];
  if (g.usernameType === "plus" || g.usernameType === "subdomain") fields = [textOpt(set, "email", t("email"), { type: "email", disabled: gst.prefs !== "loaded" })];
  else if (g.usernameType === "catchall") fields = [textOpt(set, "domain", t("domain"), { placeholder: "example.com", disabled: gst.prefs !== "loaded" })];
  else fields = [toggleOpt(set, "capitalize", t("capitalize")), toggleOpt(set, "includeNumber", t("includeNumber"))];
  return h(
    "div",
    { class: "stack" },
    h("div", { class: "chips segmented", role: "group", "aria-label": t("usernameType") }, chip("word", t("usernameWord")), chip("plus", t("usernamePlus")), chip("catchall", t("usernameCatchAll")), chip("subdomain", t("usernameSubdomain"))),
    h("div", { class: "group" }, ...fields),
  );
}

function optionsPanel(ctx: Ctx, set: SetOpt, aliasVendor: AliasVendor, onLengthPreview: (n: number) => void): HTMLElement {
  switch (gst.gen.type) {
    case "password": return passwordOptions(set, onLengthPreview);
    case "passphrase": return passphraseOptions(ctx, set);
    case "pin": return h("div", { class: "group" }, sliderOpt(set, "pinLength", t("length"), [3, 12]));
    case "identity": return identityOptions(ctx, set);
    case "alias": return aliasOptions(ctx, set, aliasVendor);
    default: return usernameOptions(set);
  }
}

function generatedMeta(ctx: Ctx, copied: boolean): Child {
  if (!gst.generated) return null;
  const plain = copied || gst.gen.type === "username" || gst.gen.type === "alias" || gst.gen.type === "identity";
  return h(
    "div",
    { class: `generated-meta${copied ? " done" : ""}`, "aria-live": "polite" },
    copied ? icon("check") : null,
    plain ? h("span", {}, t(copied ? "copiedOnly" : "clickToCopy")) : h("span", {}, ...metaLine(gst.generated, gst.bits)),
    plain || gst.bits === undefined ? null : iconButton("info", t("bitsWhat"), () => ((gst.bitsInfo = !gst.bitsInfo), ctx.rerender()), { "aria-expanded": String(gst.bitsInfo), "aria-controls": "bits-info" }),
  );
}

/** What the bits mean, under the value while the info button is on. */
const bitsInfo = (): Child =>
  gst.bitsInfo && gst.bits !== undefined && gst.generated ? h("p", { id: "bits-info", class: "note bits-info" }, t("bitsInfo", String(Math.floor(gst.bits)))) : null;

function generatedCard(ctx: Ctx, output: HTMLElement, chunked: boolean, copyGenerated: () => void): Child {
  const g = gst.gen;
  if (g.type === "alias" && !gst.generated) return null;
  return h(
    "div",
    { class: "generated" },
    h(
      "div",
      { class: "generated-line" },
      // The value is the copy button (a click, or Enter and Space); the line under it says when it is copied.
      h(
        "div",
        {
          id: "generated-value", // kept focused across the re-render a copy makes (popup.ts swap)
          class: "generated-value",
          role: "button",
          tabindex: gst.generated ? "0" : "-1",
          "aria-disabled": String(!gst.generated),
          "aria-label": gst.generated ? t("copyField", t("generatedValue")) : t("generatedValue"),
          // Not on a value drawn in cells: its hover badge names the character's position there instead.
          title: gst.generated && !chunked ? t("copyField", t("generatedValue")) : undefined,
          onclick: () => { if (gst.generated && !getSelection()?.toString()) copyGenerated(); },
          onkeydown: (e: KeyboardEvent) => {
            if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ") || !gst.generated) return;
            e.preventDefault();
            copyGenerated();
          },
        },
        output,
      ),
      iconButton("refresh", t("regenerate"), () => void (g.type === "alias" ? generateAliasNow(ctx) : regenerate(ctx)), { class: "icon-btn sm", disabled: gst.aliasBusy }),
    ),
    generatedMeta(ctx, st.copied === "generated"),
    bitsInfo(),
  );
}

function generatorFooter(ctx: Ctx, pick: GeneratorPick | undefined, keep: (v: string) => void): Child {
  if (pick && gst.generated) {
    return h(
      "div",
      { class: `editor-footer${pick.addField ? " stack" : ""}` },
      h("button", { type: "button", class: "btn filled wide", onclick: () => (keep(gst.generated), pick.use(gst.generated)) }, icon("check"), t(pick.field === "password" ? "usePassword" : "useUsername")),
      // Named for what it is: custom fields fill page fields by id, name or label, so "Email" lands in an email box.
      pick.addField ? h("button", { type: "button", class: "btn tonal wide", onclick: () => (keep(gst.generated), pick.addField?.(customFieldName(gst.generated), gst.generated)) }, icon("plus"), t("addAsCustomField", customFieldName(gst.generated))) : null,
    );
  }
  if (pick) return null;
  if (gst.gen.type === "identity" && gst.identity) {
    const p = gst.identity;
    return h(
      "div",
      { class: "group" },
      actionRow("plus", t("createIdentityWithThis"), () => {
        ctx.goto("vault");
        // Bitwarden identities have no birth date: it goes in a custom field, with the age it gives today.
        startEdit(ctx, { type: 4, favorite: false, reprompt: 0, folderId: null, organizationId: null, name: `${p.firstName} ${p.lastName}`, identity: { firstName: p.firstName, lastName: p.lastName, username: p.username, city: p.city, country: p.country }, fields: [{ name: t("birthDate"), value: p.birthDate, type: 0, linkedId: null }, { name: t("age"), value: String(p.age), type: 0, linkedId: null }] }, {}, true);
      }),
    );
  }
  if (!gst.generated) return null;
  const gType = gst.gen.type;
  let key = "createLoginWithPassword";
  if (gType === "alias") key = "createLoginWithEmail";
  else if (gType === "username") key = "createLoginWithUsername";
  return h(
    "div",
    { class: "group" },
    actionRow("plus", t(key), () => {
      ctx.goto("vault");
      startEdit(ctx, undefined, { data: { [gType === "username" || gType === "alias" ? "username" : "password"]: gst.generated } });
    }),
  );
}

function aliasGenerateRow(ctx: Ctx, vendor: AliasVendor): Child {
  if (gst.gen.type !== "alias" || gst.generated) return null;
  if (aliasReadyFor(vendor)) return h("button", { type: "button", class: "btn filled wide", disabled: gst.aliasBusy, onclick: () => void generateAliasNow(ctx) }, t("generateEmail"));
  return h("p", { class: "caption" }, t("aliasNotConfigured"));
}

function suggestionsSection(ctx: Ctx): Child {
  if (!gst.suggestions.length) return null;
  return h(
    "div",
    { class: "stack" },
    sectionTitle(t("suggestions")),
    h(
      "div",
      { class: "group", role: "list" },
      ...gst.suggestions.map((v, i) =>
        h("div", { class: "row", role: "listitem" }, h("div", copyOnClick(ctx, `sug.${i}`, () => v, t("generatedValue")), h("span", { class: "title mono break pw" }, ...colorize(v))), copyButton(ctx, `sug.${i}`, v, t("copyField", t("generatedValue")))),
      ),
    ),
  );
}

function generatorHeader(ctx: Ctx, pick: GeneratorPick | undefined, set: SetOpt): HTMLElement {
  const allowedTypes = GEN_TYPES.filter((_, i) => !pick || (pick.field === "password" ? i < 3 : i === 3 || i === 4));
  // The type (one of six) is picked next to the title, as Chrome puts a page's one dropdown in its header.
  return topBar(
    pick ? iconButton("back", t("back"), () => pick.back()) : null,
    h("h1", { class: "grow" }, t("generator")),
    withChevron(h("select", { "aria-label": t("generatorType"), onchange: (e: Event) => set("type", inputVal(e)) }, ...allowedTypes.map(([v, key]) => h("option", { value: v, selected: gst.gen.type === v }, t(key))))),
    iconButton("history", t("generatorHistory"), () => void openHistory(ctx)),
  );
}

export function generatorScreen(ctx: Ctx, pick?: GeneratorPick): HTMLElement {
  if (gst.history) return historyScreen(ctx, gst.history);
  // The worker keeps the alias settings, encrypted (a token is a secret; no localStorage).
  const aliasVendor = currentAliasVendor();
  ensureGeneratorLoaded(ctx, aliasVendor);
  const g = gst.gen;
  g.email ||= ctx.email() ?? "";
  // A random string is drawn character by character (decode, live length); a passphrase or a name as text.
  const chunked = g.type === "password" || g.type === "pin";
  const keep = (value: string) => { if (g.type !== "identity") void send({ type: "generatorHistoryAdd", value }); };
  const copyGenerated = () => {
    void copy(ctx, gst.generated, "generated");
    keep(gst.generated);
  };
  const output = h("output", { class: g.type === "identity" ? "plain" : "mono pw", "aria-live": "off" }, ...(gst.generated ? colorize(gst.generated, chunked) : ["…"]));
  // Its length sizes the type (popup.css .generated output): as large as fits on one line, down to a floor.
  if (chunked) output.style.setProperty("--len", String(Array.from(gst.generated).length));
  if (chunked && gst.generated) decode(output, gst.generated);
  const set = makeSetter(ctx);
  return h(
    "div",
    { class: "page" },
    generatorHeader(ctx, pick, set),
    generatedCard(ctx, output, chunked, copyGenerated),
    optionsPanel(ctx, set, aliasVendor, (n) => { if (chunked && gst.generated) previewLength(output, n); }),
    aliasGenerateRow(ctx, aliasVendor),
    gst.aliasBusy ? progress() : null,
    suggestionsSection(ctx),
    generatorFooter(ctx, pick, keep),
    genErrorBox(),
  );
}

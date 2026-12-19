// Generator state, persistence, worker generation, alias settings, decode animation and history screen.
import { ALIAS_VENDORS, type AliasField, type AliasSettings, type AliasVendor, defaultAliasSettings, missingAliasFields } from "../shared/alias.ts";
import type { HistoryEntry } from "../shared/messages.ts";
import { downloadList, MIN_LIST_SIZE, SUGGESTED_LISTS } from "../shared/wordlists.ts";
import { type Child, errMsg, h, isRecord, motionOff, plural, send, t, when } from "./dom.ts";
import { icon } from "./icons.ts";
import { type FakeIdentity, fakeIdentity, type IdentityData } from "./identity-gen.ts";
import { levelForBits } from "../shared/strength.ts";
import { strength, strengthOfLevel } from "./vault-schema.ts";
import { charKind, colorize, copyButton, copyOnClick, type Ctx, iconButton, str, topBar } from "./vault-shared.ts";

export type Json = Record<string, unknown>;

export const GEN_DEFAULTS: Json = {
  type: "password", length: 20, lowercase: true, uppercase: true, numbers: true, special: true, avoidAmbiguous: false,
  minLowercase: 1, minUppercase: 1, minNumber: 2, minSpecial: 2,
  numWords: 5, wordSeparator: "-", capitalize: true, includeNumber: true, plainLetters: false, wordlistSource: "", pinLength: 4,
  usernameType: "word", email: "", domain: "", aliasVendor: "simplelogin", identityMinAge: 18, identityMaxAge: 65, identityCountry: "",
};

/** Digits and symbols scale with the length, about one in ten and never below one (20 → 2, 40 → 4). */
export const scaledMin = (length: number) => Math.max(1, Math.round(length / 10));
export const SEPARATORS = [["-", "sepHyphen"], [" ", "sepSpace"], [".", "sepPeriod"], [",", "sepComma"], ["_", "sepUnderscore"], ["", "sepNone"]] as const;

// Clear-text keys of older builds, moved into the encrypted store once (loadPrefs).
const LEGACY_OPTIONS = "genOptions";
const LEGACY_WORDLIST = "genWordlist";

interface GeneratorPrefs {
  options: Json;
  email: string;
  domain: string;
  /** Words in the custom passphrase list (0: the built-in list). The list itself stays in the service worker. */
  wordlist: number;
}

/** Names and cities per country, fetched the first time the identity generator opens (about 50 KB). */
let identityData: Promise<IdentityData> | undefined;

function isIdentityData(v: unknown): v is IdentityData {
  return isRecord(v) && Object.values(v).every((c) => isRecord(c) && typeof c.country === "string" && Array.isArray(c.female) && Array.isArray(c.male) && Array.isArray(c.last) && Array.isArray(c.cities));
}

function loadIdentityData(): Promise<IdentityData> {
  identityData ??= fetch("identity-data.json")
    .then(async (r) => {
      if (!r.ok) throw new Error(`identity-data.json: ${r.status}`);
      const json: unknown = await r.json();
      if (!isIdentityData(json)) throw new Error("identity-data.json: invalid format");
      return json;
    })
    .catch((e: unknown) => {
      identityData = undefined; // a later visit tries again
      throw e;
    });
  return identityData;
}

function legacy(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // no storage in framed pages
  }
}

function parseLegacyOptions(raw: string | null): Json {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return isRecord(v) ? v : {};
  } catch {
    return {};
  }
}

function clearLegacyStorage() {
  try {
    localStorage.removeItem(LEGACY_OPTIONS);
    localStorage.removeItem(LEGACY_WORDLIST);
  } catch {
    /* no storage */
  }
}

async function migrateLegacy(prefs: GeneratorPrefs): Promise<GeneratorPrefs> {
  const oldOptions = legacy(LEGACY_OPTIONS);
  const oldWords = legacy(LEGACY_WORDLIST);
  if (oldOptions === null && oldWords === null) return prefs;
  const { email, domain, ...options } = parseLegacyOptions(oldOptions);
  const moved = await send<GeneratorPrefs>({ type: "setGeneratorPrefs", options: { ...options, ...prefs.options }, email: prefs.email || str(email), domain: prefs.domain || str(domain) });
  const words = oldWords && !prefs.wordlist ? await send<GeneratorPrefs>({ type: "setWordlist", text: oldWords }) : undefined;
  // The clear-text copies go only once the encrypted ones are written.
  if (!moved.ok || (words && !words.ok)) return prefs;
  clearLegacyStorage();
  return words?.ok ? words.data : moved.data;
}

/**
 * The generator's options, address and word list are kept encrypted by the service worker (they tell how the
 * user's passwords are built), so they are read once per visit; what an older build left in localStorage moves over.
 */
export async function loadPrefs(ctx: Ctx) {
  gst.prefs = "loading";
  const r = await send<GeneratorPrefs>({ type: "generatorPrefs" });
  if (!r.ok) {
    gst.prefs = undefined;
    gst.error = r.error;
    return ctx.rerender();
  }
  const prefs = await migrateLegacy(r.data);
  gst.gen = { ...GEN_DEFAULTS, ...prefs.options, email: prefs.email, domain: prefs.domain };
  if (gst.pickType) gst.gen.type = gst.pickType;
  gst.pickType = undefined;
  // Saved minimums below what the length calls for (older builds kept 1 at any length) are raised.
  const scaled = scaledMin(Number(gst.gen.length));
  for (const k of ["minNumber", "minSpecial"]) gst.gen[k] = Math.max(Number(gst.gen[k]) || 0, scaled);
  gst.wordlist = prefs.wordlist;
  gst.prefs = "loaded";
  void regenerate(ctx);
}

type Generated = { value: string; bits: number | undefined };

/** One word per line; empty lines and lines starting with # ; - / are comments. */
function parseWordlist(text: string): string[] {
  const words = new Map<string, string>(); // case-blind, as the service worker counts them
  for (const line of text.split(/\r?\n/)) {
    const w = line.trim();
    if (w && w.length <= 24 && !/^[#;\-/]/.test(w)) words.set(w.toLowerCase(), w);
  }
  return [...words.values()].slice(0, 100_000);
}

/** What the worker gets; the service worker adds the custom word list for a passphrase. */
export function genOptions(): Json {
  const { email: _email, domain: _domain, ...o } = gst.gen;
  if (o.type === "pin") o.length = o.pinLength;
  if (o.type === "username") Object.assign(o, { email: gst.gen.email, domain: gst.gen.domain });
  return o;
}

interface GeneratorState {
  gen: Json;
  prefs: "loading" | "loaded" | undefined;
  wordlist: number;
  generated: string;
  /** What the service worker counted for `generated` from the options it used (shared/gen-bits.ts). */
  bits: number | undefined;
  bitsInfo: boolean;
  wordlistBusy: boolean;
  identity: FakeIdentity | undefined;
  identityCountries: [string, string][];
  alias: AliasSettings | undefined;
  aliasLoadingFor: AliasVendor | undefined;
  aliasBusy: boolean;
  suggestions: string[];
  history: HistoryEntry[] | undefined;
  error: string | undefined;
  customSeparator: boolean;
  pickType: string | undefined;
  minimumsOpen: boolean;
}

const freshGen = (): GeneratorState => ({
  gen: { ...GEN_DEFAULTS },
  prefs: undefined,
  wordlist: 0,
  generated: "",
  bits: undefined,
  bitsInfo: false,
  wordlistBusy: false,
  identity: undefined,
  identityCountries: [],
  alias: undefined,
  aliasLoadingFor: undefined,
  aliasBusy: false,
  suggestions: [],
  history: undefined,
  error: undefined,
  customSeparator: false,
  pickType: undefined,
  minimumsOpen: false,
});

export const gst: GeneratorState = freshGen();

export function resetGenerator(): void {
  const keepCountries = gst.identityCountries;
  const keepMinOpen = gst.minimumsOpen;
  Object.assign(gst, freshGen(), { identityCountries: keepCountries, minimumsOpen: keepMinOpen });
}

/** The edit form's generator: which field it fills, and how the value gets back to the form. */
export interface GeneratorPick {
  field: "password" | "username";
  use(value: string): void;
  /** Username only: keep the value in a custom field instead, which fills the page field of that name. */
  addField?(name: string, value: string): void;
  back(): void;
}

const PICK_TYPES: Record<GeneratorPick["field"], readonly string[]> = { password: ["password", "passphrase", "pin"], username: ["username", "alias"] };

/** Opens the generator on a type that fits the field, with a value made for it. */
export function startGeneratorPick(field: GeneratorPick["field"]): void {
  const allowed = PICK_TYPES[field];
  if (!allowed.includes(str(gst.gen.type))) gst.gen.type = allowed[0];
  // The saved options may still be on their way: they must not turn a username pick back into a password.
  if (gst.prefs !== "loaded") gst.pickType = str(gst.gen.type);
  Object.assign(gst, { generated: "", suggestions: [], error: undefined });
}

export const genErrorBox = (): Child => (gst.error ? h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, gst.error)) : null);

async function regenerateIdentity(ctx: Ctx) {
  // Made here: a made-up person is no secret, and the worker has nothing to add.
  try {
    const data = await loadIdentityData();
    if (gst.gen.type !== "identity") return;
    const p = fakeIdentity(data, str(gst.gen.identityCountry), Number(gst.gen.identityMinAge) || 18, Number(gst.gen.identityMaxAge) || 65);
    gst.identity = p;
    Object.assign(gst, { generated: `${p.firstName} ${p.lastName}`, suggestions: [], error: undefined });
    gst.identityCountries = Object.entries(data).map(([code, c]) => [code, c.country]);
  } catch (e) {
    gst.error = errMsg(e);
  }
  ctx.rerender();
}

const genType = () => gst.gen.type;

export async function regenerate(ctx: Ctx) {
  if (gst.prefs !== "loaded") return; // the saved options are not here yet
  if (genType() === "alias") {
    // Any option change or chip click lands here. It must not call the forwarding service: that
    // creates a real alias in the user's account. Only the generate / refresh buttons do (generateAliasNow).
    Object.assign(gst, { suggestions: [], error: undefined, generated: "" });
    return ctx.rerender();
  }
  if (genType() === "identity") return regenerateIdentity(ctx);
  const r = await send<Generated>({ type: "generate", options: genOptions() });
  Object.assign(gst, { generated: r.ok ? r.data.value : "", bits: r.ok ? r.data.bits : undefined, error: r.ok ? undefined : r.error, suggestions: [] });
  ctx.rerender();
  if (!r.ok || genType() !== "password") return;
  // Three ready-made variants next to the configured one: a short site-friendly one and two long ones.
  const variants = [{ length: 16, special: false }, { length: 24 }, { length: 32 }];
  const all = await Promise.all(variants.map((v) => send<Generated>({ type: "generate", options: { ...genOptions(), ...v } })));
  if (genType() !== "password") return;
  gst.suggestions = all.flatMap((x) => (x.ok ? [x.data.value] : []));
  ctx.rerender();
}

/**
 * One alias request at a time. The answer is dropped when the user has switched service meanwhile:
 * an address from the previous service must not be shown (or saved into a login) as the new one.
 */
export async function generateAliasNow(ctx: Ctx) {
  const alias = gst.alias;
  if (!alias || gst.aliasBusy || missingAliasFields(alias).length) return;
  gst.aliasBusy = true;
  ctx.rerender();
  try {
    const r = await send<string>({ type: "generateAlias", vendor: alias.vendor });
    if (gst.alias?.vendor !== alias.vendor) return;
    gst.generated = r.ok ? r.data : "";
    gst.error = r.ok ? undefined : r.error;
  } finally {
    gst.aliasBusy = false;
    ctx.rerender();
  }
}

export const isAliasVendor = (v: string): v is AliasVendor => (ALIAS_VENDORS as readonly string[]).includes(v);
export const currentAliasVendor = (): AliasVendor => {
  const raw = str(gst.gen.aliasVendor);
  return isAliasVendor(raw) ? raw : "simplelogin";
};
export const aliasFieldPatch = (field: AliasField, value: string): Partial<AliasSettings> => ({ [field]: value });
export const aliasReadyFor = (vendor: AliasVendor): boolean =>
  !!gst.alias && gst.alias.vendor === vendor && missingAliasFields(gst.alias).length === 0;

export function ensureGeneratorLoaded(ctx: Ctx, aliasVendor: AliasVendor) {
  if (gst.prefs === undefined && !gst.error) void loadPrefs(ctx);
  if (gst.prefs === "loaded" && gst.gen.type !== "alias" && !gst.generated && !gst.error) void regenerate(ctx);
  if (gst.gen.type === "alias" && gst.alias === undefined && gst.aliasLoadingFor !== aliasVendor) void loadAlias(ctx, aliasVendor);
}

export type SetOpt = (k: string, v: unknown) => void;

export function makeSetter(ctx: Ctx): SetOpt {
  return (k, v) => {
    gst.gen[k] = v;
    if (k === "length") gst.gen.minNumber = gst.gen.minSpecial = scaledMin(Number(v));
    const { email, domain, ...options } = gst.gen;
    const change = k === "email" || k === "domain" ? { email: str(email), domain: str(domain) } : { options };
    void send({ type: "setGeneratorPrefs", ...change }).then((r) => {
      if (r.ok) return;
      gst.error = r.error;
      ctx.rerender();
    });
    void regenerate(ctx);
  };
}

export async function loadAlias(ctx: Ctx, vendor: AliasVendor) {
  gst.aliasLoadingFor = vendor;
  const r = await send<AliasSettings>({ type: "aliasSettings", vendor });
  if (gst.aliasLoadingFor !== vendor) return; // another service was selected meanwhile
  gst.aliasLoadingFor = undefined;
  if (str(gst.gen.aliasVendor) !== vendor) return;
  // Even a failed read leaves a value, so the screen does not request it again on every render.
  gst.alias = r.ok ? r.data : defaultAliasSettings(vendor);
  if (!r.ok) gst.error = r.error;
  ctx.rerender();
}

/** Stores a list ("" for the built-in one) and remembers where it came from, for the list picker. */
async function saveWordlist(ctx: Ctx, text: string, source: string) {
  const r = await send<GeneratorPrefs>({ type: "setWordlist", text });
  if (!r.ok) return ((gst.error = r.error), ctx.rerender());
  gst.wordlist = r.data.wordlist;
  gst.error = undefined;
  makeSetter(ctx)("wordlistSource", source); // saves the options and regenerates
}

export async function importWordlist(ctx: Ctx, file: File | undefined) {
  if (!file) return;
  const words = parseWordlist(await file.slice(0, 2 * 1024 * 1024).text());
  if (words.length < MIN_LIST_SIZE) return ((gst.error = t("wordlistTooShort")), ctx.rerender());
  await saveWordlist(ctx, words.join("\n"), "file");
}

/** The picker: "" is the built-in list, else a suggested list's id, downloaded now (shared/wordlists.ts). */
export async function pickWordlist(ctx: Ctx, id: string) {
  const list = SUGGESTED_LISTS.find((l) => l.id === id);
  if (!list) return saveWordlist(ctx, "", "");
  gst.wordlistBusy = true;
  ctx.rerender();
  const text = await downloadList(list).catch(() => undefined);
  gst.wordlistBusy = false;
  if (text === undefined) return ((gst.error = t("wordlistDownloadFailed")), ctx.rerender());
  // Off by default (a list imported before it keeps working); a suggested list turns it on, saved with the source.
  gst.gen.plainLetters = true;
  await saveWordlist(ctx, parseWordlist(text).join("\n"), id);
}

export async function openHistory(ctx: Ctx) {
  const r = await send<HistoryEntry[]>({ type: "generatorHistory" });
  if (r.ok) gst.history = r.data;
  else gst.error = r.error;
  ctx.rerender();
}

export function historyScreen(ctx: Ctx, list: HistoryEntry[]): HTMLElement {
  const close = () => ((gst.history = undefined), ctx.rerender());
  const clear = () => {
    void send({ type: "generatorHistoryClear" }).then((r) => {
      if (!r.ok) return;
      gst.history = [];
      ctx.rerender();
    });
  };
  return h(
    "div",
    { class: "page" },
    topBar(
      iconButton("back", t("back"), close),
      h("h1", { class: "grow" }, t("generatorHistory")),
      list.length ? h("button", { type: "button", class: "btn text small", onclick: clear }, t("clear")) : null,
    ),
    list.length
      ? h(
          "div",
          { class: "group", role: "list" },
          ...list.map((e, i) =>
            h(
              "div",
              { class: "row", role: "listitem" },
              h("div", copyOnClick(ctx, `hist.${i}`, () => e.value, t("generatedValue")), h("span", { class: "title mono break pw" }, ...colorize(e.value, false)), h("span", { class: "sub" }, when(e.date))),
              copyButton(ctx, `hist.${i}`, e.value, t("copyField", t("generatedValue"))),
            ),
          ),
        )
      : h("div", { class: "empty" }, icon("history"), h("strong", {}, t("generatorHistoryEmpty"))),
    genErrorBox(),
  );
}

/**
 * The value last decoded on screen and when it started: a re-render mid-way (the suggestions arriving) carries the
 * decode on in the new element, and one after it (a copy, a toggle) shows the value settled.
 */
let decoded = "";
let decodedAt = 0;
const POOLS = { d: "0123456789", s: "!@#$%^&*?+=~", "": "abcdefghijkmnopqrstuvwxyz" } as const;
const pickChar = (pool: string) => pool[Math.floor(Math.random() * pool.length)] ?? "a";

/**
 * A new value decodes into place: each character runs through look-alikes of its own kind (digit, symbol, letter of
 * its case), then lands, left to right. Decoration only: the value itself is in gst.generated from the start.
 */
export function decode(out: HTMLElement, value: string) {
  if (value !== decoded) {
    decoded = value;
    decodedAt = performance.now();
  }
  const cells = [...out.querySelectorAll<HTMLElement>(".c")];
  const start = decodedAt;
  // Lands left to right within about half a second, whatever the length.
  const step = Math.min(16, 320 / Math.max(cells.length, 1));
  if (motionOff() || performance.now() - start >= 120 + cells.length * step) return;
  const finals = cells.map((c) => c.textContent);
  let last = 0;
  const tick = (now: number) => {
    if (!out.isConnected) return;
    const shuffle = now - last >= 45; // a few changes a second reads as decoding; every frame is flicker
    if (shuffle) last = now;
    let busy = false;
    for (const [i, c] of cells.entries()) {
      const f = finals[i] ?? "";
      if (now - start >= 120 + i * step) {
        if (c.textContent !== f) {
          c.textContent = f;
          c.classList.add("landed");
        }
        continue;
      }
      busy = true;
      if (!shuffle) continue;
      const r = pickChar(POOLS[charKind(f)]);
      c.textContent = f !== f.toLowerCase() ? r.toUpperCase() : r;
    }
    if (busy) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/**
 * The value's one quiet line: its strength, how long it is, and its digits and symbols in the inks they are drawn
 * in, so the line is also the key to the colors above it.
 */
export function metaLine(value: string, bits: number | undefined): Child[] {
  const chars = Array.from(value);
  const digits = chars.filter((c) => charKind(c) === "d").length;
  const symbols = chars.filter((c) => charKind(c) === "s").length;
  // The generator's own count when there is one: a pattern guess rates a passphrase by its letters, far too high.
  const s = bits === undefined ? strength(value) : strengthOfLevel(levelForBits(bits));
  const parts: Child[] = [
    h("span", { class: "strength", "data-level": String(s.level) }, s.label),
    bits === undefined ? null : t("bitsCount", String(Math.floor(bits))),
    plural("charCount", chars.length),
    digits ? h("span", { class: "d" }, plural("digitCount", digits)) : null,
    symbols ? h("span", { class: "s" }, plural("symbolCount", symbols)) : null,
  ].filter(Boolean);
  return parts.flatMap((p, i) => (i ? [" · ", p] : [p]));
}

let rolling: ReturnType<typeof setInterval> | undefined;
const anyGlyph = () => pickChar(POOLS[""]);

/**
 * While the length is dragged the value follows the thumb: it loses characters from its end or gains places that
 * roll, faint, until the release brings the real value (set → regenerate → decode). Nothing here is the secret.
 */
export function previewLength(out: HTMLElement, n: number) {
  const cells = out.querySelectorAll(".c");
  for (let i = cells.length - 1; i >= n; i--) cells[i]?.remove();
  for (let i = cells.length; i < n; i++) out.append(h("span", { class: "c rolling" }, motionOff() ? "·" : anyGlyph()));
  out.style.setProperty("--len", String(n));
  // The line under it counts along; the release re-renders it whole (strength, digits, symbols).
  const meta = out.closest(".generated")?.querySelector(".generated-meta > span:last-child");
  if (meta) meta.textContent = plural("charCount", n);
  if (rolling || motionOff()) return;
  rolling = setInterval(() => {
    const places = document.querySelectorAll<HTMLElement>(".generated .c.rolling");
    if (!places.length) {
      clearInterval(rolling);
      rolling = undefined;
      return;
    }
    for (const c of places) c.textContent = anyGlyph();
  }, 70);
}

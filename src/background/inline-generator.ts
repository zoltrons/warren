// The inline menu's generator panel, behind the wand in its footer (ui/menu-generator.ts).
import { GEN_DEFAULTS, generatorBits, scaledMin } from "../shared/gen-bits.ts";
import type { GeneratorPanel, PanelOptions } from "../shared/generator-panel.ts";
import { type PasswordConstraints, ruleOptions } from "../shared/password-rules.ts";
import { coreCall } from "./core.ts";
import { type GeneratorPrefs, generatorPrefs, setGeneratorPrefs, withWordlist } from "./private.ts";
import { applyOrgGenPolicy } from "./store.ts";

/** The saved options with the panel's changes; a new length brings its own minimums, as in the popup's generator. */
function withChanges(saved: GeneratorPrefs["options"], change: PanelOptions): GeneratorPrefs["options"] {
  const base = { ...GEN_DEFAULTS, ...saved };
  const next: GeneratorPrefs["options"] = { ...base, ...change };
  if (next.length !== base.length) next.minNumber = next.minSpecial = scaledMin(Number(next.length));
  // Both switches off on "digits only" settings would leave nothing to draw from.
  if (![next.uppercase, next.lowercase, next.numbers, next.special].includes(true)) next.lowercase = true;
  return next;
}

/** A passphrase does not fit a form with rules; the panel opens on nothing else but these two. */
const openingType = (mine: GeneratorPrefs["options"], ruled: boolean) => (mine.type === "passphrase" && !ruled ? "passphrase" : "password");

/**
 * A value for the panel, with the options it was made from. The user's settings, within what the form accepts: its
 * length always, its character classes until the user picks some. Classes the generator cannot meet are dropped (the
 * site may refuse the password, but the user still gets one). `save` keeps the user's own choice, not the site's limits.
 */
export async function generatorPanel(limits: PasswordConstraints | undefined, change: PanelOptions, save: boolean): Promise<GeneratorPanel> {
  const { options: saved } = await generatorPrefs();
  const mine = withChanges(saved, change);
  if (save && change.type !== "pin") await setGeneratorPrefs({ options: mine });
  const site = limits && ruleOptions(limits, Number(mine.length));
  const type = change.type ?? openingType(mine, site !== undefined);
  const allowed = await applyOrgGenPolicy(withChanges(mine, { type, length: site?.length ?? Number(mine.length) }));
  const generate = async (o: Record<string, unknown>): Promise<GeneratorPanel> => {
    const value = await coreCall<string>({ op: "generate", options: o });
    const bits = generatorBits(o);
    return { value, ...(bits === undefined ? {} : { bits }), options: panelView(type, { ...allowed, ...o, length: type === "pin" ? allowed.length : o.length }) };
  };
  const plain = async () => generate(type === "pin" ? { ...allowed, length: allowed.pinLength } : await withWordlist(allowed));
  if (!site || allowed.type !== "password" || (change.numbers ?? change.special) !== undefined) return plain();
  return generate(await applyOrgGenPolicy({ ...allowed, minLowercase: 1, minUppercase: 1, minNumber: 1, minSpecial: 1, ...site })).catch(plain);
}

const panelView = (type: GeneratorPanel["options"]["type"], o: Record<string, unknown>): GeneratorPanel["options"] => ({
  type, length: Number(o.length), numWords: Number(o.numWords), pinLength: Number(o.pinLength),
  numbers: o.numbers === true, special: o.special === true, capitalize: o.capitalize === true, includeNumber: o.includeNumber === true,
});

/** Generates a password for a form's website constraints while preserving the active organization policy. */
export const generateForConstraints = async (limits?: PasswordConstraints): Promise<string> => (await generatorPanel(limits, {}, false)).value;

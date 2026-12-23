// The inline menu's generator panel (ui/menu-generator.ts <-> background/inline-generator.ts).
import { bool, type Infer, literal, num, obj, opt } from "./validate.ts";

export const panelOptions = obj({
  type: opt(literal("password", "passphrase", "pin")), length: opt(num), numWords: opt(num), pinLength: opt(num),
  numbers: opt(bool), special: opt(bool), capitalize: opt(bool), includeNumber: opt(bool),
});
/** What the panel lets the user change. */
export type PanelOptions = Infer<typeof panelOptions>;
export interface GeneratorPanel { value: string; bits?: number; options: Required<PanelOptions> }

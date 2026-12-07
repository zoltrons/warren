// "Pick from page" in the item editor. The popup closes as soon as the user clicks the page, so its unsaved
// draft waits in the offscreen worker, where decrypted items live and a lock drops it.
import { activeTab } from "./autofill.ts";
import { httpUrl } from "../shared/url.ts";
import { UserError } from "./account.ts";
import { coreCall } from "./core.ts";
import { analyzeFocus } from "./engine.ts";
import { assertEpoch, lockEpoch } from "./lock.ts";
import { repromptPending } from "./reprompt.ts";
import { asObject } from "../shared/validate.ts";
import type { CollectedPageDetails } from "../shared/messages.ts";
import { getSession, updateSession } from "./store.ts";

export interface PickedField {
  name: string;
  fieldType: string;
  label?: string;
  /** What the engine thinks it holds. Page-controlled, like the rest: it only sets a default the user sees. */
  autofillType?: string;
}

/** `dropped`: there was a draft, of a flagged item outside its re-prompt grant; the popup says it is gone. */
type FieldPick = { draft: string; field?: PickedField } | { dropped: true };

const inFrames = (tabId: number, type: "pickerStart" | "pickerStop") => chrome.tabs.sendMessage(tabId, { type });

export async function startFieldPicker(draft: string, panel: boolean): Promise<null> {
  // A lock while the page is set up: the draft (decrypted values) must not move into a new worker after it.
  const epoch = lockEpoch();
  const tab = await activeTab();
  const tabId = tab?.id;
  if (tabId === undefined || !httpUrl(tab)) throw new UserError("invalid", chrome.i18n.getMessage("pickFieldNoPage"));
  try {
    await inFrames(tabId, "pickerStart");
  } catch {
    // Opened before the extension was installed or updated: its frames have no content script yet.
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["page.js", "content.js"] }).catch(() => {
      throw new UserError("invalid", chrome.i18n.getMessage("pickFieldNoPage"));
    });
    await inFrames(tabId, "pickerStart");
  }
  await coreCall({ op: "stashDraft", draft }, () => assertEpoch(epoch));
  assertEpoch(epoch);
  await updateSession({ picker: { tabId, panel } });
  return null;
}

/** From the frame the user picked in; an empty name is Escape. The other frames stop too. */
export async function finishFieldPicker(tabId: number, pick: { name: string; fieldType: string; label?: string; details?: CollectedPageDetails }): Promise<void> {
  const epoch = lockEpoch();
  const { picker } = await getSession();
  if (picker?.tabId !== tabId) return;
  // A field the engine cannot read is still the user's pick: it just gets no suggestion.
  const autofillType = pick.details ? await analyzeFocus(pick.details).then((a) => a.autofillType, () => undefined) : undefined;
  const field: PickedField | undefined = pick.name ? { name: pick.name, fieldType: pick.fieldType, label: pick.label, autofillType } : undefined;
  if (epoch !== lockEpoch()) return; // a lock ended the picker meanwhile
  await updateSession({ picker: { ...picker, done: true, field } });
  await inFrames(tabId, "pickerStop").catch(() => undefined);
  if (picker.panel) await chrome.runtime.sendMessage({ type: "pickerDone" }).catch(() => undefined);
  else await chrome.action.openPopup().catch(() => undefined); // if refused, the draft waits for the next open
}

/**
 * One-shot, whenever the popup opens: the draft to go back to, after a pick or a popup closed with unsaved edits
 * (stashDraft). Opening it also ends a picker still running.
 */
export async function takeFieldPick(): Promise<FieldPick | null> {
  const { picker } = await getSession();
  if (picker) {
    await updateSession({ picker: undefined });
    if (!picker.done) await inFrames(picker.tabId, "pickerStop").catch(() => undefined);
  }
  const draft = await coreCall<string | null>({ op: "takeDraft" });
  if (!draft) return null;
  // A flagged item's secrets come back only within its re-prompt grant: an editor closed long ago, or a clone of a
  // flagged item (no id, so never granted), is dropped rather than shown without asking.
  const base = asObject(asObject(JSON.parse(draft))?.draft)?.base;
  if (repromptPending(asObject(base))) return { dropped: true };
  return { draft, field: picker?.done ? picker.field : undefined };
}

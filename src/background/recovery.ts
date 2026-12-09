// "Save selection to Warren": recovery codes (or any text) selected on a site's page go into that site's login notes.
import type { VaultItem } from "../shared/messages.ts";
import { asChecklist } from "../shared/markdown.ts";
import { coreCall } from "./core.ts";
import { msg } from "./errors.ts";
import { repromptPending } from "./reprompt.ts";
import { save } from "./vault.ts";

/** Selection text is page-controlled: kept to what a page of recovery codes needs. */
const MAX_SELECTION = 4000;

/**
 * Appends the selection as a checklist to the site's one editable login; with none or several, a new secure note
 * named for the site holds it instead (no guessing which account the codes belong to).
 */
export async function saveSelection(url: URL, text: string, logins: VaultItem[]): Promise<void> {
  if (!text.trim()) return;
  const block = `${msg("savedFromPage", url.hostname, new Date().toLocaleDateString(chrome.i18n.getUILanguage()))}\n${asChecklist(text.slice(0, MAX_SELECTION))}`;
  const editable = logins.filter((i) => i.type === 1 && !i.readOnly && !repromptPending(i));
  const [only] = editable;
  let name = msg("notesFor", url.hostname);
  if (editable.length === 1 && only) {
    const item = await coreCall<Record<string, unknown>>({ op: "getCipher", id: only.id });
    const notes = typeof item.notes === "string" && item.notes ? `${item.notes}\n\n${block}` : block;
    await save({ ...item, notes });
    name = only.name;
  } else {
    await save({ type: 2, name, notes: block, secureNote: { type: 0 } });
  }
  await chrome.notifications.create({ type: "basic", iconUrl: "icons/warren-128.png", title: msg("selectionSaved"), message: name });
}

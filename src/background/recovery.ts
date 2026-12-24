// Page text into the vault: selected recovery codes into the site's login notes, and made-up answers to security
// questions kept on the site's login.
import { isDirect, type VaultItem } from "../shared/messages.ts";
import { asChecklist } from "../shared/markdown.ts";
import { asObject } from "../shared/validate.ts";
import { coreCall } from "./core.ts";
import { fillActiveField, focusClickedField } from "./engine.ts";
import { lockEpoch } from "./lock.ts";
import { withWordlist } from "./private.ts";
import { msg } from "./errors.ts";
import { repromptPending } from "./reprompt.ts";
import { save } from "./vault.ts";
import { addGeneratorHistory } from "./seal.ts";

/** Selection text is page-controlled: kept to what a page of recovery codes needs. */
const MAX_SELECTION = 4000;

/**
 * The login's custom fields with `name` holding `value` as a hidden field. A hidden field of that name is replaced, not
 * joined: a fill uses the first field a page box matches, so a second answer to the same question would never be
 * typed. The save keeps the old one in the item's password history. That history takes hidden fields only, and the page
 * chose the name: a field of another type stays, and the answer goes under the next free name ("name (2)").
 */
export function withAnswer(fields: unknown, name: string, value: string): unknown[] {
  const raw: unknown[] = Array.isArray(fields) ? fields : [];
  const list = raw.map((f) => asObject(f)).filter((f) => f !== undefined);
  const taken = new Set(list.filter((f) => Number(f.type) !== 1).map((f) => f.name));
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${name} (${n})`;
  return [...list.filter((f) => f.name !== free), { name: free, value, type: 1, linkedId: null }];
}

const notify = (title: string, message: string) => chrome.notifications.create({ type: "basic", iconUrl: "icons/warren-128.png", title, message });

/** The site's one login the user can change, or none when there is no such login or several (which account?). */
function onlyEditable(logins: VaultItem[]): VaultItem | undefined {
  // Never one matched only through a regular expression or an equivalent domain: such a page may be any site (as in save-bar.ts).
  const editable = logins.filter((i) => i.type === 1 && !i.readOnly && isDirect(i) && !repromptPending(i));
  return editable.length === 1 ? editable[0] : undefined;
}

/**
 * "Make up a security answer": three random words for a "mother's maiden name" box, which then guards nothing a
 * search can find. Kept in the generator history, typed into the right-clicked field, and then saved as a hidden
 * custom field named for the question on the site's one login.
 */
export async function securityAnswer(tab: { id: number; url: URL }, frameId: number, logins: VaultItem[]): Promise<void> {
  const epoch = lockEpoch(); // a lock from here on: nothing is typed
  const asked: unknown = await chrome.tabs.sendMessage(tab.id, { type: "clickedFieldName" }, { frameId }).catch(() => "");
  const question = (typeof asked === "string" && asked.trim().slice(0, 200)) || msg("securityAnswer");
  const answer = await coreCall<string>({ op: "generate", options: await withWordlist({ type: "passphrase", numWords: 3, wordSeparator: " ", capitalize: false, includeNumber: false }) });
  await addGeneratorHistory(answer);
  // Typed first: an answer the site never got must not be saved as the answer (it stays in the generator history).
  const typed = (await focusClickedField(tab.id, frameId)) && (await fillActiveField(tab.id, frameId, { origin: tab.url.origin, value: answer, epoch, password: true })).filled;
  if (!typed) throw new Error(msg("answerNotTyped"));
  const login = onlyEditable(logins);
  if (login) {
    const item = await coreCall<Record<string, unknown>>({ op: "getCipher", id: login.id });
    await save({ ...item, fields: withAnswer(item.fields, question, answer) });
  }
  await notify(msg(login ? "answerSaved" : "answerInHistory"), login ? `${login.name}: ${question}` : question);
}

/**
 * Appends the selection as a checklist to the site's one editable login; with none or several, a new secure note
 * named for the site holds it instead (no guessing which account the codes belong to).
 */
export async function saveSelection(url: URL, text: string, logins: VaultItem[]): Promise<void> {
  if (!text.trim()) return;
  // Cut short, a list of codes would lose its last ones without a word: the user selects less instead.
  if (text.length > MAX_SELECTION) throw new Error(msg("selectionTooLong", String(MAX_SELECTION)));
  const block = `${msg("savedFromPage", url.hostname, new Date().toLocaleDateString(chrome.i18n.getUILanguage()))}\n${asChecklist(text)}`;
  const only = onlyEditable(logins);
  let name = msg("notesFor", url.hostname);
  if (only) {
    const item = await coreCall<Record<string, unknown>>({ op: "getCipher", id: only.id });
    const notes = typeof item.notes === "string" && item.notes ? `${item.notes}\n\n${block}` : block;
    await save({ ...item, notes });
    name = only.name;
  } else {
    await save({ type: 2, name, notes: block, secureNote: { type: 0 } });
  }
  await notify(msg("selectionSaved"), name);
}

// Address bar: "w <words>" lists the unlocked vault's logins with a website; Enter opens the one picked.
import type { VaultItem, VaultList } from "../shared/messages.ts";
import { byRelevance, folded, itemFlags, matchesQuery, parseQuery } from "../shared/search.ts";
import { httpUrl, website } from "../shared/url.ts";
import { coreCall } from "./core.ts";
import { ensureLoaded, isUnlocked } from "./vault.ts";

const MAX = 6;

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Logins with an http(s) website that match the query (same search language as the popup), best first. */
export async function omniboxMatches(text: string, unlocked: boolean): Promise<{ item: VaultItem; url: string }[]> {
  if (!text.trim() || !unlocked) return [];
  await ensureLoaded();
  const clauses = parseQuery(text);
  // The bare list, as for a page's matches: list() would also decrypt usage data, on every keystroke.
  const list = await coreCall<VaultList>({ op: "listVault" });
  const folders = new Map(list.folders.map((f) => [f.id, f.name]));
  const hits = list.items.flatMap((item) => {
    const url = item.uris.map((u) => website(u)?.href).find(Boolean);
    // As the popup searches, but `is:duplicate` (it needs the whole list) and the type in English only (logins alone have websites).
    const s = folded({ name: item.name, sub: item.sub, uris: item.uris, folder: folders.get(item.folderId ?? "") ?? "", type: ["login"], flags: itemFlags(item) });
    return url && matchesQuery(clauses, s) ? [{ item, url, name: item.name }] : [];
  });
  // One row per address (a row's `content` is what Enter opens, and must be unique), the best-ranked login for it.
  const seen = new Set<string>();
  return byRelevance(hits, text).filter(({ url }) => !seen.has(url) && seen.add(url)).slice(0, MAX);
}

export async function omniboxSuggest(text: string, suggest: (s: chrome.omnibox.SuggestResult[]) => void): Promise<void> {
  // The grey first row says what Enter does, or why nothing is listed.
  const unlocked = await isUnlocked();
  await chrome.omnibox.setDefaultSuggestion({ description: xml(chrome.i18n.getMessage(unlocked ? "omniboxHint" : "omniboxLocked")) });
  // Never an item id in the URL, where the site's scripts could read it.
  const rows = await omniboxMatches(text, unlocked);
  // A lock while the list was on its way: its names stay out of the address bar.
  if (rows.length && !(await isUnlocked())) return suggest([]);
  suggest(rows.map(({ item, url }) => ({ content: url, description: `${xml(item.name)}${item.sub ? ` <dim>${xml(item.sub)}</dim>` : ""} <url>${xml(new URL(url).host)}</url>` })));
}

/** A picked row carries its URL; typed text opens the best match. Only http(s) addresses are ever opened. */
export async function omniboxOpen(text: string, disposition: `${chrome.omnibox.OnInputEnteredDisposition}`): Promise<void> {
  const url = httpUrl({ url: text })?.href ?? (await omniboxMatches(text, await isUnlocked()))[0]?.url;
  if (!url) return;
  if (disposition === "currentTab") await chrome.tabs.update({ url });
  else await chrome.tabs.create({ url, active: disposition === "newForegroundTab" });
}

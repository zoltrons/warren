// Address bar: "w <words>" lists the unlocked vault's logins with a website; Enter opens the one picked.
import type { VaultItem } from "../shared/messages.ts";
import { byRelevance, folded, matchesQuery, parseQuery } from "../shared/search.ts";
import { httpUrl } from "../shared/url.ts";
import { isUnlocked, list } from "./vault.ts";

const MAX = 6;

/** A saved website as an http(s) URL; Bitwarden allows a bare host ("github.com"), which means https. */
const website = (u: string) => httpUrl({ url: /^[a-z][\w+.-]*:/i.test(u) ? u : `https://${u}` })?.href;

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Logins with an http(s) website that match the query (same search language as the popup), best first. */
export async function omniboxMatches(text: string): Promise<{ item: VaultItem; url: string }[]> {
  if (!text.trim() || !(await isUnlocked())) return [];
  const clauses = parseQuery(text);
  const hits = (await list()).items.flatMap((item) => {
    const url = item.uris.map(website).find(Boolean);
    const s = folded({ name: item.name, sub: item.sub, uris: item.uris, folder: "", type: [], flags: [] });
    return url && matchesQuery(clauses, s) ? [{ item, url, name: item.name }] : [];
  });
  return byRelevance(hits, text).slice(0, MAX);
}

export async function omniboxSuggest(text: string, suggest: (s: chrome.omnibox.SuggestResult[]) => void): Promise<void> {
  // The grey first row says what Enter does, or why nothing is listed.
  await chrome.omnibox.setDefaultSuggestion({ description: xml(chrome.i18n.getMessage((await isUnlocked()) ? "omniboxHint" : "omniboxLocked")) });
  const hits = await omniboxMatches(text);
  // `content` must be unique per row: a second login on the same site gets its id as a fragment.
  const seen = new Set<string>();
  suggest(hits.map(({ item, url }) => {
    const content = seen.has(url) ? `${url}#${item.id}` : url;
    seen.add(url);
    return { content, description: `${xml(item.name)}${item.sub ? ` <dim>${xml(item.sub)}</dim>` : ""} <url>${xml(new URL(url).host)}</url>` };
  }));
}

/** A picked row carries its URL; typed text opens the best match. Only http(s) addresses are ever opened. */
export async function omniboxOpen(text: string, disposition: `${chrome.omnibox.OnInputEnteredDisposition}`): Promise<void> {
  const url = httpUrl({ url: text })?.href ?? (await omniboxMatches(text))[0]?.url;
  if (!url) return;
  if (disposition === "currentTab") await chrome.tabs.update({ url });
  else await chrome.tabs.create({ url, active: disposition === "newForegroundTab" });
}

// In-app notices: what happened while the popup was closed (a passkey added on its own, passwords found in a data
// breach, an emergency access request). The popup's bell lists them until the user dismisses them; important ones
// also raise a system notification. Kept in storage.session (memory, gone at browser restart) and dropped at logout.
// They name items by id, never by a decrypted name: the popup looks names up in its own unlocked list.
import type { Notice, NoticeBody } from "../shared/types.ts";
import { type getSession, updateSession } from "./store.ts";

export const MAX_NOTICES = 30;
/** System notifications for a notice carry this prefix: a click on one opens the popup (index.ts). */
export const NOTICE_PREFIX = "notice:";

/** Newest first, capped: a flood (a page upgrading passkeys over and over) cannot grow the session without bound. */
export const withNotice = (list: readonly Notice[], n: Notice): Notice[] => [n, ...list].slice(0, MAX_NOTICES);

/** Without the notice `id`, or every one when `id` is undefined. */
export const withoutNotice = (list: readonly Notice[], id: string | undefined): Notice[] => (id === undefined ? [] : list.filter((n) => n.id !== id));

/** What getState says waits: other devices' login requests and notices, each only when there is one. */
export const alertCounts = (s: Awaited<ReturnType<typeof getSession>>): { loginRequests?: number; notices?: number } => ({
  ...(s.loginRequests?.length ? { loginRequests: s.loginRequests.length } : {}),
  ...(s.notices?.length ? { notices: s.notices.length } : {}),
});

/** A click on system notification `id`: it goes, and the popup opens (a popup window where the action cannot). */
export function openPopup(id: string): Promise<unknown> {
  void chrome.notifications.clear(id);
  return chrome.action.openPopup().catch(() => chrome.windows.create({ url: "popup.html", type: "popup", width: 400, height: 640 }));
}

export async function addNotice(body: NoticeBody, system?: { title: string; message: string }): Promise<void> {
  const notice: Notice = { ...body, id: crypto.randomUUID(), at: Date.now() };
  await updateSession((s) => ({ notices: withNotice(s.notices ?? [], notice) }));
  if (system) await chrome.notifications.create(NOTICE_PREFIX + notice.id, { type: "basic", iconUrl: "icons/warren-128.png", ...system }).catch(() => undefined);
}

export async function dismissNotice(id: string | undefined): Promise<Notice[]> {
  let gone: string[] = [];
  const s = await updateSession((cur) => {
    const left = withoutNotice(cur.notices ?? [], id);
    gone = (cur.notices ?? []).filter((n) => !left.includes(n)).map((n) => n.id);
    return { notices: left.length ? left : undefined };
  });
  for (const x of gone) void chrome.notifications.clear(NOTICE_PREFIX + x).catch(() => undefined);
  return s.notices ?? [];
}

/** Drops stale-passkey notices for `itemIds` (matching `rpId`, or excluding any RP ID still present in `keepRpIds`). */
export async function clearStaleNotices(itemIds: readonly string[], rpId?: string, keepRpIds?: ReadonlySet<string>): Promise<void> {
  if (!itemIds.length) return;
  const ids = new Set(itemIds);
  const wantRp = rpId?.toLowerCase();
  const match = (n: Notice) => {
    if (n.kind !== "passkeyStale" || !ids.has(n.itemId)) return false;
    const rp = n.rpId.toLowerCase();
    return (!wantRp || rp === wantRp) && !keepRpIds?.has(rp);
  };
  let gone: string[] = [];
  await updateSession((cur) => {
    const existing = cur.notices ?? [];
    const left = existing.filter((n) => !match(n));
    if (left.length === existing.length) return {};
    gone = existing.filter(match).map((n) => n.id);
    return { notices: left.length ? left : undefined };
  });
  for (const x of gone) void chrome.notifications.clear(NOTICE_PREFIX + x).catch(() => undefined);
}

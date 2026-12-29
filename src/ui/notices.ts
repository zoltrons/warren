// The bell's screen: in-app notices from the service worker (background/notices.ts) and other devices' login
// requests. A notice carries item ids only; names come from the list this popup already holds.
import { type Card, nextCard } from "./request-card.ts";
import type { LoginRequest, Notice, VaultItem } from "../shared/messages.ts";
import { ago, type Child, h, plural, send, sessionNow, setUiPref, t, uiPref } from "./dom.ts";
import { openEmergency } from "./emergency.ts";
import { icon, type IconName } from "./icons.ts";
import { type Ctx, errorBox, goBack, iconButton, open, st, topBar } from "./vault-shared.ts";

let notices: Notice[] | undefined;
let noticeSession = sessionNow();

export type StalePasskeyNotice = Extract<Notice, { kind: "passkeyStale" }>;

/** Keeps the cached notice list aligned with the current unlocked session and alert count. */
function syncNotices(ctx: Ctx): void {
  const cur = sessionNow();
  if (cur !== noticeSession) {
    noticeSession = cur;
    notices = undefined;
    loadedFor = 0;
  }
  const count = ctx.alerts().notices;
  if (count !== loadedFor) {
    loadedFor = count;
    if (count) void load(ctx, { type: "notices" });
    else notices = [];
  }
}

/** Active stale-passkey notice for an item, if any. */
export function staleNoticeFor(ctx: Ctx, itemId: string): StalePasskeyNotice | undefined {
  syncNotices(ctx);
  return notices?.find((n): n is StalePasskeyNotice => n.kind === "passkeyStale" && n.itemId === itemId);
}

export async function dismissStaleNotice(ctx: Ctx, id: string): Promise<void> {
  if (notices) notices = notices.filter((n) => n.id !== id);
  ctx.rerender();
  await load(ctx, { type: "dismissNotice", id });
}

/** Warning banner shown on a login item when the site reported its passkey removed (SECURITY 11c). */
export function stalePasskeyBanner(ctx: Ctx, itemId: string, rpIds: readonly string[], onRemove?: (rpId: string) => void): Child {
  const notice = rpIds.length ? staleNoticeFor(ctx, itemId) : undefined;
  if (!notice || !rpIds.includes(notice.rpId.toLowerCase())) return null;
  const armed = st.confirmDelete > 0 && st.armed === "stale-passkey";
  return h(
    "div",
    { class: "notice warn" },
    icon("fingerprint"),
    h("div", { class: "grow" }, t("passkeyStaleBanner", notice.rpId)),
    h(
      "div",
      { class: "row-actions" },
      onRemove ? h("button", { type: "button", class: `btn text small${armed ? " danger" : ""}`, disabled: st.busy, onclick: () => onRemove(notice.rpId) }, t(armed ? "tapAgainToDelete" : "removePasskey")) : null,
      h("button", { type: "button", class: "btn text small", disabled: st.busy, onclick: () => void dismissStaleNotice(ctx, notice.id) }, t("keepPasskey")),
    ),
  );
}

/** Logins with a weak or reused password, while Settings → "Weak and reused passwords" is on. */
const attention = (): number => (uiPref("attentionBanner") === "on" ? (st.list?.items.filter((i) => i.reused || i.weak).length ?? 0) : 0);
/** The weak-password row is news while more logins need attention than when it was last dismissed. */
const attentionNew = (): number => {
  const n = attention();
  const seen = Number(uiPref("attentionSeen")) || 0;
  // Fixed ones lower the mark (once the list is loaded: before that the count reads 0), so new weak passwords after them count as news again.
  if (st.list && n < seen) setUiPref("attentionSeen", String(n));
  return n > seen ? n : 0;
};

function attentionRow(ctx: Ctx): Child {
  const n = attentionNew();
  if (!n) return null;
  return h(
    "div",
    { class: "row", role: "listitem" },
    h("button", { type: "button", class: "row-main", onclick: () => open(ctx, { kind: "report" }) }, icon("shield"), h("div", { class: "body" }, h("span", { class: "title" }, t("attentionTitle", String(n))), h("span", { class: "sub wrap" }, t("attentionBody")))),
    iconButton("close", t("noticeDismiss"), () => (setUiPref("attentionSeen", String(n)), ctx.rerender())),
  );
}
/** How many notices `notices` was loaded for: the heads-up asks again when the count moves. */
let loadedFor = 0;

async function load(ctx: Ctx, req: { type: "notices" } | { type: "dismissNotice"; id?: string }): Promise<void> {
  const r = await send<Notice[]>(req);
  if (r.ok) notices = r.data;
  else if (st.route.kind === "notices") st.error = r.error;
  ctx.rerender();
}

/** The newest notice is "seen" once the heads-up showed it or the bell's screen opened (per device, like the theme). */
const seenAt = (): number => Number(uiPref("noticeSeen")) || 0;
const markSeen = (at: number) => { if (at > seenAt()) setUiPref("noticeSeen", String(at)); };

export function openNotices(ctx: Ctx): void {
  open(ctx, { kind: "notices" });
  markSeen(Date.now());
  void load(ctx, { type: "notices" });
}

const itemName = (id: string): string | undefined => st.list?.items.find((i: VaultItem) => i.id === id)?.name;

const withName = (id: string, key: string) => [itemName(id), t(key)].filter(Boolean).join(" · ");
/** Only an item still in the list opens. */
const toItem = (ctx: Ctx, id: string) => (itemName(id) ? { go: () => open(ctx, { kind: "item", id }) } : {});

/** Title, subtitle, icon and what a click does, per kind. */
function describe(ctx: Ctx, n: Notice): { ic: IconName; title: string; sub: string; go?: () => void } {
  switch (n.kind) {
    case "passkeyUpgraded": return { ic: "fingerprint", title: t("noticePasskey", itemName(n.itemId) ?? n.rpId), sub: n.rpId, ...toItem(ctx, n.itemId) };
    case "passkeyStale": return { ic: "fingerprint", title: t("noticePasskeyStale", n.rpId), sub: withName(n.itemId, "noticePasskeyStaleSub"), ...toItem(ctx, n.itemId) };
    case "offlineCopy": return { ic: "copy", title: t("noticeOfflineCopy"), sub: withName(n.itemId, "noticeOfflineCopySub"), ...toItem(ctx, n.itemId) };
    case "offlineRefused": return { ic: "error", title: t("noticeOfflineRefused"), sub: withName(n.itemId, "noticeOfflineRefusedSub"), ...toItem(ctx, n.itemId) };
    case "exposed": {
      const names = n.itemIds.flatMap((id) => itemName(id) ?? []);
      return { ic: "error", title: plural("noticeExposed", n.itemIds.length), sub: names.join(", "), go: () => open(ctx, { kind: "report", check: true }) };
    }
    case "orgKeyChanged": return { ic: "error", title: t("noticeOrgKey", n.org), sub: t("noticeOrgKeySub") };
    case "emergency":
      return { ic: "user", title: t("noticeEmergency", n.who), sub: plural("noticeEmergencyDays", n.waitDays), go: () => (open(ctx, { kind: "list" }), ctx.goto("settings", undefined, "account"), openEmergency(ctx)) };
  }
}

function noticeRow(ctx: Ctx, n: Notice): HTMLElement {
  const d = describe(ctx, n);
  const sub = [d.sub, ago(n.at).replaceAll(" ", "\u00a0")].filter(Boolean).join(" ·\u00a0");
  const body = [icon(d.ic), h("div", { class: "body" }, h("span", { class: "title" }, d.title), h("span", { class: "sub wrap" }, sub))];
  return h(
    "div",
    { class: "row", role: "listitem" },
    d.go ? h("button", { type: "button", class: "row-main", onclick: d.go }, ...body) : h("div", { class: "row-main" }, ...body),
    iconButton("close", t("noticeDismiss"), () => void load(ctx, { type: "dismissNotice", id: n.id })),
  );
}

function requestsRow(ctx: Ctx, count: number): Child {
  if (!count) return null;
  return h(
    "div",
    { class: "row", role: "listitem" },
    h("button", { type: "button", class: "row-main", onclick: () => ctx.reviewRequests() }, icon("phone"), h("div", { class: "body" }, h("span", { class: "title" }, plural("noticeLoginRequests", count)))),
  );
}

export function noticesView(ctx: Ctx): HTMLElement {
  const list = notices ?? [];
  const requests = ctx.alerts().loginRequests;
  const empty = notices && !list.length && !requests && !attentionNew();
  return h(
    "div",
    { class: "page" },
    topBar(
      iconButton("back", t("back"), () => goBack(ctx)),
      h("h1", {}, t("notices")),
      list.length ? h("button", { type: "button", class: "btn text small", onclick: () => void load(ctx, { type: "dismissNotice" }) }, t("noticeClearAll")) : null,
    ),
    errorBox(),
    empty ? h("div", { class: "empty" }, icon("bell"), h("strong", {}, t("noticesEmpty"))) : h("div", { class: "group", role: "list" }, requestsRow(ctx, requests), attentionRow(ctx), ...list.map((n) => noticeRow(ctx, n))),
  );
}

// ---------- heads-up: the newest news, at the top of the screen, without opening the bell ----------

const HEADS_UP_MS = 8000;
let shown = "";
/** When the banner on screen first showed (performance.now()). */
let shownAt = 0;
let hideTimer: ReturnType<typeof setTimeout> | undefined;

/** Slides the heads-up away, then runs `fn`: once its animations end, at once when there are none (reduced motion). */
function leaveThen(fn: () => void): void {
  const wrap = document.querySelector(".heads-wrap");
  if (!wrap) return fn();
  wrap.classList.add("out");
  const running = wrap.getAnimations({ subtree: true });
  if (!running.length) return fn();
  void Promise.race([Promise.allSettled(running.map((x) => x.finished)), new Promise((r) => setTimeout(r, 1000))]).then(fn);
}

/** Says the banner once, as it first shows: its visible text, never its buttons' names (ariaNotify, Chrome 141+). */
function announce(text: string, actions: boolean): void {
  const notify: unknown = Reflect.get(document, "ariaNotify");
  if (typeof notify === "function") Reflect.apply(notify, document, [actions ? `${text}. ${t("headsUpActions")}` : text]);
}

/** Where focus was before it went into the banner: closing it from the keyboard puts it back there. */
let returnTo = "";

interface BannerParts {
  /** A click anywhere on the header does this (the whole card is the button). */
  go?: () => void;
  /** The X, if any. */
  close?: () => void;
  /** Full-width rows under the header. */
  body?: Child[];
  /** What a screen reader hears besides the title and meta (the phrase). */
  say?: string;
}

function closeButton(ctx: Ctx, close: () => void): HTMLElement {
  return iconButton("close", t("noticeDismiss"), (e) => {
    const keyboard = e.detail === 0; // a click from Enter or Space
    leaveThen(() => {
      close();
      if (keyboard) ctx.afterRender(() => (document.getElementById(returnTo) ?? document.getElementById("vault-search"))?.focus());
    });
  }, { class: "icon-btn sm" });
}

/**
 * The app's banner in the top layer (a manual popover: nothing else dismisses it), in one named region, sliding down
 * the first time it shows (a re-render builds it again, still).
 */
function banner(ctx: Ctx, key: string, d: { ic: IconName; title: string; sub: string }, { go, close, body = [], say }: BannerParts): HTMLElement {
  const fresh = shown !== key;
  shown = key;
  if (fresh) shownAt = performance.now();
  if (fresh) announce([d.title, d.sub, say].filter(Boolean).join(". "), Boolean(go || body.length));
  const head = [icon(d.ic), h("strong", {}, d.title), d.sub ? h("span", { class: "meta" }, d.sub) : null];
  const wrap = h(
    "div",
    {
      class: `heads-wrap${fresh ? "" : " still"}`, popover: "manual", role: "region", "aria-label": t("notices"),
      onfocusin: (e: FocusEvent) => { if (e.relatedTarget instanceof HTMLElement && !wrap.contains(e.relatedTarget)) returnTo = e.relatedTarget.id; },
    },
    h(
      "div",
      // With full-width rows under it (a login request) the card is centred, header included; else it reads left to right.
      { class: `notice banner heads-up${body.length ? " centered" : ""}` },
      go ? h("button", { type: "button", class: "heads-main", onclick: go }, ...head) : h("div", { class: "heads-main" }, ...head),
      close ? closeButton(ctx, close) : null,
      body.length ? h("div", { class: "heads-body" }, ...body) : null,
    ),
  );
  // Shown once it is in the document: after the render that builds it (a microtask when that render swaps at once).
  ctx.afterRender(() => queueMicrotask(() => { if (wrap.isConnected && !wrap.matches(":popover-open")) wrap.showPopover(); }));
  return wrap;
}

function noticeBanner(ctx: Ctx, n: Notice): HTMLElement {
  const d = describe(ctx, n);
  const seen = () => (clearTimeout(hideTimer), markSeen(n.at), ctx.rerender());
  // Goes by itself after a while (it stays under the bell); a login request never does.
  if (shown !== n.id) {
    clearTimeout(hideTimer);
    const later = () => {
      // Not while the pointer or the keyboard is on it: it waits until they leave.
      if (document.querySelector(".heads-wrap:is(:hover, :focus-within)")) hideTimer = setTimeout(later, 1000);
      else leaveThen(seen);
    };
    hideTimer = setTimeout(later, HEADS_UP_MS);
  }
  const go = d.go;
  // The separator stays attached to the time so a line never ends with an orphaned "·".
  const time = ago(n.at).replaceAll(" ", "\u00a0");
  const sub = d.sub ? `${d.sub} ·\u00a0${time}` : time;
  return banner(ctx, n.id, { ...d, sub }, { close: seen, ...(go ? { go: () => (seen(), go()) } : {}) });
}

// Other devices' login requests, fetched when their count moves; the banner answers the oldest one.
let requestList: LoginRequest[] | undefined;
let requestsFor = 0;
let answering = false;
let card: Card = { replaced: false };
/** Requests whose banner was closed: they wait under the bell, unanswered. */
const closed = new Set<string>();

async function loadRequests(ctx: Ctx): Promise<void> {
  const r = await send<LoginRequest[]>({ type: "loginRequests" });
  requestList = r.ok ? r.data : [];
  ctx.rerender();
}

/** Clicks on Approve this soon after the banner appeared were aimed at what it slid over, not at it. */
const SETTLE_MS = 800;

/** Approve right here: the banner shows the phrase the other device shows (SECURITY.md 8c), and only that one is sent. */
async function approve(ctx: Ctx, r: LoginRequest): Promise<void> {
  if (performance.now() - shownAt < SETTLE_MS) return;
  answering = true;
  ctx.rerender();
  const res = await send<LoginRequest[]>({ type: "answerLoginRequest", id: r.id, approve: true, fingerprint: r.fingerprint });
  answering = false;
  card = { replaced: false };
  if (res.ok) requestList = res.data;
  else {
    st.error = res.error;
    requestsFor = 0; // the list may be stale (expired, answered elsewhere): the next render asks again
  }
  ctx.rerender(); // the session change brings the new count
}

/**
 * Never goes by itself: it stays until answered or closed, and a closed one waits under the bell. Review shows where the
 * request came from, and denies it.
 */
function requestBanner(ctx: Ctx, requests: number): Child {
  if (requests !== requestsFor) {
    requestsFor = requests;
    void loadRequests(ctx);
  }
  const shows = nextCard(card, requestList?.filter((x) => !closed.has(x.id)) ?? []);
  card = shows.card;
  const r = shows.request;
  if (!r && requestList?.length) return null; // all closed
  clearTimeout(hideTimer); // a notice's timer would slide this card away
  if (!r) return banner(ctx, "requests", { ic: "phone", title: plural("noticeLoginRequests", requests), sub: "" }, { go: () => ctx.reviewRequests() });
  const meta = [r.ip, ago(r.createdAt), requests > 1 ? t("headsUpOneOf", String(requests)) : ""].filter(Boolean).join(" · ");
  return banner(ctx, `request:${r.id}`, { ic: "phone", title: t("headsUpRequest", r.device), sub: meta }, {
    close: () => (closed.add(r.id), (card = { replaced: false }), ctx.rerender()),
    say: `${t("headsUpLoginSub")}: ${r.fingerprint}`,
    body: [
      h("span", { class: "heads-hint" }, t("headsUpLoginSub")),
      h("output", { class: "heads-phrase" }, r.fingerprint),
      h(
        "div",
        { class: "heads-actions" },
        card.replaced ? null : h("button", { type: "button", class: "btn filled", disabled: answering, onclick: () => void approve(ctx, r) }, t("headsUpApprove")),
        h("button", { type: "button", class: "btn neutral", disabled: answering, onclick: () => ctx.reviewRequests(r.id) }, t("headsUpReview")),
      ),
    ],
  });
}

/** The banner at the top of the unlocked screens: other devices' login requests first, else the newest notice not seen yet. */
export function headsUp(ctx: Ctx): Child {
  syncNotices(ctx);
  const { loginRequests: requests } = ctx.alerts();
  const asked = requests ? requestBanner(ctx, requests) : null;
  if (asked) return asked;
  const next = notices?.find((n) => n.at > seenAt());
  if (!next) clearTimeout(hideTimer);
  return next ? noticeBanner(ctx, next) : null;
}

/** The list's bell: only while something waits, with how many. */
export function bellButton(ctx: Ctx): Child {
  const { notices: n, loginRequests } = ctx.alerts();
  const count = n + loginRequests + (attentionNew() ? 1 : 0);
  if (!count) return null;
  const label = plural("noticesWaiting", count);
  return h("button", { type: "button", class: "icon-btn sm bell", "aria-label": label, title: label, onclick: () => openNotices(ctx) }, icon("bell"), h("span", { class: "count", "aria-hidden": "true" }, count > 9 ? "9+" : String(count)));
}

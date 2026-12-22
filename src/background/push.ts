// Live updates from Vaultwarden's WebSocket hub (/notifications/hub).
import { HANDSHAKE, HUB, type HubUpdate, parseHubMessages, PING } from "../transport/hub.ts";
import { auth, dropLoginRequest, logout } from "./account.ts";
import { ownerEpoch } from "./lock.ts";
import { resumePasskeys } from "./passkey.ts";
import { getLocal, getSession, updateSession } from "./store.ts";
import { updateTabUi } from "./autofill.ts";
import { isUnlocked, sync } from "./vault.ts";

export const PUSH_ALARM = "push";
export const LOGIN_REQUEST_NOTE = "loginRequest";
const PING_MS = 20_000;
const MAX_MESSAGE_BYTES = 64 * 1024;
const RETRY_MS = 30_000;
const MAX_LOGIN_REQUESTS = 20;
const STALE_MS = 30 * 60_000;

let socket: WebSocket | undefined;
/** Whose updates the socket carries ("<server>|<email>"): a socket of an earlier login must never stay in use. */
let socketOwner = "";
let lastTry = 0;

export const pushUp = (owner: string) => !!socket && socket.readyState <= WebSocket.OPEN && socketOwner === owner;

/** Vaultwarden echoes every binary message (notifications.rs), so our pings come back: two missed means a dead link. */
const SILENT_MS = 2 * PING_MS + 5_000;

interface Handlers {
  onUpdate: (u: HubUpdate) => void;
  /** Runs once the hub connection is up: updates sent while it was down are lost and need a sync. */
  onOpen: () => void;
  /** The connection ended without stopPush: reconnect (startPush still waits RETRY_MS between attempts). */
  onDrop: () => void;
}

/** Opens the hub connection for `owner` unless it is up (or was just tried). `base` is the configured server. */
export function startPush(base: string, owner: string, token: string, on: Handlers): void {
  if (pushUp(owner)) return;
  if (socketOwner !== owner) stopPush();
  if (Date.now() - lastTry < RETRY_MS) return;
  lastTry = Date.now();
  // Browsers cannot set headers on a WebSocket; Vaultwarden takes the token from the query like the official clients send it.
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/notifications/hub?access_token=${encodeURIComponent(token)}`);
  ws.binaryType = "arraybuffer";
  let pinger: ReturnType<typeof setInterval> | undefined;
  let heard = Date.now();
  // Once: from onclose, or right away when the link went silent (a half-open TCP connection after sleep or a
  // network change closes only after minutes, and its close handshake cannot complete).
  const drop = () => {
    clearInterval(pinger);
    if (socket !== ws) return; // stopPush or a newer socket: nothing to reconnect
    socket = undefined;
    ws.close();
    on.onDrop();
  };
  ws.addEventListener("open", () => {
    heard = Date.now();
    ws.send(HANDSHAKE);
    pinger = setInterval(() => (Date.now() - heard > SILENT_MS ? drop() : ws.send(PING)), PING_MS);
    on.onOpen();
  });
  ws.addEventListener("message", (ev: MessageEvent) => {
    heard = Date.now();
    if (!(ev.data instanceof ArrayBuffer)) return;
    if (ev.data.byteLength > MAX_MESSAGE_BYTES) return ws.close();
    let updates: HubUpdate[];
    try {
      updates = parseHubMessages(new Uint8Array(ev.data));
    } catch {
      return;
    }
    for (const u of updates) on.onUpdate(u);
  });
  ws.addEventListener("close", drop);
  socket = ws;
  socketOwner = owner;
  void chrome.alarms.create(PUSH_ALARM, { periodInMinutes: 1 });
}

let pushDropped = false;

export function stopPush(): void {
  void chrome.alarms.clear(PUSH_ALARM);
  const ws = socket;
  socket = undefined;
  socketOwner = "";
  lastTry = 0;
  pushDropped = false;
  ws?.close();
}

let pushSync: ReturnType<typeof setTimeout> | undefined;
let enqueueWork: (fn: () => Promise<unknown>) => void = (fn) => void fn();

export const setPushQueue = (fn: (work: () => Promise<unknown>) => void): void => { enqueueWork = fn; };

export async function clearLoginNote(): Promise<void> {
  if (!(await getSession()).loginRequests?.length) await chrome.notifications.clear(LOGIN_REQUEST_NOTE);
}

async function notifyLoginRequest(id: string): Promise<void> {
  // Read inside the write: two pushes in one hub frame must not drop each other's id.
  await updateSession(({ loginRequests: ids = [] }) => (ids.includes(id) ? {} : { loginRequests: [...ids, id].slice(-MAX_LOGIN_REQUESTS) }));
  const account = await getLocal("account");
  await chrome.notifications.create(LOGIN_REQUEST_NOTE, {
    type: "basic", iconUrl: "icons/warren-128.png", title: chrome.i18n.getMessage("loginRequestTitle"),
    message: chrome.i18n.getMessage("loginRequestNote", account?.email ?? ""), requireInteraction: true, priority: 2,
  });
}

const RECENT_SYNC_MS = 10_000;

function queueSync(skipIfRecent = false): void {
  clearTimeout(pushSync);
  // Not in the router's queue: see "sync" in reply.ts.
  pushSync = setTimeout(() => {
    void (async () => {
      if (!(await isUnlocked())) return;
      const age = Date.now() - ((await getLocal("syncedAt")) ?? 0);
      if (skipIfRecent && age >= 0 && age < RECENT_SYNC_MS) return;
      if (await sync(false)) void resumePasskeys().catch(() => undefined);
      await updateTabUi();
    })().catch((e: unknown) => console.error(e));
  }, 1000);
}

async function onPush(u: HubUpdate): Promise<void> {
  if (u.contextId && u.contextId === (await getLocal("deviceId"))) return;
  if (u.type === HUB.LogOut) enqueueWork(() => logout().then(updateTabUi));
  else if (u.type === HUB.AuthRequest && u.id) await notifyLoginRequest(u.id);
  else if (u.type === HUB.AuthRequestResponse && u.id) {
    await dropLoginRequest(u.id);
    await clearLoginNote();
  } else if (u.type < HUB.AuthRequest) queueSync();
}

export async function ensurePush(): Promise<void> {
  const epoch = ownerEpoch();
  const [server, account] = await Promise.all([getLocal("server"), getLocal("account")]);
  if (!server || !account) return stopPush();
  const owner = `${server.url}|${account.email}`;
  if (pushUp(owner)) return;
  try {
    const { token } = await auth(epoch);
    startPush(server.url, owner, token, {
      onUpdate: (u) => { if (epoch === ownerEpoch()) void onPush(u).catch((e: unknown) => console.error(e)); },
      onOpen: () => {
        if (epoch !== ownerEpoch()) return;
        const wasDropped = pushDropped;
        pushDropped = false;
        // Skip only on initial connect when a sync just finished; always sync after a drop to recover missed pushes.
        queueSync(!wasDropped);
      },
      onDrop: () => {
        if (epoch !== ownerEpoch()) return;
        pushDropped = true;
        void ensurePush();
      },
    });
  } catch { /* offline or session ended: PUSH_ALARM retries */ }
}

export async function syncIfStale(): Promise<void> {
  if (Date.now() - ((await getLocal("syncedAt")) ?? 0) > STALE_MS && (await isUnlocked())) queueSync();
}

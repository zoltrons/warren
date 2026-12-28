// Preview-only Chrome API stub so the popup/menu/bar UI can be rendered in a plain page
// (no extension host, no Vaultwarden). Used by dev/preview/build.mjs; never shipped.
import messages from "../../src/_locales/en/messages.json";
import type { MenuData, PageMatches, Request, Response, State, VaultItem, VaultList } from "../../src/shared/messages.ts";

type Json = Record<string, unknown>;

const scene = new URLSearchParams(location.search).get("scene") ?? "list";

function translate(key: string, subs: string[]): string {
  const entry = (messages as Record<string, { message: string }>)[key];
  if (!entry) return key;
  return entry.message.replace(/\$P(\d+)\$/g, (_, n: string) => subs[Number(n) - 1] ?? "");
}

const settings = {
  autoLockMinutes: 15,
  timeoutAction: "lock" as const,
  lockOnSystemLock: true,
  inlineMenu: true,
  savePrompt: true,
  neverSave: ["news.example"],
  defaultManager: false,
  basicAuth: false,
  favicons: true,
  autoCopyTotp: true,
  defaultUriMatch: 0,
  clearClipboardDelay: "oneMinute",
  autofillOnPageLoad: false,
  autofillOnPageLoadDefault: true,
  inlineMenuCards: true,
  inlineMenuIdentities: true,
  inlineMenuTrigger: "focus" as const,
  contextMenu: true,
  showCardsOnTab: true,
  showIdentitiesOnTab: true,
  quickActionMenus: false,
  badgeCounter: true,
  signupUsernames: "private" as const,
  autosubmit: false,
  leakWatch: false,
  blocked: [],
};

const state: State =
  scene === "locked"
    ? { phase: "locked", serverUrl: "https://vault.example.com", email: "ada@example.com", pinUnlock: true, settings }
    : scene === "login"
      ? { phase: "loggedOut", serverUrl: "https://vault.example.com", settings }
      : scene === "twofactor"
        ? {
            phase: "twoFactor",
            serverUrl: "https://vault.example.com",
            email: "ada@example.com",
            twoFactor: { providers: [0, 1] },
            settings,
          }
        : scene === "setup"
          ? { phase: "setup", settings }
          : { phase: "unlocked", serverUrl: "https://vault.example.com", serverVersion: "1.37.4", email: "ada@example.com", settings, ...(scene === "notices" ? { notices: 3 } : {}), ...(scene === "requests" ? { loginRequests: 2 } : {}) };

const item = (i: Partial<VaultItem> & { id: string; name: string }): VaultItem => ({
  type: 1,
  sub: "",
  uris: [],
  favorite: false,
  readOnly: false,
  hasTotp: false,
  revisionDate: Date.parse("2026-10-20T12:00:00Z"),
  creationDate: Date.parse("2026-01-04T12:00:00Z"),
  ...i,
});

const items: VaultItem[] = [
  item({ id: "1", name: "GitHub", sub: "octo", uris: ["https://github.com/login"], favorite: true, hasTotp: true }),
  item({ id: "2", name: "Google", sub: "ada@gmail.com", uris: ["https://accounts.google.com"], favorite: true, reused: 2 }),
  item({ id: "3", name: "Work Amex", type: 3, sub: "Ada Lovelace", brand: "Amex", organizationId: "o1", collectionIds: ["c2", "c3"] }),
  item({ id: "11", name: "Personal Visa", type: 3, sub: "Ada Lovelace", brand: "Visa" }),
  item({ id: "12", name: "Travel card", type: 3, sub: "Ada Lovelace", brand: "Mastercard" }),
  item({ id: "4", name: "Office Wi-Fi", type: 2 }),
  item({ id: "5", name: "PayPal", sub: "ada@example.com", uris: ["https://www.paypal.com"], reused: 2 }),
  item({ id: "6", name: "Amazon", sub: "ada@example.com", uris: ["https://www.amazon.com"], weak: true }),
  item({ id: "7", name: "Ada Lovelace", type: 4, sub: "Ada Lovelace" }),
  item({ id: "8", name: "Router", sub: "admin", uris: ["http://192.168.1.1"], folderId: "f1" }),
  item({ id: "9", name: "Banking", sub: "ada@example.com", uris: ["https://bank.example"], folderId: "f1" }),
  item({ id: "10", name: "Zendesk", sub: "ada@example.com", uris: ["https://zendesk.com"] }),
];

if (scene === "duplicates") items.push(item({ id: "20", name: "github.com", sub: "octo", uris: ["https://github.com"], creationDate: Date.parse("2026-11-02T09:00:00Z") }));

const vault: VaultList = {
  items,
  folders: [
    { id: "f1", name: "Work" },
    { id: "f2", name: "Personal" },
    { id: "f3", name: "Work/Infrastructure" },
  ],
  trash: [],
  archive: [],
  organizations: [{ id: "o1", name: "Team Alpha" }],
  collections: [
    { id: "c1", name: "Engineering", organizationId: "o1", readOnly: false },
    { id: "c2", name: "Engineering/Production", organizationId: "o1", readOnly: true },
    { id: "c3", name: "Engineering/Development", organizationId: "o1", readOnly: false },
    { id: "c4", name: "Ada", organizationId: "o1", readOnly: false, myItems: true },
  ],
  syncedAt: Date.now(),
};

// `?items=N`: a vault that large (logins on N distinct hosts), for profiling the list.
const many = Number(new URLSearchParams(location.search).get("items")) || 0;
for (let n = items.length; n < many; n++) items.push(item({ id: `x${n}`, name: `Site ${n}`, sub: `user${n}@example.com`, uris: [`https://site${n}.example`] }));

/** The "empty" scene: a new account's vault. */
const listed: VaultList = scene === "empty" ? { ...vault, items: [], folders: [] } : vault;

const matches: PageMatches = {
  tabId: 1,
  host: "github.com",
  origin: "https://github.com",
  // Logins match by URI; the card and the identity only ride along because the settings show them.
  items: [items[0]!, items[9]!, items[2]!, items[6]!],
};

const github: Json = {
  id: "1",
  type: 1,
  name: "GitHub",
  favorite: true,
  folderId: "f1",
  revisionDate: "2026-10-20T12:00:00.000Z",
  notes: "Recovery codes are in the safe.\nBackup email: ada@example.com",
  login: {
    username: "octo",
    password: "gh-secret-1",
    totp: "JBSWY3DPEHPK3PXP",
    passwordRevisionDate: "2026-08-14T09:30:00.000Z",
    fido2Credentials: [{ creationDate: "2026-09-02T10:15:00.000Z" }],
    uris: [
      { uri: "https://github.com/login", match: null },
      { uri: "https://gist.github.com", match: null },
    ],
  },
  fields: [
    { name: "Recovery PIN", value: "4321", type: 1, linkedId: null },
    { name: "Team", value: "Platform", type: 0, linkedId: null },
  ],
  passwordHistory: [{ password: "gh-secret-old", lastUsedDate: "2026-08-14T09:30:00.000Z" }],
  attachments: [{ id: "a1", fileName: "recovery-codes.txt", sizeName: "1.2 KB" }],
};

const menuData: MenuData = {
  kind: "login",
  host: "github.com",
  locked: false,
  items: [
    { id: "1", type: 1, name: "GitHub", sub: "octo", uris: ["https://github.com"] },
    { id: "2", type: 1, name: "Google", sub: "ada@gmail.com", uris: ["https://accounts.google.com"] },
    { id: "10", type: 1, name: "Zendesk", sub: "ada@example.com", uris: ["https://zendesk.com"] },
  ],
  create: false,
  alias: false,
  signup: false,
  generator: true,
};

function respond(req: Request): Response<unknown> {
  switch (req.type) {
    case "getState":
      return { ok: true, data: state };
    case "lock":
      return { ok: true, data: { ...state, phase: "locked" } };
    case "vaultFilters": return { ok: true, data: [] };
    case "vaultList":
      return { ok: true, data: listed };
    case "loginRequests":
      return { ok: true, data: [{ id: "r1", fingerprint: "alpha-bravo-candle-delta-ember", device: "Firefox on Linux", ip: "203.0.113.7", createdAt: Date.now() - 60_000 }] };
    case "notices":
      return {
        ok: true,
        data: [
          { id: "n1", at: Date.now() - 600_000, kind: "emergency", who: "grace@example.com", waitDays: 7 },
          { id: "n2", at: Date.now() - 3_600_000, kind: "exposed", itemIds: ["2", "10"] },
          { id: "n3", at: Date.now() - 86_400_000, kind: "passkeyUpgraded", itemId: "1", rpId: "github.com" },
        ],
      };
    case "deleteItem":
    case "restoreItem":
    case "archiveItem":
    case "unarchiveItem":
      return { ok: true, data: vault };
    case "sync":
      return { ok: true, data: listed };
    case "pageMatches":
      return { ok: true, data: scene === "empty" ? { ...matches, items: [] } : matches };
    case "getItem":
      return { ok: true, data: github };
    case "totp":
      return { ok: true, data: { code: "123456", next: "482913", period: 30, remaining: 8 } };
    case "generate":
      return { ok: true, data: scene === "passphraseList" ? { value: "Kirpi-Abakus-Defne4-Gemi-Tohum-Yayla", bits: 69.3 } : { value: "k7#Vm2qT!pR9zLd4Xw8b", bits: 120 } };
    case "aliasSettings":
      return {
        ok: true,
        data: { vendor: req.vendor, token: "demo-token", baseUrl: "", domain: req.vendor === "addyio" || req.vendor === "forwardemail" ? "example.com" : "", prefix: false },
      };
    case "setAliasSettings":
    case "generateAlias":
      return { ok: true, data: req.type === "generateAlias" ? "ada.shop@example.com" : null };
    case "generatorPrefs":
    case "setGeneratorPrefs":
    case "setWordlist":
      // passphraseList: the Turkish suggested list picked, as the generator shows it.
      return { ok: true, data: scene === "passphraseList" ? { options: { type: "passphrase", numWords: 6, wordlistSource: "tr-bip39" }, email: "", domain: "", wordlist: 2048 } : { options: {}, email: "", domain: "", wordlist: 0 } };
    case "generatorHistory":
      return { ok: true, data: [{ date: Date.now() - 60_000, value: "k7#Vm2qT!pR9zLd4Xw8b" }] };
    case "sendList":
      return {
        ok: true,
        data: { items: [
          { id: "s1", type: 0, name: "Wifi for guests", link: "https://vault.example.com/#/send/s1/key", deletionDate: "2026-11-05T12:00:00.000Z", hasPassword: true, disabled: false, accessCount: 2 },
          { id: "s2", type: 1, name: "Report Q3.pdf", link: "https://vault.example.com/#/send/s2/key", deletionDate: "2026-10-31T12:00:00.000Z", hasPassword: false, disabled: true, accessCount: 0 },
        ] },
      };
    case "passkeyPrompt":
      if (scene === "passkeyCreate")
        return {
          ok: true,
          data: {
            kind: "create",
            origin: "https://github.com",
            rpId: "github.com",
            rpName: "GitHub",
            userName: "octo",
            candidates: [
              { itemId: "1", name: "GitHub", userName: "octo", credentialId: "", replaces: true },
              { itemId: "2", name: "GitHub (work)", userName: "ada@example.com", credentialId: "" },
            ],
          },
        };
      return {
        ok: true,
        data: {
          kind: "get",
          origin: "https://github.com",
          rpId: "github.com",
          rpName: "GitHub",
          userName: "octo",
          candidates: [
            { itemId: "1", name: "GitHub", userName: "octo", credentialId: "Y3JlZA" },
            { itemId: "2", name: "GitHub (work)", userName: "ada@example.com", credentialId: "Y3JlZA2" },
          ],
        },
      };
    case "inlineList":
      if (scene === "signup") return { ok: true, data: { ...menuData, items: [], signup: true, create: true, quickGenerate: true } };
      return { ok: true, data: menuData };
    case "loginPasskeys":
      return { ok: true, data: [] };
    case "barInfo":
      if (scene === "signup") return { ok: true, data: { kind: "add", host: "example.test", username: "alex@example.test", generated: true } };
      return { ok: true, data: { kind: "add", host: "github.com", username: "octo" } };
    case "fill":
      return { ok: true, data: { filled: false, reason: "noMatch" } };
    default:
      return { ok: true, data: null };
  }
}

const chromeStub = {
  i18n: { getMessage: (key: string, subs?: string | string[]) => translate(key, typeof subs === "string" ? [subs] : (subs ?? [])) },
  runtime: {
    getManifest: () => ({ version: "0.1.9.1", manifest_version: 3, name: "Warren" }),
    sendMessage: async (req: Request) => {
      if ((req as { type: string }).type === "inlineGenerator") {
        const changed = (req as { options?: object }).options;
        return { ok: true, data: { value: "ApgR@4!M4@cYFxBQK7qi", bits: 120, options: { type: "password", length: 20, numWords: 5, pinLength: 4, numbers: true, special: true, capitalize: true, includeNumber: true, ...changed } } };
      }
      return respond(req);
    },
  },
  windows: { getCurrent: async () => ({ id: 1, focused: true, state: "normal", type: "normal", alwaysOnTop: false, incognito: false, top: 0, left: 0, width: 380, height: 600 }) },
  sidePanel: { open: async () => undefined },
  permissions: { request: async () => true },
  tabs: { create: async () => ({}), getCurrent: async () => undefined },
  storage: { onChanged: { addListener: () => undefined } },
};

(globalThis as unknown as { chrome: unknown }).chrome = chromeStub;

// The preview runs in WebKit, which has no requestIdleCallback (Chromium does); popup.ts calls it at load.
globalThis.requestIdleCallback ??= (cb: IdleRequestCallback) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 0 }), 1);

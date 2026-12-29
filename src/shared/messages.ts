// Schema-first typed message bus. Every message crossing a context boundary is defined once and validated on receipt.
//   popup --Request--> service worker --CoreRequest--> offscreen document
import { ALIAS_VENDORS } from "./alias.ts";
import { SSO_PROVIDERS } from "../autofill/sso-detect.ts";
import { sendControlsSchema, validRecipients } from "./send-access.ts";
import { AUTO_LOCK_CHOICES, CLEAR_CLIPBOARD_CHOICES, EXPORT_FORMATS, MAX_UPLOAD_BYTES, URI_MATCH_CHOICES } from "./constants.ts";
import { MAX_BLOCK_PATH, MAX_BUTTONS, MAX_DATA_ATTRS, MAX_FIELDS, MAX_FORM_TARGETS, MAX_FORM_TEXT, MAX_FORMS, MAX_PAGE_STRING, MAX_USERNAME_CHOICES } from "./page-limits.ts";
import {
  arr, bool, bounded, capped, type Infer, literal, num, obj, opt, record, refine, str, strRecord, taggedUnion, u32,
  unknownValue, type Validator, ValidationError,
} from "./validate.ts";
import { MAX_BREACHES } from "./breach-catalog.ts";
import { filterMemory } from "./filter-memory.ts";
import { panelOptions } from "./generator-panel.ts";
export * from "./types.ts";

// ---------- shared bounded primitives ----------

const siteBreaches = bounded(MAX_BREACHES, obj({ domain: capped(253), title: capped(200), date: capped(10) }));
const MAX_IMPORT_CHARS = 16 * 1024 * 1024;
const MAX_RANGE_CHARS = 512 * 1024;
const field = capped(8192);
const secret = capped(64);
const pageString = opt(capped(MAX_PAGE_STRING));
const b64u = capped(16 * 1024);
const rpIdField = capped(253);
const challengeField = capped(64 * 1024);
// Padded base64 takes two extra bytes at exactly 25 MiB.
const fileUpload = refine(obj({ name: str, data: str }), ({ data }) => {
  const length = data.length - (data.endsWith("=") ? 1 : 0) - (data.endsWith("==") ? 1 : 0);
  if (Math.floor(length * 3 / 4) > MAX_UPLOAD_BYTES) throw new ValidationError("file.data: too large");
});
const aliasVendor = literal(...ALIAS_VENDORS);
const exportFormat = literal(...EXPORT_FORMATS);

const hibpPrefix: Validator<string> = (v, p) => {
  const s = str(v, p);
  if (!/^[0-9A-F]{5}$/.test(s)) throw new ValidationError(`${p}: not a SHA-1 prefix`);
  return s;
};

const collectionIds: Validator<string[]> = (v, p) => {
  const ids = arr(str)(v, p);
  if (ids.length > 200 || ids.some((x) => !x || x.length > 64)) throw new ValidationError(`${p}: not a list of collection ids`);
  return [...new Set(ids)];
};

const userId: Validator<string> = (v, p) => {
  const id = str(v, p);
  if (!/^[A-Za-z0-9_-]{2,86}$/.test(id) || id.length % 4 === 1) throw new ValidationError(`${p}: not 1 to 64 bytes of base64url`);
  return id;
};

const passkeyUser = obj({ id: userId, name: capped(1024), displayName: capped(1024) });
const credIdList = bounded(64, capped(1024));
const ancestorList = opt(bounded(16, capped(300)));
/** WebAuthn PRF inputs (base64url), as the page gave them for this credential. */
const prfEval = obj({ first: capped(2048), second: opt(capped(2048)) });
const prfCreate = opt(obj({ eval: opt(prfEval) }));
const prfGet = opt(obj({ eval: opt(prfEval), byCredential: opt(bounded(64, obj({ id: capped(1024), eval: prfEval }))) }));
const passkeyCredential = { id: b64u, rawId: b64u, type: literal("public-key") };
const passkeyAssertion = obj({ ...passkeyCredential, response: obj({ authenticatorData: b64u, clientDataJSON: b64u, signature: b64u, userHandle: opt(b64u) }) });
const passkeyAttestation = obj({ ...passkeyCredential, response: obj({ attestationObject: capped(64 * 1024), clientDataJSON: b64u }) });
const kdfParams = obj({ type: literal(0, 1), iterations: u32, memory: u32, parallelism: u32 });

export type PasskeyAssertion = Infer<typeof passkeyAssertion>;
export type PasskeyAttestation = Infer<typeof passkeyAttestation>;
export type KdfParams = Infer<typeof kdfParams>;

// ---------- popup -> service worker ----------

const setSettingsSchema = refine(
  obj({
    autoLockMinutes: opt(num),
    timeoutAction: opt(literal("lock", "logout")),
    lockOnSystemLock: opt(bool),
    inlineMenu: opt(bool),
    savePrompt: opt(bool),
    favicons: opt(bool),
    autoCopyTotp: opt(bool),
    clearNeverSave: opt(bool),
    removeNeverSave: opt(str),
    addNeverSave: opt(capped(300)),
    addBlocked: opt(capped(300)),
    removeBlocked: opt(str),
    defaultUriMatch: opt(num),
    clearClipboardDelay: opt(literal(...CLEAR_CLIPBOARD_CHOICES)),
    autofillOnPageLoad: opt(bool),
    autofillOnPageLoadDefault: opt(bool),
    autosubmit: opt(bool),
    inlineMenuCards: opt(bool),
    inlineMenuIdentities: opt(bool),
    inlineMenuTrigger: opt(literal("focus", "icon")),
    signupUsernames: opt(literal("private", "usual", "off")),
    contextMenu: opt(bool),
    showCardsOnTab: opt(bool),
    showIdentitiesOnTab: opt(bool),
    quickActionMenus: opt(bool),
    badgeCounter: opt(bool),
    leakWatch: opt(bool),
    phishingWarnings: opt(bool),
    lookalikeWarnings: opt(bool),
  }),
  (s) => {
    if (s.autoLockMinutes !== undefined && !AUTO_LOCK_CHOICES.some((c) => c === s.autoLockMinutes))
      throw new ValidationError("autoLockMinutes: not an allowed choice");
    if (s.defaultUriMatch !== undefined && !URI_MATCH_CHOICES.some((c) => c === s.defaultUriMatch))
      throw new ValidationError("defaultUriMatch: not an allowed choice");
  },
);

const saveItemSchema = refine(obj({ item: record, collectionIds: opt(collectionIds) }), (s) => {
  if (typeof s.item.type !== "number" || ![1, 2, 3, 4, 5, 6, 7, 8].includes(s.item.type))
    throw new ValidationError("item.type: this item type cannot be edited");
  if (typeof s.item.name !== "string" || !s.item.name.trim()) throw new ValidationError("item.name: required");
  if (Boolean(s.item.organizationId) && !s.item.id && !s.collectionIds?.length)
    throw new ValidationError("collectionIds: a new organization item needs a collection");
});

const sendFields = obj({ send: record, file: opt(fileUpload), removePassword: opt(bool), previousEmails: opt(str), hadPassword: opt(bool) });

function validateSendAccess({ send, previousEmails, removePassword }: Infer<typeof sendFields>) {
  if (send.emails !== undefined && (typeof send.emails !== "string" || !validRecipients(send.emails)))
    throw new ValidationError("send.emails: invalid");
  if (previousEmails !== undefined && removePassword) throw new ValidationError("send.emails: conflicting access");
  if (send.emails !== undefined && (removePassword || send.password !== undefined))
    throw new ValidationError("send.emails: conflicting access");
}

const saveSendSchema = refine(sendFields, (s) => {
  validateSendAccess(s);
  if (typeof s.send.name !== "string" || !s.send.name.trim()) throw new ValidationError("send.name: required");
  if (s.send.id !== undefined && (typeof s.send.id !== "string" || !s.send.id || s.file !== undefined || s.hadPassword === undefined))
    throw new ValidationError("send.id: invalid edit");
});

const requestSchema = taggedUnion(
  "type",
  {
    getState: { passive: opt(bool) },
    setServer: { url: str },
    login: { email: str, password: str },
    twoFactorSubmit: { provider: num, token: str, remember: bool },
    twoFactorSendEmail: {},
    twoFactorDuo: { remember: bool },
    twoFactorCancel: {},
    ssoStart: {},
    deviceLogin: { email: str },
    deviceLoginCheck: {},
    passkeyLoginStart: {},
    passkeyLogin: { server: capped(2048), token: capped(16 * 1024), deviceResponse: passkeyAssertion, prf: capped(128) },
    loginPasskeys: {},
    loginPasskeyCreateStart: { password: str },
    loginPasskeyAdd: { token: capped(16 * 1024), deviceResponse: passkeyAttestation, name: capped(50), prf: capped(128), backupEligible: opt(bool) },
    loginPasskeyRemove: { id: str, password: str },
    loginRequests: {},
    notices: {},
    dismissNotice: { id: opt(capped(64)) },
    answerLoginRequest: { id: secret, approve: bool, fingerprint: capped(256) },
    emergencyList: {},
    emergencyInvite: { email: capped(320), kind: literal(0, 1), waitDays: u32 },
    emergencyAction: { id: secret, action: literal("reinvite", "initiate", "approve", "reject", "delete") },
    emergencyFingerprint: { id: secret },
    emergencyConfirm: { id: secret, fingerprint: capped(256) },
    emergencyView: { id: secret },
    emergencyItem: { id: secret, itemId: secret },
    emergencyTakeover: { id: secret, password: capped(1024) },
    unlock: { password: str },
    unlockPin: { pin: str },
    unlockBiometric: { prf: str },
    setBiometric: { credentialId: str, prfSalt: str, prf: str },
    removeBiometric: {},
    setSignInStorage: { limited: bool },
    applyManualFill: {},
    setPin: refine(obj({ pin: opt(str), pinOnly: opt(bool) }), (s) => {
      if (s.pin !== undefined && !s.pin) throw new ValidationError("pin: required");
    }),
    lock: {},
    logout: {},
    setSettings: setSettingsSchema,
    setDefaultManager: { enabled: bool },
    setBasicAuth: { enabled: bool },
    vaultList: { passive: opt(bool) },
    vaultFilters: filterMemory,
    sync: { force: bool },
    getItem: { id: str },
    startPasswordChange: { id: str },
    passkeyEnroll: { id: str },
    saveItem: saveItemSchema,
    moveToOrg: refine(obj({ id: str, organizationId: str, collectionIds }), (s) => {
      if (!s.collectionIds.length) throw new ValidationError("collectionIds: pick at least one collection");
    }),
    /** mergeItems: duplicate logins into one; the first one's values win. */
    setCollections: { id: str, collectionIds }, mergeItems: { ids: bounded(50, secret) },
    deleteItem: { id: str },
    restoreItem: { id: str },
    archiveItem: { id: str },
    unarchiveItem: { id: str },
    securityReport: {},
    exposedRange: { prefix: hibpPrefix, body: capped(MAX_RANGE_CHARS) },
    breachedSites: { breaches: siteBreaches },
    breachEmails: { emails: bounded(200, capped(254)) },
    purgeItem: { id: str },
    downloadAttachment: { cipherId: str, attachmentId: str },
    addAttachment: { cipherId: str, file: fileUpload },
    deleteAttachment: { cipherId: str, attachmentId: str },
    exportVault: { password: str, format: exportFormat, filePassword: opt(str) },
    confirmReprompt: { id: str, password: str },
    repromptGranted: { id: str },
    importVault: { text: capped(MAX_IMPORT_CHARS), password: opt(str) },
    saveFolder: { name: str, id: opt(str) },
    deleteFolder: { id: str },
    totp: { id: str },
    generate: { options: record },
    aliasSettings: { vendor: aliasVendor },
    setAliasSettings: { settings: obj({ vendor: aliasVendor, token: capped(1024), baseUrl: capped(512), domain: capped(253), prefix: bool }) },
    generateAlias: { vendor: aliasVendor },
    generatorHistory: {},
    generatorHistoryAdd: { value: str },
    generatorHistoryClear: {},
    itemOpened: { id: capped(64) },
    clearOpened: {},
    generatorPrefs: {},
    setGeneratorPrefs: { options: opt(record), email: opt(capped(320)), domain: opt(capped(253)) },
    setWordlist: { text: capped(2 * 1024 * 1024) },
    clipboardCopied: { hash: str },
    sendList: {},
    getSend: { id: str },
    saveSend: saveSendSchema,
    deleteSend: { id: str },
    passkeyPrompt: { id: str },
    passkeyDecision: { id: str, action: literal("use", "password", "fallback"), itemId: opt(str), credentialId: opt(str), replace: opt(bool) },
    pageMatches: { passive: opt(bool) },
    takeNewLogin: {},
    startFieldPicker: { draft: str, panel: bool },
    takeFieldPick: {},
    stashDraft: { draft: str },
    fill: { id: str, tabId: num, origin: str, anyway: opt(bool) },
    readPageLogin: { tabId: num, origin: str },
  },
  "unknown message type",
);

export type Request = Infer<typeof requestSchema>;
export const parseRequest = (v: unknown): Request => requestSchema(v, "");

// ---------- service worker -> offscreen document ----------

export const OFFSCREEN_TARGET = "warren-offscreen";
export type CoreResult = { ok: true; value: unknown } | { ok: false; error: string };

const passkeyCreateInput = obj({
  origin: str, rpId: rpIdField, rpName: capped(1024), challenge: challengeField,
  user: passkeyUser, discoverable: bool, uv: bool, up: opt(bool), topOrigin: opt(str), relatedOrigin: opt(bool),
  /** ES384 (P-384) instead of ES256: the site accepts it and the server turned on `p384-passkeys`. */
  p384: opt(bool),
  prf: prfCreate,
});
export type PasskeyCreateInput = Infer<typeof passkeyCreateInput>;

const coreRequestSchema = taggedUnion(
  "op",
  {
    prepareKey: { email: str, password: str, kdf: kdfParams },
    authHash: { handle: num },
    unlock: { handle: num, protectedUserKey: str, encryptedPrivateKey: opt(str) },
    pinProtect: { pin: str, email: str, kdf: kdfParams },
    unlockPin: { pin: str, email: str, kdf: kdfParams, protectedUserKey: str, encryptedPrivateKey: opt(str) },
    prfProtect: { prf: str },
    unlockPrf: { prf: str, protectedUserKey: str, encryptedPrivateKey: opt(str) },
    freeKey: { handle: num },
    authRequestCreate: { email: str },
    authRequestUnlock: { key: str, encryptedPrivateKey: opt(str) },
    passkeyKeySet: { prf: str },
    unlockPasskey: { prf: str, keySetPrivateKey: str, keySetUserKey: str, encryptedPrivateKey: opt(str) },
    accountIdentity: {},
    authRequestApprove: { publicKey: str },
    authRequestFingerprint: { email: str, publicKey: str },
    emergencyView: { grantId: str, keyEncrypted: str, ciphers: arr(unknownValue) },
    emergencyItem: { grantId: str, id: str },
    emergencyTakeover: { keyEncrypted: str, password: str, email: str, kdf: kdfParams },
    lock: {},
    vaultLoaded: {},
    loadVault: {
      ciphers: arr(unknownValue), folders: arr(unknownValue), sends: arr(unknownValue), orgKeys: strRecord, orgPins: opt(strRecord),
      collections: arr(unknownValue), orgs: arr(obj({ id: str, name: str })),
      sendControls: opt(sendControlsSchema), equivalentDomains: opt(arr(arr(str))),
    },
    upsertCipher: { cipher: record },
    listVault: {},
    vaultFilters: filterMemory,
    getCipher: { id: str },
    cipherSummary: { id: str },
    securityReport: {},
    exposedRange: { prefix: hibpPrefix, body: capped(MAX_RANGE_CHARS) },
    breachedSites: { breaches: siteBreaches },
    prepareSave: { item: record },
    prepareShare: { id: str, organizationId: str },
    prepareMerge: { ids: bounded(50, secret) }, preparePassword: { id: str, password: str, revisionDate: opt(num), username: opt(str) },
    totp: { id: str },
    generate: { options: record },
    encryptText: { values: arr(str) },
    decryptText: { values: arr(str) },
    matchUri: { url: str, defaultMatch: num },
    checkLookalike: { url: str },
    passwordOwners: { password: str, url: str },
    formExists: { kind: literal("card", "identity"), key: str },
    fillData: { id: str },
    formValues: { id: str },
    customFieldValues: { id: str },
    stashDraft: { draft: str },
    takeDraft: {},
    decryptAttachment: { cipherId: str, attachmentId: str, data: str },
    exportVault: { format: exportFormat, password: opt(str), kdf: opt(kdfParams) },
    prepareImport: { text: str, password: opt(str) },
    encryptAttachment: { cipherId: str, fileName: str, data: str },
    listSends: { base: str },
    getSend: { id: str },
    prepareSend: { send: record, current: opt(record), open: opt(bool) },
    encryptSendFile: { key: str, data: str },
    upsertSend: { send: record },
    removeSend: { id: str },
    passkeyCandidates: { rpId: str, origin: str, ids: arr(str), relatedOrigin: opt(bool) },
    passkeyDetails: { rpId: str, origin: str, userHandle: str, name: capped(1024), displayName: capped(1024), relatedOrigin: opt(bool) },
    passkeyAssert: { itemId: str, credentialId: str, rpId: str, origin: str, challenge: str, uv: bool, topOrigin: opt(str), relatedOrigin: opt(bool), prf: opt(prfEval) },
    passkeyCreate: { input: passkeyCreateInput, itemId: opt(str) },
    passkeyStale: { rpId: str, origin: str, relatedOrigin: opt(bool), unknown: opt(str), userHandle: opt(str), accepted: opt(arr(str)) },
    writeClipboard: { text: str },
    clearClipboard: { hash: opt(str) },
    readClipboard: {},
  },
  "unknown core op",
);

export type CoreRequest = Infer<typeof coreRequestSchema>;
export const parseCoreRequest = (v: unknown): CoreRequest => coreRequestSchema(v, "");

// ---------- passkey relay -> service worker ----------

export const PASSKEY_PORT = "warren-passkey";
type UserVerification = "required" | "preferred" | "discouraged";
const uvField: Validator<UserVerification> = (v) => (v === "required" || v === "discouraged" ? v : "preferred");

const passkeyCallSchema = taggedUnion("kind", {
  create: {
    conditional: opt(bool),
    ancestors: ancestorList,
    options: obj({
      rpId: opt(rpIdField), rpName: capped(1024), user: passkeyUser, challenge: challengeField, exclude: credIdList, discoverable: bool, userVerification: uvField,
      /** The site's pubKeyCredParams Warren can make (ES256 -7, ES384 -35), in the site's order. */
      algs: bounded(2, literal(-7, -35)),
      prf: prfCreate,
    }),
  },
  get: { conditional: bool, immediate: opt(bool), password: opt(bool), ancestors: ancestorList, options: obj({ rpId: opt(rpIdField), challenge: challengeField, allow: credIdList, userVerification: uvField, prf: prfGet }) },
  details: { options: obj({ rpId: opt(rpIdField), user: passkeyUser }) },
  /** signalUnknownCredential (`unknown`) or signalAllAcceptedCredentials (`user` + `accepted`). */
  signal: { options: obj({ rpId: opt(rpIdField), unknown: opt(capped(1024)), user: opt(userId), accepted: opt(bounded(256, capped(1024))) }) },
});

export type PasskeyCall = Infer<typeof passkeyCallSchema>;
export type PasskeyResult = { credential: Record<string, unknown> } | { password: { id: string; password: string; name?: string } } | { fallback: true } | { error: { name: string; message: string } };
export const parsePasskeyCall = (v: unknown): PasskeyCall => passkeyCallSchema(v, "");

// ---------- content script & inline frames -> service worker ----------

const blockPathField = bounded(MAX_BLOCK_PATH, num);
const dataAttributesField: Validator<Record<string, string>> = (v, p) => {
  const entries = Object.entries(record(v, p));
  if (entries.length > MAX_DATA_ATTRS) throw new ValidationError(`${p}: too many`);
  const out: Record<string, string> = {};
  for (const [k, val] of entries) {
    if (k.length > MAX_PAGE_STRING) throw new ValidationError(`${p}: key too long`);
    out[k] = capped(MAX_PAGE_STRING)(val, `${p}.${k}`);
  }
  return out;
};

const fieldDetails = obj({
  fieldId: num, formId: opt(num), type: capped(32), htmlId: pageString, htmlName: pageString, htmlClass: pageString,
  autocompleteType: pageString, inputMode: pageString, placeholder: pageString, maxLength: opt(num), minLength: opt(num), tabIndex: opt(num),
  title: pageString, passwordRules: pageString, dataAttributes: dataAttributesField,
  isActive: opt(bool), isChecked: opt(bool), isHidden: opt(bool), isMasked: opt(bool), isReadOnly: opt(bool),
  isDisabled: opt(bool), isAriaDisabled: opt(bool), isAriaHasPopup: opt(bool), isAriaHidden: opt(bool),
  label: pageString, labelAria: pageString, labelData: pageString, labelBefore: pageString, labelAfter: pageString,
  blockPath: blockPathField,
});
const formDetails = obj({ formId: num, htmlId: pageString, htmlName: pageString, action: pageString, targets: opt(bounded(MAX_FORM_TARGETS, pageString)), text: opt(capped(MAX_FORM_TEXT)) });
const buttonDetails = obj({ fieldId: num, formId: opt(num), text: pageString, isSubmit: opt(bool), isHidden: opt(bool), blockPath: blockPathField });
const collectedPageDetails = obj({
  origin: field, forms: bounded(MAX_FORMS, formDetails), fields: bounded(MAX_FIELDS, fieldDetails),
  buttons: bounded(MAX_BUTTONS, buttonDetails), buttonsTruncated: opt(bool),
});

export type FieldDetails = Infer<typeof fieldDetails>;
export type FormDetails = Infer<typeof formDetails>;
export type ButtonDetails = Infer<typeof buttonDetails>;
export type CollectedPageDetails = Infer<typeof collectedPageDetails>;
export const parsePageDetails = (v: unknown): CollectedPageDetails => collectedPageDetails(v, "details");

const pageRequestSchema = taggedUnion(
  "type",
  {
    inlineFocus: { nonce: secret, details: collectedPageDetails },
    loginSubmitted: { username: field, password: field, usernames: opt(bounded(MAX_USERNAME_CHOICES, capped(MAX_PAGE_STRING))) },
    loginRejected: {},
    cardSubmitted: { cardholderName: capped(128), number: capped(32), expMonth: capped(4), expYear: capped(8), code: capped(8) },
    identitySubmitted: {
      firstName: capped(128), lastName: capped(128), email: capped(200), phone: capped(64), company: capped(200),
      address1: capped(200), address2: capped(200), city: capped(128), state: capped(128), postalCode: capped(32), country: capped(128),
    },
    ssoClicked: { provider: literal(...SSO_PROVIDERS) },
    pageLoad: {},
    fieldPicked: { name: capped(MAX_PAGE_STRING), fieldType: capped(32), label: pageString, details: opt(collectedPageDetails) },
    inlineRemote: { op: literal("show", "hide", "focus", "back"), token: opt(capped(32)), rect: opt(obj({ x: num, y: num, w: num, h: num })), height: opt(num) },
  },
  "unknown message type",
);

const frameRequestSchema = taggedUnion(
  "type",
  {
    inlineList: { nonce: secret }, inlineOpen: { nonce: secret },
    inlineFill: { id: str, nonce: secret },
    inlinePasskey: { nonce: secret, itemId: opt(secret), credentialId: opt(capped(1024)) },
    inlineAlias: { nonce: secret }, inlineNewLogin: { nonce: secret }, inlineBlock: { nonce: secret },
    inlineGenerate: { nonce: secret, value: capped(1024) },
    inlineGenerator: { nonce: secret, options: opt(panelOptions), save: opt(bool) },
    inlineCopy: { nonce: secret, value: capped(1024) },
    inlineUsername: { nonce: secret },
    barInfo: { token: secret },
    barAction: { action: literal("save", "never", "close", "unlock"), token: secret, username: opt(field), itemId: opt(secret) },
  },
  "unknown message type",
);

export type PageRequest = Infer<typeof pageRequestSchema>;
export type FrameRequest = Infer<typeof frameRequestSchema>;
export const parsePageRequest = (v: unknown): PageRequest => pageRequestSchema(v, "");
export const parseFrameRequest = (v: unknown): FrameRequest => frameRequestSchema(v, "");

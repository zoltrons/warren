// Save bar handling for submitted payment cards and identities (addresses).
// Pending payloads live in storage.session under `save:<tabId>`, so lock/logout clears them automatically.
import { cardBrand, cardDedupKey, identityDedupKey, storableBrand } from "../shared/card.ts";
import type { BarInfo } from "../shared/messages.ts";
import { coreCall } from "./core.ts";
import { msg } from "./errors.ts";
import { lockEpoch } from "./lock.ts";
import { pageHost, readPrivate } from "./private.ts";
import { getSettings, getTabState, setTabState } from "./store.ts";
import { ensureLoaded, isUnlocked, save } from "./vault.ts";

export interface CardPayload {
  cardholderName: string;
  number: string;
  expMonth: string;
  expYear: string;
  code: string;
}

export interface IdentityPayload {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface CardSave {
  kind: "card";
  url: string;
  token: string;
  expiresAt: number;
  card: CardPayload;
  brand: string;
  label: string;
}

export interface IdentitySave {
  kind: "identity";
  url: string;
  token: string;
  expiresAt: number;
  identity: IdentityPayload;
  label: string;
  sub: string;
}

const FORM_SAVE_TTL_MS = 5 * 60_000;

const cardAlreadySaved = (number: string): Promise<boolean> =>
  coreCall<boolean>({ op: "formExists", kind: "card", key: cardDedupKey(number) });

const identityAlreadySaved = (id: IdentityPayload): Promise<boolean> =>
  coreCall<boolean>({ op: "formExists", kind: "identity", key: identityDedupKey(id) });

/** The tab has one save prompt: a login still waiting keeps it, as its (generated) password may be saved nowhere else. */
async function loginWaits(tabId: number): Promise<boolean> {
  const p = await getTabState("save", tabId);
  return !!p && p.kind !== "card" && p.kind !== "identity" && p.expiresAt > Date.now();
}

async function canOfferFormSave(tabId: number, url: string): Promise<boolean> {
  if (!(await getSettings()).savePrompt || !(await isUnlocked()) || (await loginWaits(tabId))) return false;
  if ((await readPrivate()).neverSave.includes(pageHost(url) ?? "")) return false;
  await ensureLoaded();
  return true;
}

export async function cardSubmitted(
  tabId: number,
  url: string,
  card: CardPayload,
  showBar: (tabId: number, epoch: number) => Promise<void>,
): Promise<void> {
  const epoch = lockEpoch();
  if (!(await canOfferFormSave(tabId, url)) || (await cardAlreadySaved(card.number)) || epoch !== lockEpoch()) return;
  const brand = cardBrand(card.number) ?? "";
  const label = `${brand || msg("typeCard")} •••• ${cardDedupKey(card.number).slice(-4)}`;
  await setTabState("save", tabId, { kind: "card", url, token: "", expiresAt: Date.now() + FORM_SAVE_TTL_MS, card, brand, label });
  await showBar(tabId, epoch);
}

export async function identitySubmitted(
  tabId: number,
  url: string,
  identity: IdentityPayload,
  showBar: (tabId: number, epoch: number) => Promise<void>,
): Promise<void> {
  const epoch = lockEpoch();
  if (!(await canOfferFormSave(tabId, url)) || (await identityAlreadySaved(identity)) || epoch !== lockEpoch()) return;
  const label = [identity.firstName, identity.lastName].filter(Boolean).join(" ").trim() || identity.email || new URL(url).hostname;
  const sub = [identity.address1, identity.city, identity.postalCode].filter(Boolean).join(", ");
  await setTabState("save", tabId, { kind: "identity", url, token: "", expiresAt: Date.now() + FORM_SAVE_TTL_MS, identity, label, sub });
  await showBar(tabId, epoch);
}

export function formBarInfo(p: CardSave | IdentitySave): BarInfo {
  const host = new URL(p.url).host;
  if (p.kind === "card") return { kind: "card", host, label: p.label };
  return { kind: "identity", host, label: p.label, sub: p.sub };
}

export async function applyFormBarSave(p: CardSave | IdentitySave): Promise<void> {
  // Another tab's prompt may have saved it meanwhile: check again against the vault as it is now.
  if (await (p.kind === "card" ? cardAlreadySaved(p.card.number) : identityAlreadySaved(p.identity))) return;
  if (p.kind === "card") {
    const brand = storableBrand(p.brand);
    await save({
      type: 3,
      name: p.label,
      card: {
        cardholderName: p.card.cardholderName,
        number: p.card.number,
        expMonth: p.card.expMonth,
        expYear: p.card.expYear,
        code: p.card.code,
        ...(brand ? { brand } : {}),
      },
    });
    return;
  }
  await save({ type: 4, name: p.label, identity: p.identity });
}

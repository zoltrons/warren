// Forwarded email aliases: the one place that talks to a forwarding service.
//
// Nothing here touches the vault: an alias is created from the user's API token and the page they are
// on. Tokens are on disk only encrypted with the user key, the request shapes are in shared/alias.ts. A
// request only ever leaves after an explicit click in the generator.
import {
  ALIAS_INFO,
  ALIAS_VENDORS,
  type AliasContext,
  AliasError,
  aliasAccountId,
  aliasAccountRequest,
  aliasCreateRequest,
  aliasBaseUrl,
  aliasGeneratedBy,
  aliasResult,
  defaultAliasSettings,
  missingAliasFields,
  normalizeAliasBaseUrl,
  type AliasSettings,
  type AliasVendor,
} from "../shared/alias.ts";
import { readBytes } from "../transport/http.ts";
import { httpUrl } from "../shared/url.ts";
import { activeTab } from "./autofill.ts";
import { asObject, ci } from "../shared/validate.ts";
import { UserError, msg } from "./errors.ts";
import { lockEpoch, onLock } from "./lock.ts";
import { getLocal, setLocal } from "./store.ts";
import { BLOCK, seal, unseal } from "./seal.ts";

/** An alias is a small JSON body; a broken or hostile service must not fill the worker's memory. */
const MAX_ALIAS_BYTES = 64 * 1024;
const ALIAS_TIMEOUT_MS = 15_000;


type AliasStore = Partial<Record<AliasVendor, AliasSettings>>;

function parseAliasStore(json: string | undefined): AliasStore {
  if (!json) return {};
  try {
    const raw = asObject(JSON.parse(json));
    if (!raw) return {};
    const store: AliasStore = {};
    for (const v of ALIAS_VENDORS) {
      const entry = asObject(raw[v]);
      if (!entry) continue;
      const d = defaultAliasSettings(v);
      store[v] = {
        vendor: v,
        token: typeof entry.token === "string" ? entry.token : d.token,
        baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : d.baseUrl,
        domain: typeof entry.domain === "string" ? entry.domain : d.domain,
        prefix: typeof entry.prefix === "boolean" ? entry.prefix : d.prefix,
      };
    }
    return store;
  } catch {
    return {};
  }
}

/** Every service's settings. Unreadable ones (another key, damaged data) count as not set up. */
async function readAliasStore(enc?: string): Promise<AliasStore> {
  const cipher = enc ?? (await getLocal("aliasSettings"));
  if (!cipher) return {};
  const [json] = await unseal([cipher]);
  return parseAliasStore(json);
}

/** Settings for one service, with defaults filled in. */
export const getAliasSettings = async (vendor: AliasVendor): Promise<AliasSettings> =>
  (await readAliasStore())[vendor] ?? defaultAliasSettings(vendor);

/** Rebuildable cache of only WHICH vendor is ready (no API tokens in SW memory), scoped to lock epoch + ciphertext. */
let readyCache: { epoch: number; enc: string | undefined; vendor: AliasVendor | undefined } | undefined;
onLock(() => {
  readyCache = undefined;
});

/** The first service that is set up (key and, where needed, domain), from one read of the encrypted store. */
export async function readyAliasVendor(): Promise<AliasVendor | undefined> {
  const epoch = lockEpoch();
  const enc = await getLocal("aliasSettings");
  if (!enc) return undefined;
  if (readyCache && readyCache.epoch === epoch && readyCache.enc === enc) return readyCache.vendor;
  const store = await readAliasStore(enc);
  const vendor = ALIAS_VENDORS.find((v) => !missingAliasFields(store[v] ?? defaultAliasSettings(v)).length);
  if (epoch === lockEpoch()) readyCache = { epoch, enc, vendor };
  return vendor;
}

export async function saveAliasSettings(settings: AliasSettings): Promise<void> {
  const [enc] = await seal([JSON.stringify({ ...(await readAliasStore()), [settings.vendor]: settings })], BLOCK.record);
  if (!enc) throw new Error("alias settings could not be encrypted");
  await setLocal("aliasSettings", enc);
  readyCache = undefined;
  // After the write: every field sends the whole record, so a bad URL must not drop the key typed next to it.
  // Making an alias re-checks the URL (aliasBaseUrl), so a bad one stored here never leaves the device.
  if (ALIAS_INFO[settings.vendor].selfHost && settings.baseUrl.trim()) {
    try {
      normalizeAliasBaseUrl(settings.baseUrl);
    } catch (e) {
      throw new UserError("invalid", e instanceof Error ? e.message : String(e));
    }
  }
}

/** The site the alias is being made for: the active tab, never a URL from the message. Only its origin leaves: paths carry reset tokens and account ids too. */
const activeWebsite = async (): Promise<string> => httpUrl(await activeTab())?.origin ?? "";

/** First readable message out of a service's error body (JSON or plain text). */
function serviceMessage(body: unknown, status: number): string {
  const nested = ci(ci(body, "error"), "message");
  const found = [ci(body, "error_description"), ci(body, "message"), nested, ci(ci(body, "error"), "description")].find(
    (m): m is string => typeof m === "string" && m.trim() !== "",
  );
  if (found) return found.trim();
  const error = ci(body, "error");
  if (typeof error === "string" && error.trim() && !error.includes("<")) return error.trim();
  // A service answering with an HTML error page has nothing useful for us in it.
  if (typeof body === "string" && body.trim() && !body.includes("<")) return body.trim().slice(0, 200);
  return `HTTP ${status}`;
}

async function call(vendor: AliasVendor, request: ReturnType<typeof aliasCreateRequest>): Promise<unknown> {
  const name = ALIAS_INFO[vendor].name;
  let res: Response;
  try {
    res = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(ALIAS_TIMEOUT_MS),
    });
  } catch {
    throw new UserError("network", msg("aliasUnreachable", name));
  }
  let text: string;
  try {
    text = new TextDecoder().decode(await readBytes(res, MAX_ALIAS_BYTES));
  } catch {
    throw new UserError("alias", msg("aliasBadResponse", name));
  }
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (res.status === 401) throw new UserError("alias", msg("aliasInvalidToken", name));
  if (res.status === 403) throw new UserError("alias", msg("aliasRefused", name, serviceMessage(body, res.status)));
  if (!res.ok) throw new UserError("alias", msg("aliasHttpError", name, serviceMessage(body, res.status)));
  return body;
}

/** Asks the configured service for a new alias for the active tab. Returns the address. */
export async function generateAlias(vendor: AliasVendor): Promise<string> {
  const settings = await getAliasSettings(vendor);
  const name = ALIAS_INFO[vendor].name;

  const website = await activeWebsite();
  const ctx: AliasContext = {
    website,
    // Upstream's "generatedBy": the full URL for services that store a free-form note, the host for
    // those that store a short description. Each builder passes the one it uses.
    generatedBy: (target) => aliasGeneratedBy(target, msg("aliasGeneratedBy"), (t) => msg("aliasGeneratedByWithWebsite", t)),
  };

  try {
    // Fail on a malformed/unsafe base URL before any request leaves.
    aliasBaseUrl(settings);
    const accountRequest = aliasAccountRequest(settings);
    const accountId = accountRequest ? aliasAccountId(await call(vendor, accountRequest)) : "";
    return aliasResult(settings, await call(vendor, aliasCreateRequest(settings, ctx, accountId)));
  } catch (e) {
    if (!(e instanceof AliasError)) throw e;
    throw new UserError("alias", aliasErrorText(name, e));
  }
}

function aliasErrorText(name: string, e: AliasError): string {
  switch (e.code) {
    case "noToken":
      return msg("aliasNoToken", name);
    case "noDomain":
      return msg("aliasNoDomain", name);
    case "noAccount":
      return msg("aliasNoAccount", name);
    case "service":
      return msg("aliasRefused", name, e.message);
    case "badBaseUrl":
      return e.message;
    case "badResponse":
      return msg("aliasBadResponse", name);
  }
}

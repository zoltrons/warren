// Server capability detection via /api/config (vaultwarden src/api/core/mod.rs).
import { obj, opt, parse, str } from "../shared/validate.ts";
import { call } from "./http.ts";

const configResponse = obj({ version: str, server: opt(obj({ name: opt(str) })) });

interface ServerInfo {
  /** The server's own release, e.g. "1.37.5" (Vaultwarden's /api/version); the Bitwarden compatibility level elsewhere. */
  version: string;
  name: string;
  /** The web vault build the server hosts, e.g. "2026.11.2"; absent when it serves none. */
  webVault?: string;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, 64) : undefined);
const versionOf = (v: unknown): string | undefined => text(v && typeof v === "object" ? Reflect.get(v, "version") : undefined);
const get = (base: string, path: string): Promise<unknown> => call(base, "GET", path).catch(() => undefined);

/** A client feature flag the server turns on in /api/config `featureStates` (Vaultwarden EXPERIMENTAL_CLIENT_FEATURE_FLAGS). */
export async function featureFlag(base: string, name: string): Promise<boolean> {
  const c: unknown = await call(base, "GET", "/api/config");
  const states: unknown = c && typeof c === "object" ? Reflect.get(c, "featureStates") : undefined;
  return Boolean(states && typeof states === "object" && Reflect.get(states, name) === true);
}

export async function getServerInfo(base: string): Promise<ServerInfo> {
  const c = parse(configResponse, await call(base, "GET", "/api/config"));
  // /api/config `version` is the Bitwarden server Vaultwarden mimics (e.g. "2026.6.0"), not its own release.
  const [own, vwWeb, web] = await Promise.all([get(base, "/api/version"), get(base, "/vw-version.json"), get(base, "/version.json")]);
  // vw-version.json carries the Vaultwarden web build's own patch release; version.json the Bitwarden one it is cut from.
  const webVault = versionOf(vwWeb) ?? versionOf(web);
  return { version: text(own) ?? c.version, name: c.server?.name ?? "Vaultwarden", ...(webVault ? { webVault } : {}) };
}

// Server capability detection via /api/config (vaultwarden src/api/core/mod.rs).
import { obj, opt, parse, str } from "../shared/validate.ts";
import { call } from "./http.ts";

const configResponse = obj({ version: str, server: opt(obj({ name: opt(str) })) });

interface ServerInfo {
  /** Bitwarden-server compatibility level, e.g. "2026.6.0" on Vaultwarden 1.37.4. */
  version: string;
  name: string;
}

/** A client feature flag the server turns on in /api/config `featureStates` (Vaultwarden EXPERIMENTAL_CLIENT_FEATURE_FLAGS). */
export async function featureFlag(base: string, name: string): Promise<boolean> {
  const c: unknown = await call(base, "GET", "/api/config");
  const states: unknown = c && typeof c === "object" ? Reflect.get(c, "featureStates") : undefined;
  return Boolean(states && typeof states === "object" && Reflect.get(states, name) === true);
}

export async function getServerInfo(base: string): Promise<ServerInfo> {
  const c = parse(configResponse, await call(base, "GET", "/api/config"));
  return { version: c.version, name: c.server?.name ?? "Vaultwarden" };
}

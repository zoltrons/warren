// The server address: checked to be a Vaultwarden before it is kept, and its version refreshed later.
import { normalizeServerUrl } from "../shared/url.ts";
import { getServerInfo } from "../transport/config.ts";
import { NetworkError } from "../transport/http.ts";
import { logout, UserError } from "./account.ts";
import { msg } from "./errors.ts";
import { getLocal, setLocal } from "./store.ts";

const redirects = (base: string) =>
  fetch(`${base}/api/config`, { redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000) }).then(
    (r) => r.type === "opaqueredirect", () => false,
  );

export async function setServer(input: string): Promise<void> {
  let url: string;
  try {
    url = normalizeServerUrl(input);
  } catch (e) {
    throw new UserError("invalid", e instanceof Error ? e.message : String(e));
  }
  const info = await getServerInfo(url).catch(async (e: unknown) => {
    if (e instanceof NetworkError && (await redirects(url))) throw new UserError("badServer", msg("errThisAddressRedirectsElsewhereEnter"));
    if (e instanceof NetworkError) throw e;
    throw new UserError("badServer", msg("errThisDoesNotLookLike"));
  });
  const previous = await getLocal("server");
  if (previous && previous.url !== url) await logout();
  await setLocal("server", { url, ...info });
}

/** An extension update or a browser start may meet a server upgraded since its version was stored. */
export async function refreshServerInfo(): Promise<void> {
  const server = await getLocal("server");
  if (!server) return;
  const info = await getServerInfo(server.url);
  if ((await getLocal("server"))?.url === server.url) await setLocal("server", { url: server.url, ...info });
}

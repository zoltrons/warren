/** The URL of a web page (http or https), or undefined for anything else (chrome://, file:, none). */
export function httpUrl(page: { url?: string } | undefined): URL | undefined {
  const u = URL.parse(page?.url ?? "");
  return u?.protocol === "https:" || u?.protocol === "http:" ? u : undefined;
}

export const b64u = (b: Uint8Array): string => b.toBase64({ alphabet: "base64url", omitPadding: true });

/**
 * Loopback hosts. Plain http is tolerated for a server on this machine only (development); every
 * other host must use https, or the master password hash, the tokens and the vault travel in clear.
 */
export function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

/** Where a usable e-mail address splits: its last "@", with text on both sides. The username generator's rule. */
export function emailAt(email: string): number | undefined {
  const at = email.lastIndexOf("@");
  return at < 1 || at === email.length - 1 ? undefined : at;
}

/** Normalizes a user-entered server URL to origin + path, without trailing slash. */
export function normalizeServerUrl(input: string): string {
  let s = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname)))
    throw new Error("Server URL must start with https:// (plain http is only allowed for localhost)");
  if (u.username || u.password || u.search || u.hash)
    throw new Error("Server URL must not contain credentials, a query or a fragment");
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** The change page may sit on another host of the site: accounts.example.com for example.com, or the reverse. */
export const sameSite = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((h) => h.toLowerCase().replace(/^www\./, ""));
  return x === y || !!x?.endsWith(`.${y}`) || !!y?.endsWith(`.${x}`);
};

/** The `enroll` page of a /.well-known/passkey-endpoints document (W3C draft), if it is an https page of the same site. */
/** The same host, www. aside. */
export const sameHost = (a: string, b: string): boolean => a.toLowerCase().replace(/^www\./, "") === b.toLowerCase().replace(/^www\./, "");

/** A saved website as an http(s) URL; Bitwarden allows a bare host ("github.com"), which means https. */
export const website = (u: string): URL | undefined => httpUrl({ url: /^[a-z][\w+.-]*:/i.test(u) ? u : `https://${u}` });

export function passkeyEnrollUrl(doc: unknown, host: string): string | undefined {
  const raw: unknown = typeof doc === "object" && doc !== null ? Reflect.get(doc, "enroll") : undefined;
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  return url?.protocol === "https:" && sameSite(url.hostname, host) ? url.href : undefined;
}

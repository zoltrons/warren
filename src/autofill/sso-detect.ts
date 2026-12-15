// Detects clicks on third-party "Sign in with Google / Apple / GitHub / Microsoft" buttons so Warren can
// remind the user which identity provider they used on that site (stored encrypted in private.ts).

export const SSO_PROVIDERS = ["Google", "Apple", "GitHub", "Microsoft"] as const;
export type SsoProvider = (typeof SSO_PROVIDERS)[number];

const PROVIDER_HOSTS: Record<SsoProvider, readonly string[]> = {
  Google: ["google.com", "youtube.com"],
  Apple: ["apple.com", "icloud.com"],
  GitHub: ["github.com"],
  Microsoft: ["microsoft.com", "live.com", "office.com", "outlook.com"],
};

const ACTION_RE = /(?:^|[^\p{L}])(sign.?in|log.?in|continue|register|sign.?up|giri[sş]|devam)(?:$|[^\p{L}])/iu;

const INTEGRATION_RE = /\b(connect|link|integrat|install|authori[sz]e|import|sync|ba[gğ]la|entegr)/i;

const PROVIDER_PATTERNS: [SsoProvider, RegExp, RegExp][] = [
  ["Google", /\bgoogle\b/i, /^https:\/\/accounts\.google\.com\/(?:o\/oauth2|gsi\/)/i],
  ["Apple", /\bapple\b/i, /^https:\/\/appleid\.apple\.com\/auth\//i],
  ["GitHub", /\bgithub\b/i, /^https:\/\/github\.com\/login\/oauth\//i],
  ["Microsoft", /\bmicrosoft\b/i, /^https:\/\/login\.microsoftonline\.com\//i],
];

/** True when `host` belongs to the identity provider itself (never remind "You signed in with GitHub" on github.com). */
export function isProviderOwnHost(host: string, provider: SsoProvider): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return PROVIDER_HOSTS[provider].some((d) => h === d || h.endsWith(`.${d}`));
}

/** Pure matcher for button label + optional link href. */
export function matchSsoProvider(text: string, href = ""): SsoProvider | undefined {
  // "Connect GitHub" links an integration through the same OAuth URL: it is no sign-in.
  if (INTEGRATION_RE.test(text)) return undefined;
  for (const [name, , urlRe] of PROVIDER_PATTERNS) {
    if (href && urlRe.test(href)) return name;
  }
  if (!ACTION_RE.test(text)) return undefined;
  for (const [name, nameRe] of PROVIDER_PATTERNS) {
    if (nameRe.test(text)) return name;
  }
  return undefined;
}

/** Inspects a user-clicked element for a third-party sign-in button or OAuth link. */
export function detectSsoClick(el: Element): SsoProvider | undefined {
  const trigger = el.closest("a, button, [role=button]");
  if (!trigger) return undefined;
  const href = trigger instanceof HTMLAnchorElement ? trigger.href : "";
  const label = [trigger.textContent, trigger.getAttribute("aria-label"), trigger.getAttribute("title")].filter(Boolean).join(" ").trim();
  if (label.length > 160) return undefined;
  return matchSsoProvider(label, href);
}

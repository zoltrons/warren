// Item view links to a login's site account pages, found through well-known URLs (background/change-password.ts).
import type { PageMatches, VaultItem } from "../shared/messages.ts";
import { type Child, h, send, t } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { passwordIsOld } from "../shared/search.ts";
import { type Ctx, toast, webUrl } from "./vault-shared.ts";

function action(ctx: Ctx, type: "startPasswordChange" | "passkeyEnroll", id: string, ic: IconName, label: string): HTMLElement {
  const run = async () => {
    const r = await send({ type, id });
    if (!r.ok) toast(ctx, r.error, { error: true });
  };
  return h("button", { type: "button", class: "btn text small", onclick: () => void run() }, icon(ic), t(label));
}

/**
 * A weak, reused or old password: "Change this password on the site" (/.well-known/change-password, and Warren fills
 * that form). A login without a passkey on an https site: "Add a passkey on this site" (/.well-known/passkey-endpoints).
 */
export function siteActions(ctx: Ctx, summary: VaultItem | undefined, uris: string[]): Child[] {
  const sites = uris.map(webUrl).filter((u) => u !== undefined);
  if (!summary || summary.readOnly || !sites.length) return [];
  // A password the organization hides is not the user's to change, and no save could store the new one.
  const risky = !summary.hidesPassword && (!!(summary.weak || summary.reused) || passwordIsOld(summary));
  return [
    risky ? action(ctx, "startPasswordChange", summary.id, "external", "changeOnSite") : null,
    !summary.hasPasskey && sites.some((u) => u.startsWith("https:")) ? action(ctx, "passkeyEnroll", summary.id, "fingerprint", "addPasskeyOnSite") : null,
  ];
}

/** Lookalike domain warning and remembered third-party sign-in hint shown under "On this site". */
export function siteNoticeNodes(page: PageMatches): Child[] {
  const out: Child[] = [];
  if (page.lookalike) {
    const text = page.lookalike.kind === "punycode" ? t("warnPunycodeSite") : t("warnLookalikeSite", page.lookalike.similarTo ?? "");
    out.push(h("div", { class: "notice banner", role: "alert" }, icon("error"), h("div", { class: "body" }, h("p", { class: "caption" }, text))));
  }
  if (page.ssoHint) {
    out.push(h("div", { class: "notice banner" }, icon("info"), h("div", { class: "body" }, h("p", { class: "caption" }, t("ssoSignedInWith", page.ssoHint)))));
  }
  return out;
}

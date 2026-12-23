// The page a tab is sent to instead of a site on the phishing list, or one imitating a vault site
// (background/phishing.ts). The site's URL rides in the hash. "Continue" lets that host through for this browser session; the list lives in storage.session, which only
// extension pages and the service worker can reach.
import { PHISH_LIST_SOURCE } from "../shared/phish-list.ts";
import { httpUrl } from "../shared/url.ts";
import { guardClicks, h, t } from "./dom.ts";
import { icon } from "./icons.ts";

const PHISH_ALLOWED = "phishAllowed";
const MAX_ALLOWED = 200;

const app = document.getElementById("app") ?? document.body;
const target = httpUrl({ url: decodeURIComponent(location.hash.slice(1)) });
/** Set when the site imitates this vault site rather than being on the phishing list. */
const like = new URLSearchParams(location.search).get("like")?.slice(0, 253);
guardClicks();
document.documentElement.lang = chrome.i18n.getUILanguage();
document.title = t(like ? "lookalikeTitle" : "phishTitle");

async function leave(): Promise<void> {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id !== undefined) await chrome.tabs.update(tab.id, { url: "chrome://newtab/" });
}

async function proceed(url: URL): Promise<void> {
  const got = await chrome.storage.session.get<Record<string, unknown>>(PHISH_ALLOWED);
  const list = Array.isArray(got[PHISH_ALLOWED]) ? got[PHISH_ALLOWED].filter((x): x is string => typeof x === "string") : [];
  await chrome.storage.session.set({ [PHISH_ALLOWED]: [url.hostname, ...list.filter((x) => x !== url.hostname)].slice(0, MAX_ALLOWED) });
  location.replace(url.href);
}

app.append(
  h(
    "section",
    { class: "warn-card", role: "alert" },
    // Who is speaking: a full page in a tab must not pass for the browser's own, or the site's.
    h("div", { class: "warn-brand" }, h("img", { src: "icons/warren-128.png", alt: "" }), t("appName")),
    icon("shield"),
    h("h1", {}, document.title),
    h("p", {}, like ? t("lookalikeBody", target?.hostname ?? "", like) : t("phishBody", target?.hostname ?? "")),
    like ? null : h("p", { class: "sub" }, t("phishSource"), " ", h("a", { href: PHISH_LIST_SOURCE, target: "_blank", rel: "noreferrer" }, "Phishing.Database")),
    h(
      "div",
      { class: "actions" },
      h("button", { type: "button", class: "btn filled", autofocus: true, onclick: () => void leave() }, t("phishLeave")),
      target ? h("button", { type: "button", class: "btn text", onclick: () => void proceed(target) }, t("phishContinue")) : null,
    ),
  ),
);

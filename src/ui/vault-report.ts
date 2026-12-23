// The security report: the worker's findings (reused, weak, non-https, no two-step codes), one score over them, and
// the checks that ask a third party: exposed passwords (HIBP ranges), breached sites (HIBP's public catalogue, matched
// here) and e-mail addresses (through the server).
import { fetchCatalog, MAX_BREACHES, type SiteBreach } from "../shared/breach-catalog.ts";
import type { BreachedSite, BreachResults, SecurityReport, VaultItem } from "../shared/messages.ts";
import { fetchRange } from "../shared/pwned-range.ts";
import { scoreLevel, securityScore } from "../shared/security-score.ts";
import { bounded, num, obj, parse, str } from "../shared/validate.ts";
import { type Child, h, send, t } from "./dom.ts";
import { icon } from "./icons.ts";
import { type Ctx, errorBox, goBack, iconButton, progress, sectionTitle, st, topBar } from "./vault-shared.ts";
import { bindRowEvents, itemRow, sortItems } from "./vault-list.ts";

export const REPORT_PARALLEL = 6;

/** `check`: also look the passwords up in HIBP at once (a "found in a data breach" notice opened the report). */
export async function loadReport(ctx: Ctx, check?: true) {
  // What it last showed stays up until the new answer is here (Back from an item).
  const { data, sites } = st.report ?? {};
  st.report = { done: 0, running: false, failed: false, ...(data ? { data } : {}), ...(sites?.state === "done" ? { sites } : {}) };
  const r = await send<SecurityReport>({ type: "securityReport" });
  if (st.route.kind !== "report") return;
  if (!r.ok) return ((st.error = r.error), ctx.rerender());
  st.report.data = r.data;
  ctx.rerender();
  await Promise.all([checkSites(ctx), check ? checkExposed(ctx) : undefined]);
}

/** Asks HIBP for each prefix (a few at a time) and lets the worker match the answers against its own hashes. */
export async function checkExposed(ctx: Ctx) {
  const rep = st.report;
  const prefixes = [...(rep?.data?.prefixes ?? [])];
  if (!rep || rep.running) return;
  const exposed = new Map<string, number>();
  Object.assign(rep, { running: true, failed: false, done: 0, exposed });
  ctx.rerender();
  const worker = async () => {
    for (let p = prefixes.pop(); p !== undefined && !rep.failed; p = prefixes.pop()) {
      try {
        const body = await fetchRange(p);
        const r = await send<{ id: string; count: number }[]>({ type: "exposedRange", prefix: p, body });
        if (!r.ok) throw new Error(r.error);
        for (const x of r.data) exposed.set(x.id, x.count);
      } catch {
        rep.failed = true;
      }
      rep.done++;
      if (st.route.kind === "report") ctx.rerender();
    }
  };
  await Promise.all(Array.from({ length: REPORT_PARALLEL }, worker));
  rep.running = false;
  if (st.route.kind === "report") ctx.rerender();
}

/** Login usernames that are e-mail addresses. */
export const loginEmails = () => [...new Set((st.list?.items ?? []).filter((i) => i.type === 1 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(i.sub)).map((i) => i.sub))];

export async function checkEmails(ctx: Ctx) {
  const rep = st.report;
  if (!rep || rep.emailsRunning) return;
  rep.emailsRunning = true;
  ctx.rerender();
  const r = await send<BreachResults>({ type: "breachEmails", emails: loginEmails() });
  rep.emailsRunning = false;
  if (!r.ok) st.error = r.error;
  else rep.emails = r.data;
  if (st.route.kind === "report") ctx.rerender();
}

type ReportState = NonNullable<typeof st.report>;

function emailBreachBlock(rep: ReportState): Child[] {
  const emails = rep.emails;
  if (!emails) return [];
  if (emails.unconfigured) return [h("div", { class: "notice" }, icon("error"), h("div", {}, t("reportEmailsUnconfigured")))];
  const out: Child[] = emails.stopped ? [h("div", { class: "notice warn" }, icon("error"), h("div", {}, t("reportEmailsStopped")))] : [];
  if (emails.results.length) {
    out.push(
      sectionTitle(`${t("reportEmailsFound")} (${emails.results.length})`),
      h("div", { class: "group" }, ...emails.results.map((x) => h("div", { class: "row" }, icon("mail"), h("div", { class: "body" }, h("span", { class: "title" }, x.email), h("span", { class: "sub wrap" }, x.names.join(", ")))))),
    );
  } else if (!emails.stopped) {
    out.push(h("p", { class: "caption" }, t("reportEmailsNone")));
  }
  return out;
}

function reportChecks(ctx: Ctx, rep: ReportState, d: SecurityReport, block: (title: string, ids: string[]) => Child[]): Child[] {
  const out: Child[] = [];
  const total = d.prefixes.length;
  if (total) {
    out.push(
      h("div", { class: "group" }, h("button", { type: "button", class: "row", disabled: rep.running, onclick: () => void checkExposed(ctx) }, icon("shield"), h("div", { class: "body" }, h("span", { class: "title" }, rep.running ? t("reportChecking", String(rep.done), String(total)) : t("reportCheckExposed"))))),
      h("p", { class: "caption" }, t("reportExposedNote")),
    );
  }
  if (rep.failed) out.push(h("div", { class: "notice warn" }, icon("error"), h("div", {}, t("reportFailed"))));
  if (loginEmails().length) {
    out.push(
      h("div", { class: "group" }, h("button", { type: "button", class: "row", disabled: rep.emailsRunning, onclick: () => void checkEmails(ctx) }, icon("mail"), h("div", { class: "body" }, h("span", { class: "title" }, t("reportCheckEmails"))))),
      h("p", { class: "caption" }, t("reportEmailsNote")),
    );
  }
  out.push(...emailBreachBlock(rep));
  if (rep.exposed && !rep.running) {
    const exposedIds = [...rep.exposed.keys()];
    if (exposedIds.length) out.push(...block(t("reportExposed"), exposedIds));
    else if (!rep.failed) out.push(h("p", { class: "caption" }, t("reportExposedNone")));
  }
  return out;
}

export function reportView(ctx: Ctx): HTMLElement {
  const rep = st.report;
  const byId = new Map((st.list?.items ?? []).map((i) => [i.id, i]));
  const rows = (ids: string[]) => ids.map((id) => byId.get(id)).filter((i): i is VaultItem => !!i);
  const block = (title: string, ids: string[]): Child[] => {
    const items = rows(ids);
    return items.length ? [sectionTitle(`${title} (${items.length})`), h("div", { class: "group", role: "list" }, ...sortItems(items).map(itemRow))] : [];
  };
  const d = rep?.data;
  const sections: Child[] = [];
  if (rep && d) {
    const live = (ids: string[]) => rows(ids).map((i) => i.id);
    const siteIds = breached(rep).map((x) => x.id);
    const clean = ![d.reused, d.weak, d.insecure, d.noTotp, siteIds].some((ids) => live(ids).length);
    sections.push(scoreCard(rep, d, live));
    if (clean && !rep.exposed) sections.push(h("div", { class: "empty" }, icon("shield"), h("strong", {}, t("reportClean")), h("p", {}, t("reportCleanHint"))));
    sections.push(
      ...block(t("reportReused"), d.reused), ...block(t("reportWeak"), d.weak), ...block(t("reportBreachedSites"), siteIds), ...block(t("reportInsecure"), d.insecure),
      ...block(t("reportNoTotp"), d.noTotp), ...sitesNote(rep), ...reportChecks(ctx, rep, d, block),
    );
  }
  const page = h("div", { class: "page" }, topBar(iconButton("back", t("back"), () => goBack(ctx)), h("h1", {}, t("securityReport"))), errorBox(), d || st.error ? null : progress(), ...sections);
  bindRowEvents(page, ctx);
  return page;
}


// ---------- breached sites ----------

const CATALOG_KEY = "breachCatalog";
const CATALOG_MAX_AGE = 7 * 24 * 3600 * 1000;
const cachedCatalog = obj({ at: num, list: bounded(MAX_BREACHES, obj({ domain: str, title: str, date: str })) });

/** HIBP's breach catalogue: public data, so it is kept in the popup's own storage and fetched at most once a week. */
async function breachCatalog(): Promise<SiteBreach[]> {
  try {
    const c = parse(cachedCatalog, JSON.parse(localStorage.getItem(CATALOG_KEY) ?? "null"));
    if (Date.now() - c.at < CATALOG_MAX_AGE) return c.list;
  } catch { /* none yet, or not ours: fetch it */ }
  const list = await fetchCatalog();
  try {
    localStorage.setItem(CATALOG_KEY, JSON.stringify({ at: Date.now(), list }));
  } catch { /* storage full: the next report fetches it again */ }
  return list;
}

/** Logins on sites breached after their password was set. Runs when the report opens: nothing about the vault leaves. */
export async function checkSites(ctx: Ctx) {
  const rep = st.report;
  if (!rep || rep.sites?.state === "running") return;
  if (rep.sites?.state !== "done") rep.sites = { state: "running" }; // a list shown again stays up meanwhile
  try {
    const r = await send<BreachedSite[]>({ type: "breachedSites", breaches: await breachCatalog() });
    if (!r.ok) throw new Error(r.error);
    rep.sites = { state: "done", list: r.data };
  } catch {
    rep.sites = { state: "failed" };
  }
  if (st.route.kind === "report") ctx.rerender();
}

const breached = (rep: ReportState): BreachedSite[] => (rep.sites?.state === "done" ? rep.sites.list : []);

const HIBP = "https://haveibeenpwned.com";

/** Which breach each listed site had, and the source the catalogue's licence asks to name. */
function sitesNote(rep: ReportState): Child[] {
  if (rep.sites?.state === "failed") return [h("div", { class: "notice warn" }, icon("error"), h("div", {}, t("reportSitesFailed")))];
  const live = new Set((st.list?.items ?? []).map((i) => i.id));
  const hits = breached(rep).filter((x) => live.has(x.id));
  const named = [...new Map(hits.map((x) => [x.title, `${x.title} (${x.date})`])).values()].join(", ");
  const source = h("a", { href: HIBP, target: "_blank", rel: "noopener noreferrer", onclick: (e: Event) => (e.preventDefault(), void chrome.tabs.create({ url: HIBP })) }, "Have I Been Pwned");
  return [h("p", { class: "caption" }, named ? `${named}. ${t("reportSitesChange")} ` : "", t("reportSitesNote"), " ", source)];
}

// ---------- score ----------

const SCORE_KEYS = ["scorePoor", "scoreFair", "scoreGood", "scoreExcellent"] as const;

function scoreCard(rep: ReportState, d: SecurityReport, live: (ids: string[]) => string[]): Child {
  const logins = (st.list?.items ?? []).filter((i) => i.type === 1).length;
  const score = securityScore(logins, {
    exposed: live([...(rep.exposed?.keys() ?? [])]), sites: live(breached(rep).map((x) => x.id)),
    reused: live(d.reused), weak: live(d.weak), insecure: live(d.insecure), noTotp: live(d.noTotp),
  });
  if (score === null) return null;
  const level = scoreLevel(score);
  return h(
    "div",
    { class: "score-card", role: "status" },
    h("span", { class: `score-num s${level}` }, String(score)),
    h("div", { class: "body" }, h("span", { class: "title" }, t("reportScore")), h("span", { class: `badge s${level}` }, t(SCORE_KEYS[level]))),
    rep.exposed ? null : h("p", { class: "caption" }, t("reportScoreHint")),
  );
}

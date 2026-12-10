// Folders, organizations (collections, move to an org) and the security report.
import type { BreachResults, Collection, SecurityReport, VaultItem } from "../shared/messages.ts";
import { checkedOf, type Child, h, inputVal, leave, rowOf, send, switchOf, t, withChevron } from "./dom.ts";
import { icon } from "./icons.ts";
import { fetchRange } from "../shared/pwned-range.ts";
import { type Ctx, errorBox, iconButton, open, progress, sectionTitle, st, str, topBar } from "./vault-shared.ts";
import { bindRowEvents, itemRow, sortItems } from "./vault-list.ts";
import { twoTap, vaultAction } from "./vault-item.ts";

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

// ---------- organizations ----------

/** Collections of `orgId` the user may add items to. */
export const writableCollections = (orgId: string) => (st.list?.collections ?? []).filter((c) => c.organizationId === orgId && !c.readOnly);
/** A collection's label: the user's "My Items" one by that name, like the official apps. */
export const collectionName = (c: Collection) => (c.myItems ? t("myItems") : c.name);
export const writableOrgs = () => (st.list?.organizations ?? []).filter((o) => writableCollections(o.id).length);

/** One switch per writable collection of `orgId`; `chosen` is changed in place. */
/** `current`: the item's collections before the edit; one only in shared ones can't go (back) into My Items (server rule). */
export function collectionPicker(ctx: Ctx, orgId: string, chosen: string[], current: string[] = []): HTMLElement {
  const offered = writableCollections(orgId).filter((c) => !c.myItems || !current.length || current.includes(c.id));
  return h(
    "div",
    { class: "group", role: "group", "aria-label": t("collections") },
    ...offered.map((c) =>
      h(
        "label",
        { class: "row check-card" },
        icon("folder"),
        h("div", { class: "body" }, h("span", { class: "title" }, collectionName(c))),
        switchOf(
          h("input", {
            type: "checkbox",
            checked: chosen.includes(c.id),
            onchange: (e: Event) => {
              const on = checkedOf(e);
              const at = chosen.indexOf(c.id);
              if (on && at < 0) chosen.push(c.id);
              if (!on && at >= 0) chosen.splice(at, 1);
              ctx.rerender();
            },
          }),
        ),
      ),
    ),
  );
}

/** Move a personal item into an organization, or change an organization item's collections. */
export const orgDraft = { id: "", orgId: "", ids: [] as string[] };

function orgSelect(ctx: Ctx): HTMLElement {
  return h(
    "div",
    { class: "field" },
    h(
      "label",
      { for: "org-owner" },
      h("span", {}, t("organization")),
      withChevron(
        h(
          "select",
          { id: "org-owner", onchange: (e: Event) => ((orgDraft.orgId = inputVal(e)), (orgDraft.ids = []), ctx.rerender()) },
          ...writableOrgs().map((o) => h("option", { value: o.id, selected: o.id === orgDraft.orgId }, o.name)),
        ),
      ),
    ),
  );
}

function submitOrg(ctx: Ctx, id: string, moving: boolean, back: () => void) {
  const ids = [...new Set(orgDraft.ids)];
  if (!ids.length) return ((st.error = t("pickCollection")), ctx.rerender());
  const req = moving ? { type: "moveToOrg" as const, id, organizationId: orgDraft.orgId, collectionIds: ids } : { type: "setCollections" as const, id, collectionIds: ids };
  void vaultAction(ctx, req, "saved", false).then(() => {
    if (st.route.kind === "org" && !st.error) back();
  });
}

function syncOrgDraft(id: string, item: Record<string, unknown> | undefined) {
  const current = str(item?.organizationId);
  const currentIds = strList(item?.collectionIds);
  if (orgDraft.id !== id && item) {
    Object.assign(orgDraft, { id, orgId: current || (writableOrgs()[0]?.id ?? ""), ids: [...currentIds] });
  }
  const moving = !current;
  // Collections the user cannot change stay as they are (the server keeps them only if sent).
  const fixed = moving ? 0 : orgDraft.ids.filter((c) => !writableCollections(current).some((x) => x.id === c)).length;
  return { moving, currentIds, fixed };
}

export function orgView(ctx: Ctx, id: string): HTMLElement {
  const item = st.item?.id === id ? st.item : undefined;
  const back = () => open(ctx, { kind: "item", id });
  const { moving, currentIds, fixed } = syncOrgDraft(id, item);
  const body: Child[] = item ? [] : [h("p", { class: "caption" }, t("loading"))];
  if (moving) body.push(orgSelect(ctx), h("p", { class: "caption" }, t("moveToOrgHint")));
  if (orgDraft.orgId) body.push(collectionPicker(ctx, orgDraft.orgId, orgDraft.ids, moving ? [] : currentIds));
  if (fixed) body.push(h("p", { class: "caption" }, t("collectionsReadOnly", String(fixed))));
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), back), h("h1", {}, t(moving ? "moveToOrg" : "editCollections"))),
    errorBox(),
    ...body,
    st.busy ? progress() : null,
    h("button", { type: "button", class: "btn filled wide", disabled: st.busy || !item, onclick: () => submitOrg(ctx, id, moving, back) }, icon("check"), t(moving ? "moveToOrg" : "save")),
  );
}

export const REPORT_PARALLEL = 6;

/** `check`: also look the passwords up in HIBP at once (a "found in a data breach" notice opened the report). */
export async function loadReport(ctx: Ctx, check?: true) {
  st.report = { done: 0, running: false, failed: false };
  const r = await send<SecurityReport>({ type: "securityReport" });
  if (st.route.kind !== "report") return;
  if (!r.ok) return ((st.error = r.error), ctx.rerender());
  st.report.data = r.data;
  ctx.rerender();
  if (check) await checkExposed(ctx);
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
    const clean = !rows(d.reused).length && !rows(d.weak).length && !rows(d.insecure).length && !rows(d.noTotp).length;
    if (clean && !rep.exposed) sections.push(h("div", { class: "empty" }, icon("shield"), h("strong", {}, t("reportClean")), h("p", {}, t("reportCleanHint"))));
    sections.push(...block(t("reportReused"), d.reused), ...block(t("reportWeak"), d.weak), ...block(t("reportInsecure"), d.insecure), ...block(t("reportNoTotp"), d.noTotp), ...reportChecks(ctx, rep, d, block));
  }
  const page = h("div", { class: "page" }, topBar(iconButton("back", t("back"), () => open(ctx, { kind: "list" })), h("h1", {}, t("securityReport"))), errorBox(), d ? null : progress(), ...sections);
  bindRowEvents(page, ctx);
  return page;
}

export function foldersView(ctx: Ctx): HTMLElement {
  const typed = st.folderNames;
  const nameOf = (id: string) => typed.get(id) ?? st.list?.folders.find((f) => f.id === id)?.name ?? "";
  // Saved: what the list now shows replaces what was typed. A failed save keeps it, with the error.
  const save = (id: string, req: Parameters<typeof vaultAction>[1]) => void vaultAction(ctx, req, "saved", false).then((ok) => ok && typed.delete(id) && ctx.rerender());
  // One compact row per folder: the name edits in place, the actions sit next to it.
  const folderRow = (id: string) =>
    h(
      "form",
      {
        class: "row",
        onsubmit: (e: Event) => {
          e.preventDefault();
          const name = nameOf(id).trim();
          if (name) save(id, { type: "saveFolder", id, name });
        },
      },
      icon("folder"),
      h("input", { class: "row-input", value: nameOf(id), "aria-label": t("folderName"), spellcheck: false, oninput: (e: Event) => typed.set(id, inputVal(e)) }),
      h(
        "span",
        { class: "field-actions" },
        h("button", { type: "submit", class: "icon-btn sm", "aria-label": t("rename"), title: t("rename"), disabled: st.busy }, icon("check")),
        // Two clicks, like the other deletes that cannot be undone: the folder and every item's place in it go.
        st.confirmDelete && st.armed === `folder:${id}`
          ? iconButton("trash", t("tapAgainToDelete"), (e) => twoTap(ctx, () => leave(rowOf(e), () => void vaultAction(ctx, { type: "deleteFolder", id }, "deleted", false)), `folder:${id}`), { class: "icon-btn sm danger", disabled: st.busy })
          : iconButton("trash", t("deleteFolder"), () => twoTap(ctx, () => {}, `folder:${id}`), { class: "icon-btn sm delete", disabled: st.busy }),
      ),
    );
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => open(ctx, { kind: "list" })), h("h1", {}, t("folders"))),
    errorBox(),
    h(
      "div",
      { class: "group" },
      ...(st.list?.folders ?? []).map((f) => folderRow(f.id)),
      h(
        "form",
        {
          class: "row",
          onsubmit: (e: Event) => {
            e.preventDefault();
            const name = nameOf("").trim();
            if (name) save("", { type: "saveFolder", name });
          },
        },
        icon("plus"),
        h("input", { class: "row-input", value: nameOf(""), placeholder: t("newFolder"), "aria-label": t("newFolder"), oninput: (e: Event) => typed.set("", inputVal(e)) }),
        h("button", { type: "submit", class: "btn tonal small" }, t("add")),
      ),
    ),
  );
}

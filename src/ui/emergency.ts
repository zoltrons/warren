// Settings → Emergency access: trusted contacts (this account as grantor) and accounts that trust this one (grantee),
// with a read-only view of a grantor's vault and a takeover. The worker does every key operation (background/emergency.ts).
import type { VaultItem } from "../shared/messages.ts";
import type { Grant } from "../transport/emergency.ts";
import { type Child, day, errMsg, h, inputVal, isRecord, plural, send, t, withChevron } from "./dom.ts";
import { icon } from "./icons.ts";
import { copyButton, type Ctx, iconButton, progress, section, spacer, str, topBar } from "./vault-shared.ts";

type Json = Record<string, unknown>;
const WAIT_DAYS = [1, 2, 3, 4, 5, 6, 7, 14, 30, 90];
const ITEM_SECTIONS = ["login", "card", "identity", "sshKey", "bankAccount", "driversLicense", "passport"];

interface State {
  list?: { trusted: Grant[]; granted: Grant[] };
  busy?: boolean;
  error?: string;
  inviting?: boolean;
  email: string;
  kind: 0 | 1;
  wait: number;
  confirm?: { id: string; email: string; phrase: string };
  view?: { id: string; email: string; items: VaultItem[]; item?: Json };
  takeover?: { id: string; email: string; password: string; done?: boolean };
}

let em: State | undefined;
export const emergencyOpen = (): boolean => !!em;
export function closeEmergency(): void {
  em = undefined;
}

export function openEmergency(ctx: Pick<Ctx, "rerender">) {
  em = { email: "", kind: 0, wait: 7 };
  void run(ctx, async (s) => {
    s.list = await call<{ trusted: Grant[]; granted: Grant[] }>({ type: "emergencyList" });
  });
}

async function call<T>(req: Parameters<typeof send>[0]): Promise<T> {
  const r = await send<T>(req);
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

/** One action at a time; the list reloads after any change. */
async function run(ctx: Pick<Ctx, "rerender">, fn: (s: State) => Promise<void>, reload = false) {
  const s = em;
  if (!s || s.busy) return;
  Object.assign(s, { busy: true, error: undefined });
  ctx.rerender();
  try {
    await fn(s);
    if (reload && em === s) s.list = await call({ type: "emergencyList" });
  } catch (e) {
    if (em === s) s.error = errMsg(e);
  }
  if (em === s) s.busy = false;
  ctx.rerender();
}

const statusLabel = (g: Grant) => t(`emStatus${g.status}`);
const kindLabel = (k: number) => t(k === 1 ? "emKindTakeover" : "emKindView");
const action = (ctx: Ctx, id: string, a: "reinvite" | "initiate" | "approve" | "reject" | "delete") => () =>
  void run(ctx, async () => { await call({ type: "emergencyAction", id, action: a }); }, true);
const btn = (label: string, onclick: () => void, cls = "btn text small") => h("button", { type: "button", class: cls, disabled: em?.busy, onclick }, label);
const errAlert = (s: State) => (s.error ? h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, s.error)) : null);

function trustedRow(ctx: Ctx, g: Grant): HTMLElement {
  const actions: Child[] = [];
  if (g.status === 0) actions.push(btn(t("emReinvite"), action(ctx, g.id, "reinvite")));
  if (g.status === 1)
    actions.push(
      btn(t("emConfirm"), () =>
        void run(ctx, async (s) => {
          s.confirm = { id: g.id, email: g.email ?? "", phrase: await call<string>({ type: "emergencyFingerprint", id: g.id }) };
        }),
      ),
    );
  if (g.status === 3) actions.push(btn(t("emApprove"), action(ctx, g.id, "approve")), btn(t("emReject"), action(ctx, g.id, "reject")));
  if (g.status === 4) actions.push(btn(t("emReject"), action(ctx, g.id, "reject")));
  actions.push(iconButton("trash", t("deleteNamed", g.email ?? ""), action(ctx, g.id, "delete"), { class: "icon-btn sm", disabled: em?.busy }));
  return h(
    "div",
    { class: "row" },
    icon("user"),
    h("div", { class: "body" }, h("span", { class: "title ellipsis" }, g.email || g.name || "--"), h("span", { class: "sub wrap" }, `${kindLabel(g.type)} · ${plural("days", g.waitTimeDays)} · ${statusLabel(g)}`)),
    h("span", { class: "trailing" }, ...actions),
  );
}

function grantedRow(ctx: Ctx, s: State, g: Grant): HTMLElement {
  const actions: Child[] = [];
  if (g.status === 2) actions.push(btn(t("emRequest"), action(ctx, g.id, "initiate")));
  if (g.status === 4 && g.type === 0)
    actions.push(
      btn(t("emView"), () =>
        void run(ctx, async (cur) => {
          cur.view = { id: g.id, email: g.email ?? "", items: await call<VaultItem[]>({ type: "emergencyView", id: g.id }) };
        }),
      ),
    );
  if (g.status === 4 && g.type === 1)
    actions.push(btn(t("emTakeover"), () => ((s.takeover = { id: g.id, email: g.email ?? "", password: "" }), ctx.rerender())));
  const waiting = g.status === 3 && g.recoveryInitiatedDate ? ` · ${t("emWaitsUntil", day(Date.parse(g.recoveryInitiatedDate) + g.waitTimeDays * 86_400_000))}` : "";
  return h(
    "div",
    { class: "row" },
    icon("shield"),
    h("div", { class: "body" }, h("span", { class: "title ellipsis" }, g.email || g.name || "--"), h("span", { class: "sub wrap" }, `${kindLabel(g.type)} · ${statusLabel(g)}${waiting}`)),
    actions.length ? h("span", { class: "trailing" }, ...actions) : null,
  );
}

function inviteForm(ctx: Ctx, s: State): HTMLElement {
  return h(
    "form",
    {
      class: "row stack",
      onsubmit: (e: Event) => {
        e.preventDefault();
        void run(ctx, async (cur) => {
          await call({ type: "emergencyInvite", email: cur.email, kind: cur.kind, waitDays: cur.wait });
          Object.assign(cur, { inviting: false, email: "" });
        }, true);
      },
    },
    h("input", { type: "email", required: true, "data-autofocus": "1", "aria-label": t("email"), placeholder: t("email"), value: s.email, oninput: (e: Event) => (s.email = inputVal(e)) }),
    withChevron(
      h(
        "select",
        { "aria-label": t("emAccess"), onchange: (e: Event) => ((s.kind = inputVal(e) === "1" ? 1 : 0), ctx.rerender()) },
        ...[0, 1].map((k) => h("option", { value: String(k), selected: s.kind === k }, kindLabel(k))),
      ),
    ),
    withChevron(
      h(
        "select",
        { "aria-label": t("emWait"), onchange: (e: Event) => (s.wait = Number(inputVal(e))) },
        ...WAIT_DAYS.map((d) => h("option", { value: String(d), selected: s.wait === d }, plural("days", d))),
      ),
    ),
    h("p", { class: "caption" }, t(s.kind === 1 ? "emKindTakeoverHint" : "emKindViewHint")),
    h(
      "div",
      { class: "row-actions" },
      h("button", { type: "button", class: "btn text small", disabled: s.busy, onclick: () => ((s.inviting = false), ctx.rerender()) }, t("cancel")),
      h("button", { type: "submit", class: "btn tonal small", disabled: s.busy }, t("emInvite")),
    ),
  );
}

function confirmView(ctx: Ctx, s: State, c: NonNullable<State["confirm"]>): HTMLElement {
  const close = () => ((s.confirm = undefined), ctx.rerender());
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), close), h("h1", { class: "grow" }, t("emConfirm"))),
    errAlert(s),
    h("p", {}, t("emConfirmHint", c.email)),
    h("div", { class: "field" }, h("label", {}, h("span", {}, t("fingerprintPhrase")), h("output", { class: "phrase" }, c.phrase))),
    h(
      "div",
      { class: "actions row-actions" },
      btn(t("cancel"), close),
      btn(
        t("emConfirm"),
        () =>
          void run(ctx, async (cur) => {
            await call({ type: "emergencyConfirm", id: c.id, fingerprint: c.phrase });
            cur.confirm = undefined;
          }, true),
        "btn tonal small",
      ),
    ),
  );
}

const fieldRow = (ctx: Ctx, copyId: string, label: string, value: string) =>
  h("div", { class: "row field-row" }, h("div", { class: "body" }, h("span", { class: "label" }, label), h("span", { class: "value" }, value)), copyButton(ctx, copyId, value, t("copyField", label)));

const recOf = (item: Json, k: string): Json => (isRecord(item[k]) ? item[k] : {});

function sectionRows(ctx: Ctx, item: Json): Child[] {
  const rows: Child[] = [];
  for (const k of ITEM_SECTIONS) {
    for (const [key, v] of Object.entries(recOf(item, k))) {
      // Only fields with a label: internal values (passwordRevisionDate, ...) stay out.
      const label = t(`field_${key}`);
      if (typeof v === "string" && v && label !== `field_${key}`) rows.push(fieldRow(ctx, `em.${key}`, label, v));
    }
  }
  return rows;
}

function itemRows(ctx: Ctx, item: Json): Child[] {
  const rows = sectionRows(ctx, item);
  const uris = recOf(item, "login").uris;
  if (Array.isArray(uris)) {
    for (const u of uris) if (isRecord(u) && typeof u.uri === "string") rows.push(h("div", { class: "row" }, icon("globe"), h("div", { class: "body" }, h("span", { class: "value" }, u.uri))));
  }
  if (Array.isArray(item.fields)) {
    for (const f of item.fields) {
      if (isRecord(f) && typeof f.value === "string" && f.value) rows.push(fieldRow(ctx, `em.f.${str(f.name)}`, str(f.name), f.value));
    }
  }
  return rows;
}

/** A grantor's item, read only: its name, the login, card or note fields that hold text, and notes. */
function itemView(ctx: Ctx, v: NonNullable<State["view"]>, item: Json): HTMLElement {
  const rows = itemRows(ctx, item);
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((v.item = undefined), ctx.rerender())), h("h1", { class: "grow ellipsis" }, str(item.name)), spacer()),
    rows.length ? h("div", { class: "group" }, ...rows) : null,
    typeof item.notes === "string" && item.notes ? h("div", { class: "notes" }, item.notes) : null,
  );
}

function vaultView(ctx: Ctx, s: State, v: NonNullable<State["view"]>): HTMLElement {
  if (v.item) return itemView(ctx, v, v.item);
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((s.view = undefined), ctx.rerender())), h("h1", { class: "grow ellipsis" }, t("emVaultOf", v.email))),
    errAlert(s),
    h("p", { class: "caption" }, t("emViewHint")),
    h(
      "div",
      { class: "group" },
      ...v.items.map((i) =>
        h(
          "button",
          {
            type: "button",
            class: "row",
            onclick: () => void run(ctx, async () => { v.item = await call<Json>({ type: "emergencyItem", id: v.id, itemId: i.id }); }),
          },
          h("div", { class: "body" }, h("span", { class: "title ellipsis" }, i.name || t("untitled")), h("span", { class: "sub" }, i.sub)),
        ),
      ),
    ),
  );
}

function takeoverView(ctx: Ctx, s: State, o: NonNullable<State["takeover"]>): HTMLElement {
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((s.takeover = undefined), ctx.rerender())), h("h1", { class: "grow" }, t("emTakeover"))),
    errAlert(s),
    o.done
      ? h("div", { class: "notice", role: "status" }, icon("check"), h("div", {}, t("emTakeoverDone", o.email)))
      : h(
          "form",
          {
            class: "stack",
            onsubmit: (e: Event) => {
              e.preventDefault();
              const password = o.password;
              o.password = "";
              void run(ctx, async () => {
                await call({ type: "emergencyTakeover", id: o.id, password });
                o.done = true;
              });
            },
          },
          h("p", {}, t("emTakeoverHint", o.email)),
          h("div", { class: "field" }, h("label", { for: "em-new-password" }, h("span", {}, t("emNewPassword")), h("input", { id: "em-new-password", type: "password", autocomplete: "new-password", required: true, minlength: 12, spellcheck: false, "data-autofocus": "1", oninput: (e: Event) => (o.password = inputVal(e)) }))),
          h("button", { type: "submit", class: "btn filled wide", disabled: s.busy }, t("emTakeover")),
        ),
  );
}

function emergencySubView(ctx: Ctx, s: State): HTMLElement | undefined {
  if (s.confirm) return confirmView(ctx, s, s.confirm);
  if (s.view) return vaultView(ctx, s, s.view);
  if (s.takeover) return takeoverView(ctx, s, s.takeover);
  return undefined;
}

export function emergencyScreen(ctx: Ctx): HTMLElement {
  const s = em;
  if (!s) return h("div", { class: "page" });
  const sub = emergencySubView(ctx, s);
  if (sub) return sub;
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((em = undefined), ctx.rerender())), h("h1", { class: "grow" }, t("emergencyAccess"))),
    errAlert(s),
    s.busy ? progress() : null,
    h("p", { class: "caption" }, t("emergencyAccessHint")),
    ...section(
      t("emTrusted"),
      ...(s.list?.trusted ?? []).map((g) => trustedRow(ctx, g)),
      s.inviting ? inviteForm(ctx, s) : h("button", { type: "button", class: "row", onclick: () => ((s.inviting = true), ctx.rerender()) }, icon("plus"), h("div", { class: "body" }, h("span", { class: "title" }, t("emAdd")))),
    ),
    ...section(t("emGranted"), ...(s.list?.granted ?? []).map((g) => grantedRow(ctx, s, g))),
    s.list && !s.list.granted.length ? h("p", { class: "caption" }, t("emGrantedNone")) : null,
  );
}

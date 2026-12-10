// Settings → Emergency access: trusted contacts (this account as grantor) and accounts that trust this one (grantee),
// with a read-only view of a grantor's vault and a takeover. The worker does every key operation (background/emergency.ts).
import type { VaultItem } from "../shared/messages.ts";
import type { Grant } from "../transport/emergency.ts";
import { type Child, day, errMsg, h, inputVal, isRecord, plural, revealToggle, send, t, withChevron, wordsStartWith } from "./dom.ts";
import { icon } from "./icons.ts";
import { colorize, copyButton, copyOnClick, type Ctx, iconButton, progress, section, spacer, str, topBar, webUrl } from "./vault-shared.ts";

type Json = Record<string, unknown>;
const WAIT_DAYS = [1, 2, 3, 4, 5, 6, 7, 14, 30, 90];
const ITEM_SECTIONS = ["login", "card", "identity", "sshKey", "bankAccount", "driversLicense", "passport"];
const SECRET_KEYS = new Set(["password", "code", "number", "totp", "privateKey", "ssn", "licenseNumber", "passportNumber", "accountNumber", "routingNumber"]);

interface State {
  list?: { trusted: Grant[]; granted: Grant[] };
  busy?: boolean;
  error?: string;
  armed?: string;
  inviting?: boolean;
  email: string;
  kind: 0 | 1;
  wait: number;
  confirm?: { id: string; email: string; phrase: string };
  view?: { id: string; email: string; items: VaultItem[]; query: string; item?: Json; reveal: Set<string> };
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
const armedAction = (ctx: Ctx, id: string, a: "approve" | "reject" | "delete") => () => {
  const s = em;
  if (!s) return;
  const key = `${a}:${id}`;
  if (s.armed !== key) {
    s.armed = key;
    setTimeout(() => {
      if (em !== s || s.armed !== key) return;
      s.armed = undefined;
      ctx.rerender();
    }, 4000);
    return ctx.rerender();
  }
  s.armed = undefined;
  action(ctx, id, a)();
};
const btn = (label: string, onclick: () => void, cls = "btn text small") => h("button", { type: "button", class: cls, disabled: em?.busy, onclick }, label);
const errAlert = (s: State) => (s.error ? h("div", { class: "error", role: "alert" }, icon("error"), h("div", {}, s.error)) : null);

function statusActions(ctx: Ctx, g: Grant, armed: string): Child[] {
  if (g.status === 0) return [btn(t("emReinvite"), action(ctx, g.id, "reinvite"))];
  if (g.status === 1) {
    return [
      btn(t("emConfirm"), () =>
        void run(ctx, async (s) => {
          s.confirm = { id: g.id, email: g.email ?? "", phrase: await call<string>({ type: "emergencyFingerprint", id: g.id }) };
        }),
      ),
    ];
  }
  if (g.status === 3) {
    return [
      btn(t("emApprove"), armedAction(ctx, g.id, "approve"), armed === `approve:${g.id}` ? "btn filled small" : "btn tonal small"),
      btn(t("emReject"), armedAction(ctx, g.id, "reject"), "btn text small danger"),
    ];
  }
  return g.status === 4 ? [btn(t("emReject"), armedAction(ctx, g.id, "reject"), "btn text small danger")] : [];
}

function trustedActions(ctx: Ctx, g: Grant): { actions: Child[]; armedNote: string } {
  const armed = em?.armed ?? "";
  const delArmed = armed === `delete:${g.id}`;
  const actions: Child[] = [
    ...statusActions(ctx, g, armed),
    iconButton("trash", delArmed ? t("tapAgainToDelete") : t("deleteNamed", g.email ?? ""), armedAction(ctx, g.id, "delete"), {
      class: delArmed ? "icon-btn sm danger" : "icon-btn sm delete",
      disabled: em?.busy,
    }),
  ];
  let armedNote = "";
  if (delArmed) armedNote = t("tapAgainToDelete");
  else if (armed.endsWith(`:${g.id}`)) armedNote = t("emConfirmAction");
  return { actions, armedNote };
}

function trustedRow(ctx: Ctx, g: Grant): HTMLElement {
  const { actions, armedNote } = trustedActions(ctx, g);
  return h(
    "div",
    { class: "row" },
    icon("user"),
    h(
      "div",
      { class: "body" },
      h("span", { class: "title ellipsis" }, g.email || g.name || "--"),
      h("span", { class: "sub wrap" }, `${kindLabel(g.type)} · ${plural("days", g.waitTimeDays)} · ${statusLabel(g)}`),
      armedNote ? h("span", { class: "sub wrap warn-text", role: "status" }, armedNote) : null,
    ),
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
          cur.view = { id: g.id, email: g.email ?? "", items: await call<VaultItem[]>({ type: "emergencyView", id: g.id }), query: "", reveal: new Set() };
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

function emFieldRow(ctx: Ctx, reveal: Set<string>, f: { copyId: string; label: string; value: string; secret: boolean }): HTMLElement {
  const { copyId, label, value, secret } = f;
  const shown = !secret || reveal.has(copyId);
  const valEl = h("span", { class: `value${secret ? " mono pw" : ""}` });
  if (!shown) valEl.textContent = "•".repeat(Math.min(Math.max(value.length, 8), 16));
  else if (secret) valEl.append(...colorize(value, false));
  else valEl.textContent = value;
  const toggle = () => {
    if (shown) reveal.delete(copyId);
    else reveal.add(copyId);
    ctx.rerender();
  };
  return h(
    "div",
    { class: "row field-row" },
    h("div", copyOnClick(ctx, copyId, () => value, label), h("span", { class: "label" }, label), valEl),
    h(
      "span",
      { class: "field-actions" },
      secret ? iconButton(shown ? "eyeOff" : "eye", t(shown ? "hideField" : "showField", label), toggle) : null,
      copyButton(ctx, copyId, value, t("copyField", label)),
    ),
  );
}

const recOf = (item: Json, k: string): Json => (isRecord(item[k]) ? item[k] : {});

function sectionRows(ctx: Ctx, reveal: Set<string>, item: Json): Child[] {
  const rows: Child[] = [];
  for (const k of ITEM_SECTIONS) {
    for (const [key, v] of Object.entries(recOf(item, k))) {
      // Only fields with a label: internal values (passwordRevisionDate, ...) stay out.
      const label = t(`field_${key}`);
      if (typeof v === "string" && v && label !== `field_${key}`) rows.push(emFieldRow(ctx, reveal, { copyId: `em.${key}`, label, value: v, secret: SECRET_KEYS.has(key) }));
    }
  }
  return rows;
}

function uriRows(ctx: Ctx, item: Json): Child[] {
  const uris = recOf(item, "login").uris;
  if (!Array.isArray(uris)) return [];
  const rows: Child[] = [];
  for (const [i, u] of uris.entries()) {
    if (!isRecord(u) || typeof u.uri !== "string" || !u.uri) continue;
    const uri = u.uri;
    const href = webUrl(uri);
    rows.push(
      h(
        "div",
        { class: "row" },
        icon("globe"),
        h("div", copyOnClick(ctx, `em.u.${i}`, () => uri, uri), h("span", { class: "value ellipsis" }, uri)),
        h("span", { class: "field-actions" }, href ? iconButton("external", t("openWebsite"), () => void chrome.tabs.create({ url: href })) : null, copyButton(ctx, `em.u.${i}`, uri, t("copyField", uri))),
      ),
    );
  }
  return rows;
}

function customFieldRows(ctx: Ctx, reveal: Set<string>, item: Json): Child[] {
  if (!Array.isArray(item.fields)) return [];
  const rows: Child[] = [];
  for (const [i, f] of item.fields.entries()) {
    if (isRecord(f) && typeof f.value === "string" && f.value) {
      rows.push(emFieldRow(ctx, reveal, { copyId: `em.f.${i}`, label: str(f.name) || t("untitled"), value: f.value, secret: Number(f.type) === 1 }));
    }
  }
  return rows;
}

function itemRows(ctx: Ctx, reveal: Set<string>, item: Json): Child[] {
  return [...sectionRows(ctx, reveal, item), ...uriRows(ctx, item), ...customFieldRows(ctx, reveal, item)];
}

/** A grantor's item, read only: its name, the login, card or note fields that hold text, and notes. */
function itemView(ctx: Ctx, v: NonNullable<State["view"]>, item: Json): HTMLElement {
  const rows = itemRows(ctx, v.reveal, item);
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((v.item = undefined), v.reveal.clear(), ctx.rerender())), h("h1", { class: "grow ellipsis" }, str(item.name)), spacer()),
    rows.length ? h("div", { class: "group" }, ...rows) : null,
    typeof item.notes === "string" && item.notes ? h("div", { class: "notes" }, item.notes) : null,
  );
}

function renderVaultList(ctx: Ctx, box: HTMLElement, v: NonNullable<State["view"]>) {
  const q = v.query.trim();
  const shown = q ? v.items.filter((i) => wordsStartWith(`${i.name} ${i.sub}`, q)) : v.items;
  if (!shown.length) {
    box.replaceChildren(h("div", { class: "empty" }, h("strong", {}, t(q ? "noMatches" : "emVaultEmpty"))));
    return;
  }
  box.replaceChildren(
    h(
      "div",
      { class: "group", role: "list" },
      ...shown.map((i) =>
        h(
          "button",
          {
            type: "button",
            class: "row",
            role: "listitem",
            onclick: () => void run(ctx, async () => { v.reveal.clear(); v.item = await call<Json>({ type: "emergencyItem", id: v.id, itemId: i.id }); }),
          },
          h("div", { class: "body" }, h("span", { class: "title ellipsis" }, i.name || t("untitled")), i.sub ? h("span", { class: "sub" }, i.sub) : null),
          icon("chevron"),
        ),
      ),
    ),
  );
}

function vaultView(ctx: Ctx, s: State, v: NonNullable<State["view"]>): HTMLElement {
  if (v.item) return itemView(ctx, v, v.item);
  const box = h("div");
  renderVaultList(ctx, box, v);
  const apply = (q: string) => {
    v.query = q;
    input.value = q;
    clear.hidden = !q;
    renderVaultList(ctx, box, v);
  };
  const input: HTMLInputElement = h("input", {
    type: "search",
    autocomplete: "off",
    spellcheck: false,
    "aria-label": t("searchVault"),
    placeholder: t("searchVault"),
    value: v.query,
    oninput: (e: Event) => apply(inputVal(e)),
    onkeydown: (e: KeyboardEvent) => { if (e.key === "Escape" && input.value) { e.stopPropagation(); apply(""); } },
  });
  const clear: HTMLButtonElement = h("button", { type: "button", class: "icon-btn sm", "aria-label": t("clearSearch"), title: t("clearSearch"), hidden: !v.query, onclick: () => (apply(""), input.focus()) }, icon("close"));
  return h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => ((s.view = undefined), ctx.rerender())), h("h1", { class: "grow ellipsis" }, t("emVaultOf", v.email))),
    errAlert(s),
    h("p", { class: "caption" }, t("emViewHint")),
    v.items.length ? h("div", { class: "search" }, icon("search"), input, clear) : null,
    box,
  );
}

function takeoverView(ctx: Ctx, s: State, o: NonNullable<State["takeover"]>): HTMLElement {
  const pwInput = h("input", { id: "em-new-password", type: "password", autocomplete: "new-password", required: true, minlength: 12, spellcheck: false, "data-autofocus": "1", oninput: (e: Event) => (o.password = inputVal(e)) });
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
          h("div", { class: "field" }, h("label", { for: "em-new-password" }, h("span", {}, t("emNewPassword")), pwInput), revealToggle(pwInput, t("emNewPassword"))),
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

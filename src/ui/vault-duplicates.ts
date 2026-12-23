// Logins saved more than once (same site and username), a group each, merged into one by the worker (offscreen/merge.ts).
import type { VaultItem } from "../shared/messages.ts";
import { duplicateGroups } from "../shared/search.ts";
import { type Child, h, send, t, when } from "./dom.ts";
import { icon } from "./icons.ts";
import { actionRow, vaultAction } from "./vault-item-parts.ts";
import { bindRowEvents, itemRow } from "./vault-list.ts";
import { type Ctx, errorBox, goBack, iconButton, menu, open, progress, sectionTitle, st, topBar, webUrl } from "./vault-shared.ts";

const passwordTime = (i: VaultItem): number => (i.noPassword ? 0 : (i.passwordDate ?? i.creationDate ?? 0));

async function merge(ctx: Ctx, group: VaultItem[], main: VaultItem): Promise<void> {
  // The worker checks this too; here it leads to the item, which asks for the master password.
  for (const i of group) {
    if (!i.reprompt) continue;
    const granted = await send<boolean>({ type: "repromptGranted", id: i.id });
    if (!granted.ok || !granted.data) return open(ctx, { kind: "item", id: i.id });
  }
  st.error = undefined;
  await vaultAction(ctx, { type: "mergeItems", ids: [main.id, ...group.filter((i) => i !== main).map((i) => i.id)] }, "merged", false);
}

function groupBlock(ctx: Ctx, group: VaultItem[]): Child[] {
  const items = group.toSorted((a, b) => passwordTime(b) - passwordTime(a));
  const site = items[0]?.uris.map(webUrl).find(Boolean);
  const withPassword = items.filter((i) => !i.noPassword);
  // Which password still works is not in the vault (an import is always the newest), so the user says which one stays.
  const choices = (withPassword.length ? withPassword : items).map((i) => ({
    label: t("mergeKeep", i.name || t("untitled"), when(passwordTime(i) || (i.creationDate ?? 0))),
    icon: "key" as const,
    onClick: () => void merge(ctx, items, i),
  }));
  const label = t("mergeLogins", String(items.length));
  const button: HTMLElement = actionRow("merge", label, () => menu(button, label, choices));
  button.setAttribute("aria-haspopup", "menu");
  return [sectionTitle(site ? new URL(site).host : ""), h("div", { class: "group", role: "list" }, ...items.map(itemRow)), h("div", { class: "group" }, button)];
}

export function duplicatesView(ctx: Ctx): HTMLElement {
  const groups = duplicateGroups(st.list?.items ?? []);
  const none = h("div", { class: "empty" }, icon("check"), h("strong", {}, t("duplicatesNone")));
  const page = h(
    "div",
    { class: "page" },
    topBar(iconButton("back", t("back"), () => goBack(ctx)), h("h1", {}, t("duplicates"))),
    errorBox(),
    st.busy || (!st.list && !st.error) ? progress() : null,
    groups.length ? h("p", { class: "caption" }, t("duplicatesHint")) : null,
    st.list && !groups.length ? none : null,
    ...groups.flatMap((g) => groupBlock(ctx, g)),
  );
  bindRowEvents(page, ctx);
  return page;
}

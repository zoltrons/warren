// Folders and organizations (collections, move to an org).
import type { Collection } from "../shared/messages.ts";
import { checkedOf, type Child, h, inputVal, leave, rowOf, switchOf, t, withChevron } from "./dom.ts";
import { icon } from "./icons.ts";
import { type Ctx, errorBox, iconButton, open, progress, st, str, topBar } from "./vault-shared.ts";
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
  // Older servers need the unchanged read-only collections in the request.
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
    ...body,
    st.busy ? progress() : null,
    h("div", { class: "editor-footer" }, errorBox(), h("button", { type: "button", class: "btn filled wide", disabled: st.busy || !item, onclick: () => submitOrg(ctx, id, moving, back) }, icon("check"), t(moving ? "moveToOrg" : "save"))),
  );
}

const savedName = (id: string) => st.list?.folders.find((f) => f.id === id)?.name ?? "";

export function foldersView(ctx: Ctx): HTMLElement {
  const typed = st.folderNames;
  const nameOf = (id: string) => typed.get(id) ?? savedName(id);
  // Saved: what the list now shows replaces what was typed. A failed save keeps it, with the error.
  const save = (id: string, req: Parameters<typeof vaultAction>[1]) => void vaultAction(ctx, req, "saved", false).then((ok) => ok && typed.delete(id) && ctx.rerender());
  // One compact row per folder: the name edits in place, the actions sit next to it.
  const folderRow = (id: string) => {
    // Only on a name that differs: a check on every row read as "chosen".
    const rename = h("button", { type: "submit", class: "icon-btn sm", "aria-label": t("rename"), title: t("rename"), disabled: st.busy, hidden: nameOf(id) === savedName(id) }, icon("check"));
    return h(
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
      h("input", { class: "row-input", value: nameOf(id), "aria-label": t("folderName"), spellcheck: false, oninput: (e: Event) => (typed.set(id, inputVal(e)), (rename.hidden = nameOf(id) === savedName(id))) }),
      h(
        "span",
        { class: "field-actions" },
        rename,
        // Two clicks, like the other deletes that cannot be undone: the folder and every item's place in it go.
        st.confirmDelete && st.armed === `folder:${id}`
          ? iconButton("trash", t("tapAgainToDelete"), (e) => twoTap(ctx, () => leave(rowOf(e), () => void vaultAction(ctx, { type: "deleteFolder", id }, "deleted", false)), `folder:${id}`), { class: "icon-btn sm danger", disabled: st.busy })
          : iconButton("trash", t("deleteFolder"), () => twoTap(ctx, () => {}, `folder:${id}`), { class: "icon-btn sm delete", disabled: st.busy }),
      ),
    );
  };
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

// The vault tab: picks the screen for the current route. The screens live in vault-list.ts (list, search, quick
// actions), vault-item.ts (item view), vault-edit.ts (editor), vault-tools.ts (folders, organizations, security
// report); vault-shared.ts holds their state and helpers. The generator is generator.ts.
// Talks to the service worker only; decrypted data lives here just while the popup is open.
import { generatorScreen } from "./generator.ts";
import { editView } from "./vault-edit.ts";
import { itemView, largeTypeView, qrView, repromptView } from "./vault-item.ts";
import { listView } from "./vault-list.ts";
import { noticesView } from "./notices.ts";
import { closeMenu, type Ctx, type EditDraft, loadList, setCurrentCtx, st } from "./vault-shared.ts";
import { foldersView, orgView } from "./vault-tools.ts";
import { duplicatesView } from "./vault-duplicates.ts";
import { reportView } from "./vault-report.ts";

function editScreen(ctx: Ctx, d: EditDraft, isNew: boolean): HTMLElement {
  if (st.picking) {
    const field = st.picking;
    const back = () => {
      st.picking = undefined;
      ctx.rerender();
    };
    return generatorScreen(ctx, {
      field,
      back,
      use: (value) => {
        d.data[field] = value;
        if (field === "password") st.reveal.add("edit-password");
        back();
      },
      ...(field === "username" ? { addField: (name: string, value: string) => (d.fields.push({ name, value, type: 0 }), back()) } : {}),
    });
  }
  if (st.overlay?.kind === "reprompt") return repromptView(ctx, st.overlay.id);
  return editView(ctx, isNew);
}

function routeScreen(ctx: Ctx): HTMLElement {
  const r = st.route;
  switch (r.kind) {
    case "item": return itemView(ctx, r.id);
    case "edit": return st.draft ? editScreen(ctx, st.draft, r.isNew) : listView(ctx);
    case "folders": return foldersView(ctx);
    case "report": return reportView(ctx);
    case "duplicates": return duplicatesView(ctx);
    case "notices": return noticesView(ctx);
    case "org": return orgView(ctx, r.id);
    case "list": return listView(ctx);
  }
}

export function vaultScreen(ctx: Ctx): HTMLElement {
  setCurrentCtx(ctx);
  closeMenu(); // a re-render invalidates any open popover menu
  if (!st.list && !st.loading && !st.error) void loadList(ctx);
  if (st.overlay?.kind === "large") return largeTypeView(ctx, st.overlay.text);
  if (st.overlay?.kind === "qr") return qrView(ctx, st.overlay);
  return routeScreen(ctx);
}

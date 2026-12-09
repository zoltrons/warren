// Shared vault fixture (user + 3 seeded items) so vault, autofill, inline, and passkeys can run independently.
import { TOTP_KEY, BASE, register, apiSession, page, open, fill, click, loginAs, expectUnlocked, logout } from "./harness.ts";

await open();
if (await page.getByLabel("Server URL", { exact: true }).count()) {
  await fill("Server URL", BASE);
  await click("Continue");
  await page.getByRole("heading", { name: "Log in" }).waitFor();
} else if (await page.getByRole("searchbox", { name: "Search vault" }).count()) {
  await logout();
}

export const vaultUser = await register("vault", [0, 600000, 0, 0]);
export const api = await apiSession(vaultUser);
export const work = await api.folder("Work");
await api.create({ type: 1, name: "GitHub", folderId: work.id, login: { username: "octo", password: "gh-secret-1", totp: TOTP_KEY, uris: [{ uri: "https://github.com/login", match: null }] }, fields: [{ name: "PIN", value: "4321", type: 1 }] });
// Keyed, so the attachments step covers an attachment key wrapped with the item's own key.
await api.create({ type: 2, name: "Wifi note", notes: "SSID: home\npassword: hunter2", secureNote: { type: 0 } }, true);
await api.create({ type: 3, name: "Visa", card: { cardholderName: "Ada L", number: "4111111111111111", code: "123", brand: "Visa", expMonth: "1", expYear: "2030" } });
api.done();

await loginAs(vaultUser);
await expectUnlocked();

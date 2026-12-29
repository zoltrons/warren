// e2e group "inline": inline menu, save bar, card and identity fill.
// Runs alone with --only inline (run.ts), together with the groups it imports.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { call } from "../../src/transport/http.ts";
import { type Page } from "playwright-core";
import { TOTP_KEY, wasm, totpNow, BASE, step, poll, apiSession, frameOf, SITE, ctx, sw, page, openSettings, popupUrl, fill, unlockIfLocked, rows } from "./harness.ts";
import { vaultUser } from "./vault-fixture.ts";
import { loginPage, reopenPopup, fieldValues } from "./autofill.ts";
export { frameOf };

export const values = (p: Page | import("playwright-core").Frame, ids: string[]) =>
  p.evaluate((ids) => ids.map((id) => (document.getElementById(id) as HTMLInputElement).value), ids);

await step("inline menu: focusing the username lists site matches; picking one fills", async () => {
  await unlockIfLocked();
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  const menu = await frameOf(loginPage, "menu.html");
  await menu.getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual(await fieldValues(), ["local-user", "local-pass-2"]);
  await loginPage.locator("[data-warren=menu]").waitFor({ state: "detached" });
  await loginPage.waitForTimeout(100);
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 0, "menu reopened after the fill");
});

await step("inline menu: an email-first sign-in does not fill a different login form", async () => {
  await loginPage.goto(`${SITE}/two-logins`);
  await loginPage.click("#first");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("first") as HTMLInputElement).value !== "");
  assert.deepEqual(await values(loginPage, ["first", "u", "p"]), ["local-user", "", ""]);
});

await step("inline menu: ArrowDown enters the list, ArrowUp returns to the field, Enter fills", async () => {
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  const menu = await frameOf(loginPage, "menu.html");
  // Only the menu's own frame can send it back: the page posting the same text changes nothing.
  await loginPage.evaluate(() => postMessage("warren:back", "*"));
  await loginPage.waitForTimeout(200);
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 1, "a page message closed the menu");
  // The menu gives its first row focus whenever its frame gets focus (menu.ts). The page must not be able to give
  // it that focus and put a row under the user's Enter: the closed shadow root keeps the frame out of window.frames.
  assert.equal(await loginPage.evaluate(() => frames.length), 0, "the page can reach the menu's frame");
  await loginPage.keyboard.press("ArrowDown");
  await menu.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.endsWith(", Local app"));
  await loginPage.keyboard.press("ArrowUp"); // above the first row: back to the field, menu closed
  await loginPage.waitForFunction(() => document.activeElement?.id === "u" && !document.querySelector("[data-warren=menu]"));
  await loginPage.click("#u"); // a click reopens a dismissed menu
  await frameOf(loginPage, "menu.html");
  await loginPage.keyboard.press("ArrowDown");
  await loginPage.keyboard.press("Enter");
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual(await fieldValues(), ["local-user", "local-pass-2"]);
});

await step("blocked websites: no inline menu there until unblocked", async () => {
  await openSettings("Autofill");
  const address = page.getByRole("textbox", { name: "Block" });
  await address.fill("http://localhost:8099/login");
  // The settings screen can rebuild between typing and submitting.
  const badge = page.getByLabel("Show the match count on the toolbar icon");
  await badge.uncheck();
  await badge.check();
  assert.equal(await address.inputValue(), "http://localhost:8099/login");
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await page.getByText("localhost", { exact: true }).waitFor();
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  await loginPage.waitForTimeout(250);
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 0, "menu on a blocked site");
  await page.getByRole("button", { name: "Unblock localhost" }).click();
  await page.getByRole("button", { name: "Unblock localhost" }).waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  await frameOf(loginPage, "menu.html");
});

await step("inline menu: fields in an open shadow root and in an iframe", async () => {
  await loginPage.goto(`${SITE}/shadow`);
  await loginPage.locator("#u").click(); // Playwright pierces open shadow roots
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("host")!.shadowRoot!.getElementById("p") as HTMLInputElement).value !== "");
  await loginPage.goto(`${SITE}/framed`);
  const inner = loginPage.frameLocator("#f");
  await inner.locator("#u").click();
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  const f = loginPage.frames().find((x) => x.url() === `${SITE}/login`)!;
  await f.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual(await values(f, ["u", "p"]), ["local-user", "local-pass-2"]);
});

await step("popup fill: reaches a login form inside a same-origin iframe", async () => {
  await loginPage.goto(`${SITE}/framed`);
  const inner = loginPage.frames().find((f) => f.url() === `${SITE}/login`)!;
  await inner.waitForFunction(() => !!document.getElementById("u"));
  await reopenPopup();
  // The site section and the vault list both offer Fill: the site section comes first.
  await page.getByRole("button", { name: "Fill Local app" }).first().click();
  await inner.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual(await values(inner, ["u", "p"]), ["local-user", "local-pass-2"]);
  // The fill focuses the fields it writes; the inline menu must not open over the fill.
  await loginPage.waitForTimeout(100);
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 0, "menu opened after the popup fill");
});

await step("inline menu: card fields list cards and fill name, number, expiry and code", async () => {
  await loginPage.goto(`${SITE}/card`);
  await loginPage.click("#cc");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /^Visa/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("cc") as HTMLInputElement).value !== "");
  assert.deepEqual(await values(loginPage, ["cn", "cc", "m", "y", "cvc"]), ["Ada L", "4111111111111111", "01", "2030", "123"]);
});

await step("inline menu: a field in a tiny iframe gets its menu drawn by the top page, and the pick fills it", async () => {
  await loginPage.goto(`${SITE}/tiny-frame`);
  await loginPage.frameLocator("#f").locator("#cc").click();
  const option = (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /^Visa/ });
  await option.waitFor();
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 1, "the top page drew no menu");
  const box = await loginPage.evaluate(() => [document.getElementById("f")!.getBoundingClientRect().bottom, document.querySelector("[data-warren=menu]")!.getBoundingClientRect().top]);
  assert.ok(box[1]! >= box[0]! - 44 && box[1]! <= box[0]! + 8, `menu not under the frame's field: ${JSON.stringify(box)}`);
  await option.click();
  const f = loginPage.frames().find((x) => x.url().endsWith("/card-number"))!;
  await f.waitForFunction(() => (document.getElementById("cc") as HTMLInputElement).value !== "");
  assert.equal((await values(f, ["cc"]))[0], "4111111111111111");
  await loginPage.locator("[data-warren=menu]").waitFor({ state: "detached" });
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 0, "the top page's menu stayed after the fill");
});

await step("inline menu: a card form split over one frame per field is filled by one pick", async () => {
  await loginPage.goto(`${SITE}/split-card`);
  await loginPage.frameLocator("#number").locator("#cc").click();
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /^Visa/ }).click();
  const frame = (path: string) => loginPage.frames().find((x) => x.url().endsWith(path))!;
  await frame("/card-cvc").waitForFunction(() => (document.getElementById("cvc") as HTMLInputElement).value !== "");
  assert.deepEqual([(await values(frame("/card-number"), ["cc"]))[0], (await values(frame("/card-exp"), ["exp"]))[0], (await values(frame("/card-cvc"), ["cvc"]))[0]], ["4111111111111111", "01/30", "123"]);
});

await step("inline menu: identity fields list identities and fill name, e-mail, phone and address", async () => {
  await reopenPopup();
  await page.getByRole("button", { name: "New item" }).click();
  await page.getByLabel("Item type").selectOption({ label: "Identity" });
  await fill("Name", "My identity");
  await fill("First name", "Ada");
  await fill("Last name", "Lovelace");
  await fill("Email", "ada@example.test");
  await fill("Phone", "5551234");
  await fill("Address 1", "12 Analytical St");
  await fill("City / Town", "London");
  await fill("Postal code", "N1 9GU");
  await page.getByRole("button", { name: "Save" }).click();
  await rows().filter({ hasText: "My identity" }).first().waitFor(); // also listed under Identities for the open site
  await loginPage.goto(`${SITE}/identity`);
  await loginPage.click("#fn");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /^My identity/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("fn") as HTMLInputElement).value !== "");
  assert.deepEqual(await values(loginPage, ["fn", "ln", "em", "ph", "ad", "ci", "zi"]), ["Ada", "Lovelace", "ada@example.test", "5551234", "12 Analytical St", "London", "N1 9GU"]);
});

await step("new item: the form starts on the active tab's site, other types start unnamed", async () => {
  await reopenPopup();
  await page.getByRole("button", { name: "New item" }).click();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "localhost");
  assert.equal(await page.getByLabel("Website 1").inputValue(), SITE);
  await page.getByLabel("Item type").selectOption({ label: "Card" });
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "");
  await page.getByRole("button", { name: "Cancel" }).click(); // the type changed: warns first
  await page.getByRole("button", { name: "Cancel" }).click();
});

await step("inline menu: a login only the server ties to this site says where it was saved before it fills", async () => {
  const s = await apiSession(vaultUser);
  const equivalent = (groups: string[][]) => call(BASE, "POST", "/api/settings/domains", { token: s.token, json: { equivalentDomains: groups, excludedGlobalEquivalentDomains: [] } });
  // The domains first: the item's own push starts a sync, which must not come back without them.
  await equivalent([["127.0.0.1", "other.test"]]);
  const { id } = await s.create({ type: 1, name: "Other site", login: { username: "elsewhere", password: "other-pw", uris: [{ uri: "http://other.test" }] } });
  const sync = () => page.evaluate(() => chrome.runtime.sendMessage({ type: "sync" }));
  const held = () => sw.evaluate(async (id) => {
    const { vault } = await chrome.storage.local.get<Record<string, any>>("vault");
    return JSON.stringify(vault.equivalentDomains ?? []).includes("other.test") && vault.ciphers.some((c: { id: string }) => c.id === id);
  }, id);
  await poll("the item and the domains to arrive", async () => (await sync(), held()));
  const other = await ctx.newPage();
  try {
    await other.goto("http://127.0.0.1:8099/login");
    await other.bringToFront();
    await other.click("#u");
    const menu = await frameOf(other, "menu.html");
    await menu.getByRole("option", { name: /Other site/ }).click();
    await menu.getByRole("alert").filter({ hasText: "saved for other.test" }).waitFor();
    assert.deepEqual(await values(other, ["u", "p"]), ["", ""]);
    await menu.getByRole("button", { name: "Cancel" }).click();
    await menu.getByRole("option", { name: /Other site/ }).click();
    await menu.getByRole("button", { name: "Fill anyway" }).click();
    await other.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value === "other-pw");
  } finally {
    await other.close();
    await equivalent([]);
    await call(BASE, "DELETE", `/api/ciphers/${id}`, { token: s.token });
    s.done();
    await poll("the item to go again", async () => (await sync(), !(await held())));
  }
});

await step("inline menu: a site without a login offers to add one, which opens the form for that site", async () => {
  const other = await ctx.newPage();
  await other.goto("http://127.0.0.1:8099/login");
  await other.bringToFront();
  await other.click("#u");
  const menu = await frameOf(other, "menu.html");
  // Playwright does not list the action popup as a page: watch the call, and that the popup took the request.
  await sw.evaluate(() => {
    const real = chrome.action.openPopup;
    const probe = { result: "", restore: () => Object.defineProperty(chrome.action, "openPopup", { configurable: true, value: real }) };
    Object.assign(globalThis, { popupProbe: probe });
    Object.defineProperty(chrome.action, "openPopup", { configurable: true, value: async () => {
      try {
        await real.call(chrome.action);
        probe.result = "opened";
      } catch (error) {
        probe.result = String(error);
        throw error;
      }
    } });
  });
  const result = () => sw.evaluate(() => (globalThis as any).popupProbe.result);
  try {
    await menu.getByRole("option", { name: "Add a login" }).click();
    await poll("Add a login opening the popup", async () => Boolean(await result()));
    assert.equal(await result(), "opened");
    await poll("popup consuming the request", () => sw.evaluate(async () => (await chrome.storage.session.get("session")).session.newLogin === undefined));
  } finally {
    await sw.evaluate(() => {
      (globalThis as any).popupProbe.restore();
      delete (globalThis as any).popupProbe;
    });
    await other.close();
  }
  // What the action popup does with the request, in a tab the test can read. It is taken only once.
  await sw.evaluate(async () => {
    const { session } = await chrome.storage.session.get("session");
    await chrome.storage.session.set({ session: { ...session, newLogin: "http://127.0.0.1:8099" } });
  });
  await reopenPopup();
  await page.getByRole("heading", { name: "New item" }).waitFor();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "127.0.0.1");
  assert.equal(await page.getByLabel("Website 1").inputValue(), "http://127.0.0.1:8099");
  await reopenPopup();
  await page.getByRole("button", { name: "New item" }).waitFor();
});

// Keep the native popup probe above independent of the unlock popup, which Playwright cannot close.
await step("inline menu: unlocking leaves the form empty until an account is picked", async () => {
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "lock" }));
  await loginPage.goto(`${SITE}/login`);
  await loginPage.bringToFront();
  await loginPage.click("#u");
  const locked = await frameOf(loginPage, "menu.html");
  await locked.getByRole("button", { name: /Unlock/ }).click();
  await loginPage.locator("[data-warren=menu]").waitFor({ state: "detached" });
  assert.equal(await sw.evaluate(async () => !!(await chrome.storage.session.get("session")).session.resume), false);
  await unlockIfLocked();
  await loginPage.bringToFront();
  await loginPage.click("#u");
  const choice = (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ });
  await choice.waitFor();
  assert.deepEqual(await fieldValues(), ["", ""]);
  await choice.click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual(await fieldValues(), ["local-user", "local-pass-2"]);
});

await step("inline menu: a site with a login only offers Create account on a registration form", async () => {
  await loginPage.bringToFront();
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  const menu = await frameOf(loginPage, "menu.html");
  await menu.getByRole("option", { name: /, Local app$/ }).waitFor();
  assert.equal(await menu.getByRole("option", { name: "Create account" }).count(), 0);
  await menu.getByRole("button", { name: "Add a login" }).waitFor(); // the footer's plus, whatever the list holds
  await loginPage.goto(`${SITE}/register`);
  await loginPage.click("#u");
  const signup = await frameOf(loginPage, "menu.html");
  await signup.getByRole("option", { name: "Create account" }).waitFor();
  assert.equal(await signup.getByRole("button", { name: "Add a login" }).count(), 0);
  assert.equal(await signup.getByRole("option", { name: "Generate and fill password" }).count(), 0);
});

await step("inline menu: a registration form offers a new e-mail alias once a service is set up, and fills it", async () => {
  // Without a service the row is not there (an earlier step set a key: clear it first).
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "setAliasSettings", settings: { vendor: "simplelogin", token: "", baseUrl: "", domain: "", prefix: false } }));
  await loginPage.bringToFront();
  await loginPage.goto(`${SITE}/register`);
  await loginPage.click("#u");
  const before = await frameOf(loginPage, "menu.html");
  await before.getByRole("option", { name: "Create account" }).waitFor();
  assert.equal(await before.getByRole("option", { name: "New e-mail alias" }).count(), 0);
  // A SimpleLogin that lives on this machine: what the extension sends, and what it answers.
  const seen: { url: string; key: string | undefined }[] = [];
  const stub = createServer((req, res) => {
    seen.push({ url: req.url ?? "", key: req.headers.authentication as string | undefined });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ alias: "fresh.alias@sl.example" }));
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
  try {
    await page.evaluate((b) => chrome.runtime.sendMessage({ type: "setAliasSettings", settings: { vendor: "simplelogin", token: "sl-inline-key", baseUrl: b, domain: "", prefix: false } }), base);
    await loginPage.goto(`${SITE}/register`);
    await loginPage.click("#u");
    await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: "New e-mail alias" }).click();
    await loginPage.waitForFunction(() => (document.getElementById("u") as HTMLInputElement).value !== "");
    assert.equal(await loginPage.inputValue("#u"), "fresh.alias@sl.example");
    assert.equal(seen.length, 1);
    assert.match(seen[0]!.url, /^\/api\/alias\/random\/new\?hostname=localhost$/);
    assert.equal(seen[0]!.key, "sl-inline-key");
    // Let the alias frame fade out so frameOf cannot select it instead of the password menu.
    await loginPage.locator("[data-warren=menu]").waitFor({ state: "detached" });
    await loginPage.click("#p");
    const passwords = await frameOf(loginPage, "menu.html");
    await passwords.getByRole("option", { name: "Generate and fill password" }).waitFor();
    assert.equal(await passwords.getByRole("option", { name: "New e-mail alias" }).count(), 0);
  } finally {
    stub.close();
    await page.evaluate(() => chrome.runtime.sendMessage({ type: "setAliasSettings", settings: { vendor: "simplelogin", token: "", baseUrl: "", domain: "", prefix: false } }));
  }
});

await step("inline menu: it opens right under its field, also on a page taller than the window", async () => {
  await loginPage.bringToFront();
  await loginPage.goto(`${SITE}/login`);
  await loginPage.evaluate(() => { document.body.style.minHeight = "3000px"; });
  await loginPage.click("#u");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  const [field, menu] = await loginPage.evaluate(() => ["#u", "[data-warren=menu]"].map((s) => { const r = document.querySelector(s)!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left }; }));
  assert.ok(Math.abs(menu!.top - field!.bottom - 4) < 1, JSON.stringify({ field, menu }));
  assert.ok(Math.abs(menu!.left - field!.left) < 1, JSON.stringify({ field, menu }));
  await loginPage.keyboard.press("Escape");
});

await step("inline menu: Escape closes it for this visit to the field; coming back with Tab opens it again", async () => {
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  const initialUrl = (await frameOf(loginPage, "menu.html")).url();
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  await loginPage.keyboard.press("Escape");
  await loginPage.locator("[data-warren=menu]").waitFor({ state: "detached" });
  // ArrowDown brings it back from the keyboard; a second one enters it.
  await loginPage.keyboard.press("ArrowDown");
  const reopened = await frameOf(loginPage, "menu.html");
  assert.ok(reopened.url() !== initialUrl, "a new menu must have a fresh nonce");
  await reopened.getByRole("option", { name: /, Local app$/ }).waitFor();
  await loginPage.keyboard.press("Escape");
  await loginPage.locator("[data-warren=menu]").waitFor({ state: "detached" });
  await loginPage.keyboard.type("x");
  await loginPage.waitForTimeout(100);
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 0, "a dismissed menu came back while typing");
  // Tab to the next field: its menu opens (the field left behind must not cancel it).
  await loginPage.keyboard.press("Tab");
  await loginPage.waitForFunction(() => document.activeElement?.id === "p" && !!document.querySelector("[data-warren=menu]"));
  await loginPage.waitForTimeout(250);
  assert.ok(await loginPage.evaluate(() => !!document.querySelector("[data-warren=menu]")), "the password field's menu went away");
  const pwMenu = await frameOf(loginPage, "menu.html");
  await loginPage.keyboard.press("Shift+Tab");
  await poll("password menu closed", async () => pwMenu.isDetached());
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  await loginPage.keyboard.press("Escape");
});

await step("inline menu: typing hides it, emptying the field brings it back", async () => {
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  await loginPage.keyboard.type("lo");
  await loginPage.locator("[data-warren=menu]").waitFor({ state: "detached" });
  await loginPage.keyboard.press("Backspace");
  await loginPage.keyboard.press("Backspace");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  await loginPage.keyboard.press("Escape");
});

await step("inline menu: a login inside a modal dialog gets a menu above it that takes the click", async () => {
  await loginPage.bringToFront();
  await loginPage.goto(`${SITE}/modal`);
  await loginPage.click("#u");
  const option = (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ });
  await option.waitFor();
  assert.equal(await loginPage.evaluate(() => !!document.querySelector("dialog [data-warren=menu]:popover-open")), true, "menu not in the dialog's top layer");
  await option.click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
});

await step("inline menu: a focus-trapping modal keeps the menu usable from the keyboard", async () => {
  await loginPage.goto(`${SITE}/trap`);
  await loginPage.click("#u");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  assert.equal(await loginPage.evaluate(() => !!document.querySelector("#m [data-warren=menu]")), true, "menu outside the modal");
  await loginPage.keyboard.press("ArrowDown");
  await loginPage.keyboard.press("Enter");
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
});

await step("inline menu: at the bottom of the window it opens above its field, and follows a layout shift", async () => {
  await loginPage.goto(`${SITE}/bottom`);
  await loginPage.click("#u");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  const boxes = () => loginPage.evaluate(() => ["#u", "[data-warren=menu]"].map((s) => { const r = document.querySelector(s)!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, right: r.right }; }));
  let [field, menu] = await boxes();
  assert.ok(Math.abs(menu!.bottom - (field!.top - 4)) < 1, JSON.stringify({ field, menu }));
  assert.ok(menu!.right <= (await loginPage.evaluate(() => innerWidth)), "menu past the right edge");
  // Content above the form shrinks: the field moves up, no scroll event, and the menu goes with it.
  await loginPage.evaluate(() => { (document.body.firstElementChild as HTMLElement).style.height = "200px"; });
  await loginPage.waitForTimeout(200);
  [field, menu] = await boxes();
  assert.ok(Math.abs(menu!.top - (field!.bottom + 4)) < 1, `after the shift: ${JSON.stringify({ field, menu })}`);
  await loginPage.keyboard.press("Escape");
});

await step("inline menu: a login inside a closed shadow root gets the menu and fills", async () => {
  await loginPage.goto(`${SITE}/closed-shadow`);
  const r = await loginPage.evaluate(() => { const b = (window as unknown as { root: ShadowRoot }).root.getElementById("u")!.getBoundingClientRect(); return { x: b.left + 5, y: b.top + b.height / 2 }; });
  await loginPage.mouse.click(r.x, r.y);
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => ((window as unknown as { root: ShadowRoot }).root.getElementById("p") as HTMLInputElement).value !== "");
  assert.equal(await loginPage.evaluate(() => ((window as unknown as { root: ShadowRoot }).root.getElementById("u") as HTMLInputElement).value), "local-user");
});

await step("inline menu: a floating label that focuses its field on the user's press opens the menu", async () => {
  await loginPage.goto(`${SITE}/float-login`);
  await loginPage.click("#ul");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  // A press elsewhere that the page answers by focusing the field from script opens nothing.
  await loginPage.goto(`${SITE}/float-login`);
  await loginPage.evaluate(() => document.body.addEventListener("mousedown", (e) => { if (e.target === document.body) { e.preventDefault(); setTimeout(() => document.getElementById("u")!.focus(), 50); } }));
  await loginPage.mouse.click(600, 400);
  await loginPage.waitForTimeout(200);
  assert.equal(await loginPage.locator("[data-warren=menu]").count(), 0);
});

await step("inline menu: a page that removes the menu does not leave its field without one", async () => {
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).waitFor();
  await loginPage.evaluate(() => document.querySelector("[data-warren=menu]")!.remove());
  await loginPage.click("#u");
  await loginPage.waitForFunction(() => !!document.querySelector("[data-warren=menu]"));
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
});

await step("inline menu: a login with each input in its own shadow root gets the menu and fills", async () => {
  await loginPage.bringToFront();
  await loginPage.goto(`${SITE}/split-shadow`);
  await loginPage.click("#u");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => document.querySelector("x-b")!.shadowRoot!.querySelector("input")!.value !== "");
  assert.equal(await loginPage.evaluate(() => document.querySelector("x-a")!.shadowRoot!.querySelector("input")!.value), "local-user");
});

export const setSetting = (patch: Record<string, unknown>) => page.evaluate((m) => chrome.runtime.sendMessage(m), { type: "setSettings", ...patch });

await step("page load: a login rendered long after load is still filled, once", async () => {
  await setSetting({ autofillOnPageLoad: true });
  try {
    await loginPage.bringToFront();
    await loginPage.goto(`${SITE}/late-login`);
    await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement | null)?.value, undefined, { timeout: 10_000 });
    assert.ok(await loginPage.getAttribute("#p", "data-warren-autofilled"), "the filled field is not marked");
  } finally {
    await setSetting({ autofillOnPageLoad: false });
  }
});

await step("inline menu: a middle cell fills the whole verification code in order", async () => {
  await loginPage.goto(`${SITE}/split-code`);
  await loginPage.click("#digit3");
  const menu = await frameOf(loginPage, "menu.html");
  const option = menu.getByRole("option", { name: /Verification code · Local app$/ });
  await option.waitFor();
  assert.equal(await menu.getByRole("option").count(), 1, "logins without a TOTP must stay out of the code menu");
  await option.click();
  await loginPage.waitForFunction(() => [...document.querySelectorAll("input")].every((el) => /^\d$/.test(el.value)));
  const code = (await values(loginPage, Array.from({ length: 6 }, (_, i) => `digit${i}`))).join("");
  assert.ok([totpNow().code, JSON.parse(wasm.totp(TOTP_KEY, Date.now() - 30_000)).code].includes(code));
});

await step("inline menu: autocomplete=off on a lone code box offers the logins and fills the code", async () => {
  await loginPage.goto(`${SITE}/otp`);
  await loginPage.click("#code");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /Verification code · Local app$/ }).click();
  await loginPage.waitForFunction(() => /^\d{6}$/.test((document.getElementById("code") as HTMLInputElement).value));
});

await step("autosubmit: off by default, and with the setting a fill presses the login button", async () => {
  await loginPage.goto(`${SITE}/autosubmit`);
  await loginPage.click("#u");
  await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.equal(await loginPage.evaluate(() => (window as unknown as { submitted?: boolean }).submitted ?? false), false);
  await setSetting({ autosubmit: true });
  try {
    await loginPage.goto(`${SITE}/autosubmit`);
    await loginPage.click("#u");
    await (await frameOf(loginPage, "menu.html")).getByRole("option", { name: /, Local app$/ }).click();
    await loginPage.waitForFunction(() => (window as unknown as { submitted?: boolean }).submitted === true);
  } finally {
    await setSetting({ autosubmit: false });
  }
});

await step("a frame without page.js (opened before an update) gets it injected for a fill", async () => {
  await loginPage.goto(`${SITE}/login`);
  await loginPage.bringToFront();
  await sw.evaluate(async (site) => {
    const [tab] = await chrome.tabs.query({ url: `${site}/*`, active: true });
    await chrome.scripting.executeScript({ target: { tabId: tab!.id! }, func: () => void delete (globalThis as { warren?: unknown }).warren });
  }, SITE);
  const { data } = await page.evaluate(() => chrome.runtime.sendMessage({ type: "pageMatches" }));
  const id = data.items.find((i: { name: string }) => i.name === "Local app").id;
  // A fill names the page the popup showed (pageMatches).
  const r = await page.evaluate(([id, tabId, origin]) => chrome.runtime.sendMessage({ type: "fill", id, tabId, origin }), [id, data.tabId, data.origin]);
  assert.ok(r.data?.filled, JSON.stringify(r));
  assert.equal(await loginPage.inputValue("#u"), "local-user");
});

await step("custom fields: every type fills by name, a linked one with its login's username", async () => {
  await loginPage.bringToFront();
  await loginPage.goto(`${SITE}/custom`);
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Local app");
  s.done();
  const { data } = await page.evaluate(() => chrome.runtime.sendMessage({ type: "pageMatches" }));
  const id = data.items.find((i: { name: string }) => i.name === "Local app").id;
  const { data: item } = await page.evaluate((id) => chrome.runtime.sendMessage({ type: "getItem", id }), id);
  const fields = [
    ...(item.fields ?? []),
    { name: "member_no", value: "M-77", type: 1, linkedId: null },
    { name: "terms", value: "true", type: 2, linkedId: null },
    { name: "alias", value: null, type: 3, linkedId: 100 },
  ];
  const saved = await page.evaluate((item) => chrome.runtime.sendMessage({ type: "saveItem", item }), { ...item, fields });
  assert.ok(saved.ok, JSON.stringify(saved));
  // A fill names the page the popup showed (pageMatches).
  const r = await page.evaluate(([id, tabId, origin]) => chrome.runtime.sendMessage({ type: "fill", id, tabId, origin }), [id, data.tabId, data.origin]);
  assert.ok(r.data?.filled, JSON.stringify(r));
  assert.deepEqual(await Promise.all(["#u", "#p", "#member", "#alias"].map((f) => loginPage.inputValue(f))), [c.login.username, c.login.password, "M-77", c.login.username]);
  assert.equal(await loginPage.isChecked("#terms"), true);
  // Put the fields back on the current copy: the one read before the save above is stale now, and the server
  // refuses a stale draft.
  const { data: fresh } = await page.evaluate((id) => chrome.runtime.sendMessage({ type: "getItem", id }), id);
  await page.waitForTimeout(1100); // the server's revision dates have 1 s granularity
  const restored = await page.evaluate((item) => chrome.runtime.sendMessage({ type: "saveItem", item }), { ...fresh, fields: item.fields ?? null });
  assert.ok(restored.ok, JSON.stringify(restored));
});

await step("custom fields: Pick from page adds the clicked field to the unsaved editor; Esc adds nothing", async () => {
  const draft = (name: string) => ({ draft: { base: { type: 1 }, type: 1, name, notes: "", folderId: "", favorite: false, reprompt: false, data: {}, uris: [], autofillOnPageLoad: null, fields: [] }, isNew: true });
  const start = async (name: string, path = "/custom", prep?: () => Promise<unknown>) => {
    await loginPage.goto(`${SITE}${path}`);
    await prep?.();
    await loginPage.bringToFront();
    const r = await page.evaluate((d) => chrome.runtime.sendMessage({ type: "startFieldPicker", draft: JSON.stringify(d), panel: true }), draft(name));
    assert.ok(r.ok, JSON.stringify(r));
    await loginPage.locator("[data-warren=picker]").waitFor({ state: "attached" });
  };
  await page.waitForTimeout(200); // let the popup settle before starting a pick
  await start("Picked item");
  // The page hears nothing of the pointer: no hover, middle click or click on its field.
  const pageSaw = () => loginPage.evaluate(() => (window as unknown as { pageSaw?: string[] }).pageSaw ?? []);
  await loginPage.evaluate(() => {
    const w = window as unknown as { pageSaw: string[] };
    w.pageSaw = [];
    for (const type of ["click", "mouseover", "mousemove", "auxclick", "contextmenu"]) document.getElementById("terms")!.addEventListener(type, () => w.pageSaw.push(type));
  });
  await loginPage.hover("#terms");
  await loginPage.click("#terms", { button: "middle" });
  await loginPage.click("#terms", { button: "right" });
  assert.equal(await loginPage.locator("[data-warren=picker]").count(), 1, "a middle click picked");
  await loginPage.click("#terms");
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  assert.equal(await loginPage.isChecked("#terms"), false, "the pick reached the page");
  assert.deepEqual(await pageSaw(), []);
  await reopenPopup();
  await page.getByRole("heading", { name: "New item" }).waitFor();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Picked item");
  assert.equal(await page.getByLabel("Field on the page").inputValue(), "terms");
  // Focus is on the new row, not on the item's Name box, and it stays there once the vault has synced.
  await page.waitForTimeout(150);
  assert.ok(await page.locator(".field-card").last().evaluate((el) => el.contains(document.activeElement)), `focus is on ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120))}`);
  assert.equal(await page.getByLabel("Name", { exact: true }).evaluate((el) => el === document.activeElement), false);
  assert.ok(await page.locator(".field-card").last().evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), "the new row is off screen");
  assert.equal(await page.getByRole("button", { name: "Pick from page" }).count(), 1);

  await page.getByText("Ticks").waitFor();

  // A field that holds what the item has links to it; one the engine cannot name stays the user's own text.
  await start("Linked item");
  await loginPage.click("#p");
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  await reopenPopup();
  assert.equal(await page.getByLabel("Comes from this item's").inputValue(), "101");
  assert.equal(await page.getByLabel("Type", { exact: true }).inputValue(), "3");
  await page.getByText("with this item's Password").waitFor();
  await start("Own text item");
  await loginPage.click("#member");
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  await reopenPopup();
  assert.equal(await page.getByLabel("Type", { exact: true }).inputValue(), "0");
  assert.equal(await page.getByLabel("Value to fill").count(), 1);

  // A floating label over the field takes the click: the field under it is the pick.
  await start("Floating item", "/floating");
  await loginPage.click("#fl");
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  await reopenPopup();
  assert.equal(await page.getByLabel("Field on the page").inputValue(), "email");
  // A field in a modal dialog opened before the picker: the picker sits above it in the top layer.
  await start("Dialog item", "/floating", () => loginPage.evaluate(() => (document.getElementById("d") as HTMLDialogElement).showModal()));
  assert.ok(await loginPage.locator("[data-warren=picker]").evaluate((el) => el.matches(":popover-open")), "the picker is not in the top layer");
  await loginPage.click("#code");
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  await reopenPopup();
  assert.equal(await page.getByLabel("Field on the page").inputValue(), "code");

  // A field in another origin's frame: that frame takes the pick.
  // A srcdoc frame runs no picker: it stays under the top page's dark layer.
  await start("Frame item", "/tiny-frame", () =>
    loginPage.evaluate(() => document.body.insertAdjacentHTML("beforeend", `<iframe id="sd" srcdoc="<p>ad</p>" style="width:300px;height:44px;border:0"></iframe>`)),
  );
  await loginPage.frameLocator("#f").locator("[data-warren=picker]").waitFor({ state: "attached" });
  await loginPage.mouse.move(2, 2);
  await loginPage.waitForTimeout(100);
  // Brightness of a white spot under the picker: one dark layer halves it, two would quarter it, none leaves it white.
  const light = async (sel: string) => {
    const b = (await loginPage.locator(sel).boundingBox())!;
    const png = (await loginPage.screenshot({ clip: { x: b.x + b.width - 6, y: b.y + 4, width: 1, height: 1 } })).toString("base64");
    return loginPage.evaluate(async (src) => {
      const img = new Image();
      img.src = `data:image/png;base64,${src}`;
      await img.decode();
      const c = new OffscreenCanvas(1, 1).getContext("2d")!;
      c.drawImage(img, 0, 0);
      return c.getImageData(0, 0, 1, 1).data[0]!;
    }, png);
  };
  for (const sel of ["p", "#f", "#sd"]) {
    const v = await light(sel);
    assert.ok(v > 100 && v < 160, `${sel} is not under exactly one dark layer: ${v}`);
  }
  await loginPage.frameLocator("#f").locator("#cc").click();
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  await reopenPopup();
  assert.equal(await page.getByLabel("Field on the page").inputValue(), "cc");

  await start("Cancelled item");
  await loginPage.keyboard.press("Escape");
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  await reopenPopup();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Cancelled item");
  assert.equal(await page.getByLabel("Field on the page").count(), 0);

  await start("Abandoned item");
  await reopenPopup();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Abandoned item");
  await loginPage.locator("[data-warren=picker]").waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Cancel" }).click();
});

await step("custom fields: the context menu copies a field's name", async () => {
  await loginPage.goto(`${SITE}/custom`);
  await loginPage.click("#member", { button: "right" });
  await loginPage.keyboard.press("Escape");
  const name = await sw.evaluate(async (site) => {
    const [tab] = await chrome.tabs.query({ url: `${site}/*`, active: true });
    return chrome.tabs.sendMessage(tab!.id!, { type: "clickedFieldName" }, { frameId: 0 });
  }, SITE);
  assert.equal(name, "member");
  // A floating label over the field takes the right click: the field under it is named.
  await loginPage.goto(`${SITE}/floating`);
  await loginPage.click("#fl", { button: "right" });
  await loginPage.keyboard.press("Escape");
  const under = await sw.evaluate(async (site) => {
    const [tab] = await chrome.tabs.query({ url: `${site}/*`, active: true });
    return chrome.tabs.sendMessage(tab!.id!, { type: "clickedFieldName" }, { frameId: 0 });
  }, SITE);
  assert.equal(under, "email");
});

await step("save bar: a single-page app's plain Sign in button offers the save", async () => {
  await loginPage.goto(`${SITE}/spa-login`);
  await loginPage.fill("#u", "spa-user");
  await loginPage.fill("#p", "spa-pass");
  await loginPage.keyboard.press("Escape");
  await loginPage.locator("#go span").click();
  const bar = await frameOf(loginPage, "bar.html");
  await bar.getByText("Save this login in Warren?").waitFor();
  await bar.getByRole("button", { name: "Close" }).click();
});

await step("save bar: a page's own submit events without a gesture offer nothing", async () => {
  await loginPage.goto(`${SITE}/forge`);
  await loginPage.waitForTimeout(250);
  assert.equal(await loginPage.locator("[data-warren=bar]").count(), 0, "a synthetic submit showed the bar");
});

await step("save bar: a submitted new login is offered and saved", async () => {
  await loginPage.goto(`${SITE}/login`);
  await loginPage.fill("#u", "bar-user");
  await loginPage.fill("#p", "bar-pass");
  await loginPage.keyboard.press("Escape");
  await loginPage.click("#show"); // type="button": not a submit, must not offer anything
  await loginPage.waitForTimeout(200);
  assert.equal(await loginPage.locator("[data-warren=bar]").count(), 0, "a non-submit button triggered the save bar");
  await loginPage.getByRole("button", { name: "Sign in" }).click();
  const bar = await frameOf(loginPage, "bar.html");
  await bar.getByText("Save this login in Warren?").waitFor();
  await bar.getByRole("button", { name: "Save", exact: true }).click();
  await loginPage.waitForFunction(() => !document.querySelector("[data-warren=bar]"));
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.login?.username === "bar-user" && !x.deletedDate);
  s.done();
  assert.deepEqual([c?.login.password, c?.login.uris[0].uri], ["bar-pass", SITE]);
});

async function checkAndRemoveSignup(username: string, password: string) {
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.login?.username === username && !x.deletedDate);
  assert.equal(c?.login.password, password);
  // Restore the site's logins so later steps see the same menu.
  await call(BASE, "DELETE", `/api/ciphers/${c.id}`, { token: s.token });
  s.done();
  if (page.isClosed()) await reopenPopup();
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
}

await step("sign-up: generate and fill once, explicitly save, then sign back in with the saved login", async () => {
  const username = "quick@signup.test";
  await loginPage.goto(`${SITE}/signup-spa`);
  await loginPage.fill("#em", username);
  await loginPage.click("#p");
  const menu = await frameOf(loginPage, "menu.html");
  await menu.getByRole("option", { name: "Generate and fill password" }).click();
  const bar = await frameOf(loginPage, "bar.html");
  const save = bar.getByRole("button", { name: "Save", exact: true });
  await save.waitFor();
  const password = await loginPage.inputValue("#p");
  assert.ok(password.length >= 12);
  assert.deepEqual(await values(loginPage, ["em", "p", "rep"]), [username, password, password]);
  assert.equal(await bar.locator("input").inputValue(), username);
  await save.click();
  await loginPage.waitForFunction(() => !document.querySelector("[data-warren=bar]"));
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  const signIn = await frameOf(loginPage, "menu.html");
  await signIn.getByText(username, { exact: true }).click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual(await fieldValues(), [username, password]);
  await checkAndRemoveSignup(username, password);
});

await step("inline generator on a sign-up: the save bar asks at once, and the e-mail is the username", async () => {
  await loginPage.goto(`${SITE}/signup-spa`);
  await loginPage.fill("#name", "Gen Person");
  await loginPage.fill("#em", "gen-user@signup.test");
  await loginPage.click("#p");
  const menu = await frameOf(loginPage, "menu.html");
  await menu.getByRole("button", { name: "Generator" }).click();
  await poll("the panel's password", async () => ((await menu.locator("output").textContent()) ?? "").length >= 12);
  const shown = (await menu.locator("output").textContent()) ?? "";
  await menu.getByRole("button", { name: "Fill" }).click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual([await loginPage.inputValue("#p"), await loginPage.inputValue("#rep")], [shown, shown], "the shown password, in both boxes");
  // No submit at all ("Get started" is a div): the bar is already there.
  const bar = await frameOf(loginPage, "bar.html");
  await bar.getByText("Save the generated password in Warren?").waitFor();
  assert.equal(await bar.locator("input").inputValue(), "gen-user@signup.test", "the account field, not the name next to the password");
  // No <form>: a box that does not name an account (here the name) is no username choice.
  assert.equal(await bar.locator("datalist option").count(), 0);
  await bar.getByRole("button", { name: "Save", exact: true }).click();
  await loginPage.waitForFunction(() => !document.querySelector("[data-warren=bar]"));
  await checkAndRemoveSignup("gen-user@signup.test", shown);
});

await step("inline menu: a login form with a sign-up's marks is a login; its generator panel fills the one it shows", async () => {
  await loginPage.goto(`${SITE}/login-fresh`);
  await loginPage.click("#p");
  const menu = await frameOf(loginPage, "menu.html");
  await menu.getByRole("button", { name: "Generator" }).waitFor();
  assert.equal(await menu.getByRole("option", { name: "Generate and fill password" }).count(), 0);
  assert.equal(await menu.getByRole("option", { name: "Create account" }).count(), 0);
  await menu.getByRole("button", { name: "Generator" }).click();
  const value = menu.locator("output");
  await menu.getByRole("spinbutton", { name: "Length" }).fill("33");
  await menu.getByRole("spinbutton", { name: "Length" }).press("Tab");
  await poll("a password of the new length", async () => ((await value.textContent()) ?? "").length === 33);
  await menu.getByRole("switch", { name: "Symbols" }).uncheck({ force: true });
  await poll("a password without symbols", async () => /^[A-Za-z0-9]{33}$/.test((await value.textContent()) ?? ""));
  // The frame grew with the panel: nothing of it is cut off.
  assert.ok(await menu.locator(".panel-scroll").evaluate((el) => el.scrollHeight <= el.clientHeight + 1), "the panel fits its frame");
  const shown = await value.textContent();
  await menu.getByRole("button", { name: "Copy" }).click();
  await menu.getByRole("button", { name: "Copied" }).waitFor();
  await menu.getByRole("button", { name: "Fill" }).click();
  await loginPage.waitForFunction(() => (document.getElementById("p") as HTMLInputElement).value !== "");
  assert.deepEqual([await loginPage.inputValue("#u"), await loginPage.inputValue("#p")], ["", shown]);
  const bar = await frameOf(loginPage, "bar.html");
  await bar.getByText("Save the generated password in Warren?").waitFor();
  await bar.getByRole("button", { name: "Close" }).click();
  await loginPage.waitForFunction(() => !document.querySelector("[data-warren=bar]"));
});

await step("save bar: a changed password is offered as an update and keeps history", async () => {
  await loginPage.goto(`${SITE}/login`);
  await loginPage.fill("#u", "bar-user");
  await loginPage.fill("#p", "bar-pass-2");
  await loginPage.keyboard.press("Escape");
  await loginPage.getByRole("button", { name: "Sign in" }).click();
  const bar = await frameOf(loginPage, "bar.html");
  await bar.getByText("Update the saved password?").waitFor();
  await bar.getByRole("button", { name: "Update" }).click();
  await loginPage.waitForFunction(() => !document.querySelector("[data-warren=bar]"));
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.login?.username === "bar-user" && !x.deletedDate);
  s.done();
  assert.deepEqual([c?.login.password, c?.passwordHistory?.[0]?.password], ["bar-pass-2", "bar-pass"]);
});

await step("save bar: a re-prompt item is never offered an update from inside a page", async () => {
  if (page.isClosed()) await reopenPopup(); // the previous popup fill closed it
  const saved = await page.evaluate((site) => chrome.runtime.sendMessage({ type: "saveItem", item: { type: 1, name: "Guarded login", reprompt: 1, login: { username: "guard-user", password: "guard-pass", uris: [{ uri: site, match: null }] } } }), SITE);
  assert.equal(saved.ok, true);
  await loginPage.goto(`${SITE}/login`);
  await loginPage.fill("#u", "guard-user");
  await loginPage.fill("#p", "guard-pass-2");
  await loginPage.keyboard.press("Escape");
  await loginPage.getByRole("button", { name: "Sign in" }).click();
  await loginPage.waitForTimeout(300);
  assert.equal(await loginPage.evaluate(() => !!document.querySelector("[data-warren=bar]")), false, "bar offered an update");
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Guarded login");
  s.done();
  assert.equal(c?.login.password, "guard-pass");
  const id = saved.data.items.find((i: { name: string }) => i.name === "Guarded login").id;
  const blocked = await page.evaluate((id) => chrome.runtime.sendMessage({ type: "deleteItem", id }), id);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "reprompt");
  const granted = await page.evaluate(({ id, password }) => chrome.runtime.sendMessage({ type: "confirmReprompt", id, password }), { id, password: vaultUser.password });
  assert.equal(granted.ok, true);
  assert.equal((await page.evaluate((id) => chrome.runtime.sendMessage({ type: "deleteItem", id }), id)).ok, true);
  assert.equal((await page.evaluate((id) => chrome.runtime.sendMessage({ type: "purgeItem", id }), id)).ok, true);
});

await step("save bar: change-password form offers the new password, not the current one", async () => {
  await loginPage.goto(`${SITE}/change`);
  for (const [id, v] of [["u", "bar-user"], ["cur", "bar-pass-2"], ["new", "bar-pass-3"], ["rep", "bar-pass-3"]] as const) await loginPage.fill(`#${id}`, v);
  await loginPage.keyboard.press("Escape");
  await loginPage.click("button");
  const bar = await frameOf(loginPage, "bar.html");
  await bar.getByRole("button", { name: "Update" }).click();
  await loginPage.waitForFunction(() => !document.querySelector("[data-warren=bar]"));
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.login?.username === "bar-user" && !x.deletedDate);
  s.done();
  assert.equal(c?.login.password, "bar-pass-3");
});

await step("inline generator on a change-password form: the new boxes get it, the current one keeps what was typed", async () => {
  await loginPage.goto(`${SITE}/change`);
  await loginPage.fill("#u", "bar-user");
  await loginPage.fill("#cur", "bar-pass-3");
  await loginPage.click("#new");
  const menu = await frameOf(loginPage, "menu.html");
  await menu.getByRole("button", { name: "Generator" }).click();
  await poll("the panel's password", async () => ((await menu.locator("output").textContent()) ?? "").length >= 12);
  const shown = (await menu.locator("output").textContent()) ?? "";
  await menu.getByRole("button", { name: "Fill" }).click();
  await loginPage.waitForFunction(() => (document.getElementById("rep") as HTMLInputElement).value !== "");
  assert.deepEqual([await loginPage.inputValue("#cur"), await loginPage.inputValue("#new"), await loginPage.inputValue("#rep")], ["bar-pass-3", shown, shown]);
  // The submit offers it as the login's new password; closed, so the login stays as later steps know it.
  await loginPage.click("button");
  const bar = await frameOf(loginPage, "bar.html");
  await bar.getByRole("button", { name: "Update" }).waitFor();
  await bar.getByRole("button", { name: "Close" }).click();
  await loginPage.waitForFunction(() => !document.querySelector("[data-warren=bar]"));
});

await step("lock does not wait behind a slow server call", async () => {
  if (page.isClosed()) await reopenPopup();
  await sw.evaluate((server) => {
    const g = globalThis as any;
    g.realFetch = g.fetch;
    // Hold only server calls: setIcon loads the toolbar icon with fetch("icons/…") and must not take the release hook.
    g.fetch = (...a: Parameters<typeof fetch>) =>
      String(a[0] instanceof Request ? a[0].url : a[0]).startsWith(server)
        ? new Promise((r) => (g.releaseFetch = () => r(g.realFetch(...a))))
        : g.realFetch(...a);
  }, BASE);
  const sync = page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  await poll("sync in flight", () => sw.evaluate(() => !!(globalThis as any).releaseFetch));
  const locked = page.evaluate(() => chrome.runtime.sendMessage({ type: "lock" })).then(() => "locked");
  const result = await Promise.race([locked, new Promise((r) => setTimeout(() => r("still waiting"), 5000))]);
  await sw.evaluate(() => {
    const g = globalThis as any;
    g.fetch = g.realFetch;
    g.releaseFetch();
    delete g.releaseFetch;
  });
  await sync;
  assert.equal(result, "locked");
  await unlockIfLocked();
});

await step("inline menu: a fill for an item not offered for this field is refused", async () => {
  const s = await apiSession(vaultUser);
  const github = (await s.ciphers()).find((x) => x.name === "GitHub")!; // saved for github.com, not this site
  s.done();
  await loginPage.goto(`${SITE}/login`);
  await loginPage.click("#u");
  const menu = await frameOf(loginPage, "menu.html");
  const r = await menu.evaluate((id) => chrome.runtime.sendMessage({ type: "inlineFill", id, nonce: location.hash.slice(1) }), github.id);
  assert.deepEqual([r.ok, r.error], [false, "item not available here"]);
  assert.deepEqual(await fieldValues(), ["", ""]);
});

await step("default password manager: Chrome's own password saving off, then handed back", async () => {
  if (page.isClosed()) await reopenPopup(); // a popup fill closes the popup
  const set = (enabled: boolean) => page.evaluate((e) => chrome.runtime.sendMessage({ type: "setDefaultManager", enabled: e }), enabled);
  const prefs = () =>
    sw.evaluate(async () => {
      const s = chrome.privacy.services;
      const all = { passwordSaving: s.passwordSavingEnabled, address: s.autofillAddressEnabled, card: s.autofillCreditCardEnabled };
      return Object.fromEntries(await Promise.all(Object.entries(all).map(async ([k, p]) => [k, await p.get({})])));
    });
  const before = await prefs();
  const ours = Object.keys(before).filter((k) => before[k].levelOfControl === "controllable_by_this_extension");
  console.log(`    controllable here: ${ours.join(", ") || "none"} (${Object.entries(before).map(([k, v]) => `${k}=${v.levelOfControl}`).join(", ")})`);
  assert.ok(ours.length, "no Chrome autofill preference is controllable in this browser");
  assert.equal((await set(true)).ok, true);
  const on = await prefs();
  for (const k of ours) assert.deepEqual([k, on[k].value, on[k].levelOfControl], [k, false, "controlled_by_this_extension"]);
  assert.equal((await set(false)).ok, true);
  const off = await prefs();
  for (const k of ours) assert.equal(off[k].levelOfControl, "controllable_by_this_extension", k);
});

// ---------- context-menu tools and the guided password change, on a host of their own ----------
// [::1]:8098 serves the pages below: no other login matches that host, and these logins match no other page.
const TOOLS = "http://[::1]:8098";
const CHANGE_FORM = `<form onsubmit="return false"><input id="other-cur" type="password" autocomplete="current-password"></form>
  <div id="mount"></div><script>
    setTimeout(() => {
      document.getElementById("mount").innerHTML =
        '<form id="chg" action="/settings/password" onsubmit="return false">' +
        '<input type="hidden" autocomplete="username" value="tool-user">' +
        '<input id="cur" type="password" autocomplete="current-password">' +
        '<input id="new" type="password" autocomplete="new-password" minlength="10" maxlength="16" passwordrules="required: digit; allowed: lower">' +
        '<input id="rep" type="password" autocomplete="new-password" maxlength="16">' +
        '<div id="err" role="alert"></div><button>Change</button></form>';
      let tries = 0;
      document.getElementById("chg").addEventListener("submit", () => {
        const err = document.getElementById("err");
        if (++tries === 1) setTimeout(() => { err.textContent = "Current password is incorrect"; }, 50);
        else err.textContent = "";
      });
    }, 150);
  </script>`;
const TOOLS_PAGE = `<form onsubmit="return false"><input id="a" autocomplete="username"><input id="b" type="password" autocomplete="new-password"></form>
  <form><label>Mother maiden name <input id="c" name="answer1" onpaste="return false"></label></form>
  <table id="t"><tr><td>8146 7652</td><td>2349 1830</td></tr><tr><td>5521 0093</td><td>7710 4426</td></tr></table>`;
const toolSite = createServer((req, res) => {
  const path = new URL(req.url!, TOOLS).pathname;
  // Like github.com: the well-known address redirects to the site's own change page.
  if (path === "/.well-known/change-password") return void res.writeHead(302, { location: "/settings/password" }).end();
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><title>Tools</title>${path === "/settings/password" ? CHANGE_FORM : TOOLS_PAGE}`);
}).listen(8098, "::1");
const toolsUser = await apiSession(vaultUser);
await toolsUser.create({ type: 1, name: "Tools site", login: { username: "tool-user", password: "password", uris: [{ uri: `${TOOLS}/tools`, match: 3 }] } });
toolsUser.done();
const toolsLogin = async () => {
  const s = await apiSession(vaultUser);
  const c = (await s.ciphers()).find((x) => x.name === "Tools site" && !x.deletedDate);
  s.done();
  return c;
};
const toolsPage = await ctx.newPage();
await toolsPage.goto(`${TOOLS}/tools`);
const menu = (id: string, selectionText?: string) =>
  sw.evaluate(async ([m, sel]) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return (globalThis as any).warrenTest.onContextMenu({ menuItemId: m, frameId: 0, selectionText: sel }, tab);
  }, [id, selectionText] as const);

await step("context menu: Paste here writes the clipboard into the right-clicked field, not the last login field", async () => {
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  await toolsPage.bringToFront();
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: TOOLS });
  await toolsPage.evaluate(() => navigator.clipboard.writeText("pasted-value"));
  await toolsPage.click("#b"); // a login field: the page's last focused login field
  await toolsPage.click("#t"); // a click outside closes its inline menu, as a user's does
  await toolsPage.click("#c", { button: "right" });
  await menu("warren-paste");
  assert.deepEqual(await toolsPage.evaluate(() => ["b", "c"].map((i) => (document.getElementById(i) as HTMLInputElement).value)), ["", "pasted-value"]);
});

await step("context menu: a made-up security answer is typed and kept on the site's one login", async () => {
  await toolsPage.fill("#c", "");
  await toolsPage.click("#c", { button: "right" });
  await menu("warren-security-answer");
  const typed = await toolsPage.inputValue("#c");
  assert.match(typed, /^\S+ \S+ \S+$/);
  // Named like "Copy custom field name" names it: the box's unique id, so later fills find it.
  await poll("answer saved", async () => (await toolsLogin())?.fields?.some((f: any) => f.name === "c" && f.value === typed && f.type === 1) === true);
  // A second answer to the same box replaces the first: a fill uses the first field a box matches.
  await toolsPage.click("#c", { button: "right" });
  await menu("warren-security-answer");
  const again = await toolsPage.inputValue("#c");
  await poll("answer replaced", async () => {
    const answers = ((await toolsLogin())?.fields ?? []).filter((f: any) => f.name === "c");
    return answers.length === 1 && answers[0].value === again;
  });
});

await step("context menu: selected recovery codes are saved to the login's notes, one box per code", async () => {
  await toolsPage.evaluate(() => getSelection()!.selectAllChildren(document.getElementById("t")!));
  // The menu's own selectionText has lost the line breaks; the page's selection still has them.
  await menu("warren-save-selection", "8146 7652 2349 1830 5521 0093 7710 4426");
  await poll("codes in notes", async () => ((await toolsLogin())?.notes ?? "").includes("- [ ] 8146 7652\n- [ ] 2349 1830\n- [ ] 5521 0093\n- [ ] 7710 4426"));
});

await step("guided password change: the site's change form gets the current and a new password; the bar updates the login", async () => {
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "sync", force: true }));
  await toolsPage.bringToFront();
  await page.goto(popupUrl);
  await page.getByRole("searchbox").fill("Tools site");
  await rows().first().click();
  const opened = ctx.waitForEvent("page");
  await page.getByRole("button", { name: "Change this password on the site" }).click();
  const tab = await opened;
  await tab.waitForURL(`${TOOLS}/settings/password`);
  // Dynamically mounted form gets filled: new and confirm match the site's rules, current goes only into the change form (not #other-cur).
  await tab.waitForFunction(() => ["new", "cur"].every((i) => (document.getElementById(i) as HTMLInputElement | null)?.value), undefined, { timeout: 10_000 });
  const [cur, fresh, rep, otherCur] = await tab.evaluate(() => ["cur", "new", "rep", "other-cur"].map((i) => (document.getElementById(i) as HTMLInputElement).value));
  assert.equal(cur, "password");
  assert.equal(otherCur, "", "separate login form stays untouched");
  assert.ok(fresh && fresh !== "password" && fresh === rep, "new and confirm hold one fresh password");
  assert.ok(fresh.length >= 10 && fresh.length <= 16 && /^[a-z0-9]+$/.test(fresh) && /\d/.test(fresh), `fresh password obeys site rules: ${fresh}`);
  // Nothing is saved before the site took it.
  assert.equal((await toolsLogin())?.login.password, "password");
  // First submit is rejected asynchronously by the site: the update bar disappears and nothing is updated.
  await tab.getByRole("button", { name: "Change" }).click();
  await tab.waitForFunction(() => document.getElementById("err")?.textContent?.includes("incorrect"));
  await tab.waitForFunction(() => !document.querySelector("[data-warren=bar]"), undefined, { timeout: 5000 });
  assert.equal((await toolsLogin())?.login.password, "password");
  // Second submit succeeds: the update bar appears and updates the login (matched via the hidden username too).
  await tab.getByRole("button", { name: "Change" }).click();
  const bar = await frameOf(tab, "bar.html");
  await bar.getByText("Update the saved password?").waitFor();
  await bar.getByRole("button", { name: "Update" }).click();
  await poll("password updated", async () => (await toolsLogin())?.login.password === fresh);
  assert.equal((await toolsLogin())?.passwordHistory?.[0]?.password, "password");
  await tab.close();
  toolSite.close();
  // The groups after this one work on the login page as the front tab, as they found it.
  await toolsPage.close();
  await loginPage.bringToFront();
});

#!/usr/bin/env node
// Screenshots the preview in both themes with Playwright's WebKit.
//   node dev/preview/build.mjs && node dev/preview/shot.mjs [outDir] [--only list,item,menu,...]
// --only shoots just those scenes (scene names below, plus menu, bar, inline) for a fast UI loop.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, normalize } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "out");
const argv = process.argv.slice(2);
const at = argv.indexOf("--only");
const only = at >= 0 ? argv.splice(at, 2)[1]?.split(",") : undefined;
const want = (name) => !only || only.includes(name);
const shots = argv[0] ?? join(out, "shots");
mkdirSync(shots, { recursive: true });

const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png" };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/"));
  const file = join(out, path === "/" ? "index.html" : path);
  try {
    const body = readFileSync(file);
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// Use any installed WebKit build; the pinned Playwright revision may not be downloaded.
function webkitPath() {
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  if (!existsSync(cache)) return undefined;
  const build = readdirSync(cache).filter((d) => d.startsWith("webkit-")).sort().at(-1);
  const run = build ? join(cache, build, "pw_run.sh") : undefined;
  return run && existsSync(run) ? run : undefined;
}

const browser = await webkit.launch({ executablePath: webkitPath() });
const errors = [];

async function open(path, { width = 380, height = 600 } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
  page.on("console", (m) => {
    // Favicon requests to the fake server host fail in the preview; they are expected.
    if (m.type() === "error" && !m.text().includes("Failed to load resource")) errors.push(`${path}: ${m.text()}`);
  });
  page.on("pageerror", (e) => errors.push(`${path}: ${e.message}`));
  await page.goto(base + path);
  await page.waitForTimeout(250);
  return page;
}

const scenes = {
  list: async (page) => page.getByRole("searchbox").waitFor(),
  requests: async (page) => page.getByRole("region", { name: "Notifications" }).getByRole("button", { name: "Approve" }).waitFor(),
  notices: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.screenshot({ path: join(shots, "notices-bell.png") });
    await page.getByRole("button", { name: /notifications/ }).click();
    await page.getByRole("heading", { name: "Notifications" }).waitFor();
  },
  item: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("listitem").filter({ hasText: "GitHub" }).first().locator(".row-main").click();
    await page.getByRole("heading", { name: "GitHub" }).waitFor();
  },
  editor: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("listitem").filter({ hasText: "GitHub" }).first().locator(".row-main").click();
    await page.getByRole("button", { name: "Edit" }).click();
  },
  settings: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Settings" }).click();
  },
  settingsSecurity: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Settings" }).click();
    await page.getByRole("heading", { name: "Settings", exact: true, level: 1 }).waitFor();
    await page.locator(".settings-nav .title").getByText("Security", { exact: true }).click();
    await page.getByRole("heading", { name: "Security", exact: true, level: 1 }).waitFor();
  },
  duplicates: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Settings" }).click();
    await page.locator(".settings-nav .title").getByText("Security watchdog", { exact: true }).click();
    await page.getByRole("button", { name: "Duplicate logins" }).click();
    await page.getByRole("button", { name: "Merge 2 logins" }).click();
  },
  fillAnyway: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("listitem").filter({ hasText: "GitHub" }).first().locator(".row-main").click();
    await page.getByRole("button", { name: "Fill this site" }).click();
    await page.getByRole("dialog").waitFor();
  },
  generator: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Generator" }).click();
  },
  generatorBits: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Generator" }).click();
    await page.getByRole("button", { name: "What the bits mean" }).click();
  },
  passphraseList: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Generator" }).click();
    await page.getByRole("combobox", { name: "Wordlist" }).scrollIntoViewIfNeeded();
  },
  pickUsername: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("listitem").filter({ hasText: "GitHub" }).first().locator(".row-main").click();
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: "Generate username" }).click();
  },
  alias: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Generator" }).click();
    await page.getByRole("combobox", { name: "Type" }).selectOption("alias");
  },
  send: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Send" }).click();
  },
  sendFile: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Send" }).click();
    await page.getByRole("button", { name: "New Send" }).click();
    await page.getByRole("button", { name: "File", exact: true }).click();
  },
  filters: async (page) => page.getByRole("button", { name: "Filters", exact: true }).click(),
  folderPicker: async (page) => page.getByRole("button", { name: "Folders", exact: true }).click(),
  folders: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("button", { name: "Folders", exact: true }).click();
    await page.getByRole("button", { name: "Manage folders" }).click();
  },
  empty: async (page) => page.getByRole("searchbox").waitFor(),
  settingsSearch: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Settings" }).click();
    await page.getByRole("searchbox", { name: "Search settings" }).fill("lock");
    // A matching row shows, the rest of the settings hide.
    if (!(await page.getByText("Auto-lock", { exact: true }).isVisible()) || (await page.getByText("Theme", { exact: true }).isVisible()))
      errors.push("settings search: 'lock' should show Auto-lock and hide Theme");
  },
  trashUndo: async (page) => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("listitem").filter({ hasText: "GitHub" }).first().locator(".row-main").click();
    await page.getByRole("button", { name: "Move to trash" }).click();
    await page.getByRole("button", { name: "Undo" }).waitFor();
  },
  passkey: async (page) => page.getByRole("heading").first().waitFor(),
  locked: async () => {},
  login: async () => {},
  twofactor: async () => {},
  setup: async () => {},
};

for (const scheme of ["light", "dark"]) {
  for (const [name, run] of Object.entries(scenes)) {
    if (!want(name)) continue;
    const page = await open(name === "passkey" ? "/?scene=passkey&passkey=demo" : `/?scene=${name}`);
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(120);
    await run(page);
    // The pointer off every control (a click leaves it hovering the tab or button it pressed).
    await page.mouse.move(2, 2);
    // Past the screen change (200 ms view transition), so no shot catches two screens mid-fade.
    await page.waitForTimeout(450);
    await page.screenshot({ path: join(shots, `${scheme}-${name}.png`) });
    await page.close();
  }
  // Frame sizes as content.ts sets them: the menu for three rows plus its footer, the bar at its fitted height.
  for (const [frame, size] of [["menu", { width: 320, height: 185 }], ["bar", { width: 380, height: 212 }]]) {
    if (!want(frame)) continue;
    const page = await open(`/${frame}.html`, size);
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(shots, `${scheme}-${frame}.png`) });
    if (frame === "menu") {
      // The generator panel, in the height it asks content.ts for.
      await page.getByRole("button", { name: "Generator" }).click();
      await page.waitForTimeout(400);
      await page.setViewportSize({ width: 320, height: await page.evaluate(() => document.querySelector(".gen-panel").offsetHeight + 8) });
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(shots, `${scheme}-menu-generator.png`) });
    }
    await page.close();
  }
  // The inline menu as it appears on a page: same iframe sizing/offset/shadow as the content script.
  if (!want("inline")) continue;
  const inline = await open("/inline.html", { width: 720, height: 470 });
  await inline.emulateMedia({ colorScheme: scheme });
  await inline.waitForTimeout(500);
  await inline.screenshot({ path: join(shots, `${scheme}-inline.png`) });
  await inline.close();
}

// A lock while a screen change is still animating: the item view asked for before it must never land on top of
// the lock screen (popup.ts render, the renderSeq check).
if (!only) {
  const page = await open("/?scene=list");
  await page.getByRole("searchbox").waitFor();
  await page.evaluate(() => {
    document.querySelector("[role=listitem] > .row-main").click();
    document.querySelector("button[aria-label='Lock now']").click();
  });
  await page.waitForTimeout(600);
  const headings = await page.evaluate(() => [...document.querySelectorAll("h1")].map((e) => e.textContent).join("|"));
  if (headings !== "Vault locked") errors.push(`lock during a screen change shows "${headings}", not the lock screen`);
  await page.close();
}

await browser.close();
server.close();
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else console.log(`shots: ${shots}`);

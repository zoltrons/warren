#!/usr/bin/env node
// Measure visible controls in Helium and check the default popup's layout.
//   node dev/preview/build.mjs && node dev/preview/audit.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "out");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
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

const browser = await chromium.launch({ executablePath: process.env.HELIUM_PATH ?? join(homedir(), "Applications/Helium.app/Contents/MacOS/Helium") });
const page = await browser.newPage({ viewport: { width: 380, height: 600 } });

/** Runs in the page: returns the geometry of one screen. */
function measure() {
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), r: +r.right.toFixed(1) };
  };
  const q = (s) => document.querySelector(s);
  const qa = (s) => [...document.querySelectorAll(s)].filter((el) => el.getClientRects().length);
  const pageEl = q(".page");
  const rows = qa(".row").filter((r) => !r.closest(".nav") && !r.classList.contains("skeleton"));
  const cols = [...new Set(rows.map((r) => rect(r.querySelector(".body") ?? r).x))].sort((a, b) => a - b);
  const iconCols = [...new Set(rows.map((r) => (r.querySelector(":scope > svg.i") ? rect(r.querySelector(":scope > svg.i")).x : null)).filter((v) => v !== null))].sort((a, b) => a - b);
  const groups = qa(".group").map((el) => ({ ...rect(el), radius: getComputedStyle(el).borderRadius }));
  const value = q(".item-page .field-row .value, #edit-username");
  const switches = qa(".switch").map(rect);
  const titles = qa(".section-title, .letter").map((e) => {
    const next = e.nextElementSibling;
    const gap = next?.matches(".group") ? next.getBoundingClientRect().top - e.getBoundingClientRect().bottom : null;
    return { text: e.textContent.trim().slice(0, 12), gap, ...rect(e) };
  });
  const nav = q(".nav");
  return {
    viewport: { w: innerWidth, h: innerHeight, scrollH: document.documentElement.scrollHeight },
    page: pageEl ? { padding: getComputedStyle(pageEl).padding, ...rect(pageEl) } : null,
    header: q(".top") ? rect(q(".top")) : null,
    groups,
    valueX: value && rect(value).x,
    rows: rows.length,
    rowHeights: [...new Set(rows.map((r) => rect(r).h))].sort((a, b) => a - b),
    textColumns: cols,
    iconColumns: iconCols,
    titles,
    switches: switches.map((s) => ({ x: s.x, r: s.r })),
    nav: nav ? rect(nav) : null,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

const scenes = {
  list: async () => page.getByRole("searchbox").waitFor(),
  item: async () => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("listitem").filter({ hasText: "GitHub" }).first().locator(".row-main").click();
    await page.getByRole("heading", { name: "GitHub" }).waitFor();
  },
  editor: async () => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("listitem").filter({ hasText: "GitHub" }).first().locator(".row-main").click();
    await page.getByRole("button", { name: "Edit" }).click();
  },
  settings: async () => {
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Settings" }).click();
  },
  generator: async () => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.getByRole("searchbox").waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "Generator" }).click();
  },
};

async function checkMotion() {
  const settings = page.locator('.nav [data-ic="settings"]');
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await settings.hover();
  assert.ok(await settings.evaluate((icon) => getComputedStyle(icon).transitionProperty.includes("rotate")), "tab icon turns smoothly");
  await page.mouse.move(2, 2);
  const sync = page.locator("#vault-sync svg");
  await sync.evaluate((icon) => icon.parentElement.classList.add("spin"));
  const spinning = () => sync.evaluate((icon) => icon.getAnimations().some((a) => a.animationName === "spin"));
  assert.ok(await spinning(), "busy sync rotates");
  for (const system of [true, false]) {
    await page.evaluate((off) => { document.documentElement.dataset.motion = off ? "off" : "on"; }, !system);
    await page.emulateMedia({ reducedMotion: system ? "reduce" : "no-preference" });
    await settings.hover();
    assert.equal(await settings.evaluate((icon) => getComputedStyle(icon).rotate), "none", "no hover jump");
    assert.ok(!(await spinning()), "motion off stops sync");
    await page.mouse.move(2, 2);
  }
  await sync.evaluate((icon) => {
    icon.parentElement.classList.remove("spin");
    document.documentElement.dataset.motion = "on";
  });
  await page.emulateMedia({ reducedMotion: null });
}

async function checkControls(name) {
  if (name === "list") {
    const fill = await page.locator(".list-body .row > .btn.small.tonal").first().boundingBox();
    assert.ok(fill && fill.height >= 32, "vault Fill matches other compact buttons");
    await checkMotion();
  }
  if (name === "item") {
    // The next button's extended hit area used to steal the edge of Show Password.
    const reveal = page.getByRole("button", { name: "Show Password", exact: true });
    assert.ok(await reveal.evaluate((button) => {
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.right - 2, r.top + r.height / 2));
    }), "Show Password owns its right edge");
  }
  if (name === "editor") {
    const password = page.locator("#edit-password");
    await password.press("Tab");
    const field = page.locator(".field:has(#edit-password)");
    const action = field.locator(".icon-btn:focus-visible");
    await action.waitFor();
    await page.waitForTimeout(250);
    const shadow = (el) => getComputedStyle(el).boxShadow;
    assert.notEqual(await action.evaluate(shadow), "none", "keyboard focus is visible");
    assert.equal(await field.evaluate(shadow), await page.locator(".field:has(#edit-name)").evaluate(shadow), "only the focused button has a ring");
    const folder = await page.locator("#edit-folder").boundingBox();
    assert.ok(folder && folder.height >= 32, "folder picker is as tall as a button");
  }
  if (name === "generator") {
    // Opening the tab must start the decode even if the transition delays the DOM swap.
    const output = page.locator(".generated output");
    const last = output.locator(".grp:last-child .c:last-child.landed");
    await last.waitFor();
    const value = await output.textContent();
    // The stub always returns the same password. A new generation still gets its own animation.
    const previous = await output.elementHandle();
    await page.locator(".generated-line .icon-btn").click();
    await previous.waitForElementState("hidden");
    await last.waitFor();
    assert.equal(await output.textContent(), value, "decode settles on the same preview value");
    const sets = page.locator(".row .chip");
    const positions = () => sets.evaluateAll((buttons) => buttons.map((b) => b.getBoundingClientRect().toJSON()));
    const before = await positions();
    await sets.last().hover();
    assert.notEqual(await sets.last().evaluate((b) => getComputedStyle(b).backgroundImage), "none", "selected sets respond to hover");
    await sets.last().click();
    await page.locator('.row .chip[aria-pressed="false"]').waitFor();
    assert.deepEqual(await positions(), before, "changing character sets keeps every target in place");
  }
}

for (const [name, run] of Object.entries(scenes)) {
  await page.goto(`${base}/?scene=${name}`);
  await page.waitForTimeout(250);
  await run();
  await page.waitForTimeout(450);
  const m = await page.evaluate(measure);
  console.log(`\n## ${name}`);
  console.log(JSON.stringify(m, null, 1));
  assert.equal(m.overflowX, 0, name);
  assert.ok(m.groups.every((g) => g.x === 16 && g.r === m.viewport.w - 16 && g.radius === "12px"), name);
  assert.ok(m.titles.every((t) => t.gap === null || t.gap === 8), name);
  if (name === "editor" || name === "item") assert.equal(m.valueX, 130, name);
  if (name === "list" || name === "settings") assert.deepEqual(m.textColumns, [72], name);
  await checkControls(name);
}

await page.setViewportSize({ width: 300, height: 97 });
await page.goto(`${base}/menu.html?scene=signup`);
const generate = await page.getByRole("option", { name: "Generate and fill password" }).boundingBox();
assert.equal(generate?.height, 44);
await page.waitForTimeout(450); // guardClicks requires a visibly settled frame.
await page.locator("#open-generator").click();
await page.getByRole("switch", { name: "Symbols" }).waitFor();
const panel = await page.locator(".gen-panel").boundingBox();
const fill = await page.getByRole("button", { name: "Fill", exact: true }).boundingBox();
assert.ok(panel && panel.height + 8 <= 300 && fill && fill.width >= 120 && fill.height >= 36, "compact signup generator");
await page.setViewportSize({ width: 300, height: 340 });
await page.goto(`${base}/bar.html?scene=signup`);
const save = await page.getByRole("button", { name: "Save", exact: true }).boundingBox();
assert.ok(save && save.width >= 96 && save.height >= 36, "signup save target");

await browser.close();
server.close();

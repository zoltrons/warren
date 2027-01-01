#!/usr/bin/env node
// Real-DOM autofill smoke test: runs page.js + executor/fill.ts in Helium/Chromium for behaviors that require a real
// browser layout/CSS/Shadow-DOM/event engine (origin checks, computed visibility/clip-path, shadow roots, React value
// tracker, DOM label walking, collector heuristics, autosubmit). Pure planner/regex unit tests live in src/autofill/plan.test.ts.
//   node tools/smoke-fill.mjs        HEADED=1 to watch it
import assert from "node:assert/strict";
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

import { analyzePage } from "../src/autofill/classify.ts";
import { planFill } from "../src/autofill/plan.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [bundle, contentBundle] = await Promise.all(
  ["page", "content"].map(async (name) => (
    await build({
      absWorkingDir: root,
      entryPoints: [`src/autofill/${name}.ts`],
      bundle: true,
      write: false,
      format: "iife",
      target: "chrome120",
      logLevel: "warning",
    })
  ).outputFiles[0].text),
);

const LOGIN = `<input id="u" name="username"><input id="p" type="password" name="password">`;
const fixtures = {
  clobbered: `<div style="width:0;height:0;overflow:hidden"><form onsubmit="return false">${LOGIN}<input name="parentElement"><input name="assignedSlot"><input name="getRootNode"></form></div>`,
  clobberedShown: `<form onsubmit="return false">${LOGIN}<input name="parentElement"><input name="assignedSlot"><input name="getRootNode"></form>`,
  filteredOut: `<div style="filter:opacity(0)"><form onsubmit="return false">${LOGIN}</form></div>`,
  clippedBox: `<div style="clip-path:inset(0 0 100% 0)"><form onsubmit="return false">${LOGIN}</form></div>`,
  clippedRow: `<div style="clip-path:inset(0 0 60px 0);width:300px"><form onsubmit="return false"><input id="u" name="username" style="display:block;height:30px"><div style="height:60px"><input id="p" type="password" name="password"></div></form></div>`,
  scrolledClip: `<div style="height:80px;overflow:auto;clip-path:inset(0 round 12px)"><form onsubmit="return false"><input id="u" name="username" style="display:block;margin-bottom:200px"><input id="p" type="password" name="password"></form></div>`,
  scrolledWrap: `<div style="overflow:hidden;border-radius:12px"><div style="height:80px;overflow:auto"><form onsubmit="return false"><input id="u" name="username" style="display:block;margin-bottom:200px"><input id="p" type="password" name="password"></form></div></div>`,
  scrolledOff: `<div style="clip-path:inset(0 0 100% 0)"><div style="height:80px;overflow:auto"><form onsubmit="return false">${LOGIN}</form></div></div>`,
  targets: `<form id="login" action="/in" onsubmit="return false">${LOGIN}<input name="action"><button formaction="https://sso.example.org/x">SSO</button></form>
    <button form="login" formaction="https://bank.example:0${"0".repeat(400)}@evil.example/">Sign in</button><button formaction="https://other.example/">Unrelated</button>`,
  decoy: `<input id="decoy" type="password" style="position:absolute;width:0;height:0;opacity:0;border:0">
    <form onsubmit="return false"><input id="u" name="username"><input id="p" type="password" name="password"><button>Sign in</button></form>`,
  signup: `<form onsubmit="return false"><input id="su-email" autocomplete="email"><input id="su-pass" type="password" autocomplete="new-password"><button>Create account</button></form>
    <form onsubmit="return false"><input id="u" name="login" autocomplete="username"><input id="p" type="password" autocomplete="current-password"><button>Sign in</button></form>`,
  twoForms: `<form id="a" onsubmit="return false"><input id="u1" name="username"><input id="p1" type="password"></form>
    <form id="b" onsubmit="return false"><input id="u2" name="username"><input id="p2" type="password"></form>`,
  numericId: `<form onsubmit="return false"><div>T.C. Kimlik No</div><input id="u" type="number" name="tridField" autocomplete="off">
    <div>Şifre</div><input id="p" type="password" name="egpField" autocomplete="off"><div>Güvenlik Kodu</div><input id="cap" name="captchaField"></form>`,
  avoid: `<form onsubmit="return false"><input id="q" name="q"><input id="coupon" name="discount_code"><input id="trap" aria-hidden="true" name="username">
    <input id="p" type="password" autocomplete="off"></form>`,
  nouser: `<div><input id="news" placeholder="Your email for our newsletter"><button>Subscribe</button></div>
    <form onsubmit="return false"><input id="p" type="password" placeholder="Confirm your password"><button>Unlock</button></form>`,
  modal: `<div><input id="news" placeholder="Your email for our newsletter"></div>
    <div class="dialog"><input id="u" placeholder="Email"><input id="p" type="password"><button>Sign in</button></div>`,
  combinedLogin: `<form><input id="u" name="email" inputmode="email" autocomplete="email"><button>Sign up or sign in</button></form>`,
  disabledSubmit: `<form onsubmit="return false"><input id="u" type="email" autocomplete="email"><button id="go" disabled onclick="window.submitted='button'">Continue</button></form><script>
    document.getElementById("u").addEventListener("input", () => { document.getElementById("go").disabled = false; });
  </script>`,
  splitCode: `<form>${Array.from({ length: 6 }, (_, i) => `<input id="d${i}" inputmode="numeric" maxlength="1">`).join("")}</form>`,
  pasteSplitCode: `<form>${Array.from({ length: 6 }, (_, i) => `<input id="d${i}" inputmode="numeric" maxlength="${i === 0 ? 6 : 1}">`).join("")}</form><script>
    document.getElementById("d0").addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData.getData("text/plain");
      window.pasted = text;
      for (let i = 0; i < 6; i++) document.getElementById("d" + i).value = text[i] || "";
    });
  </script>`,
  emailFirst: `<form onsubmit="return false"><input id="u" autocomplete="email" aria-label="Email"><button type="submit">Continue with email</button></form>`,
  shadow: `<div id="host"></div><script>
    document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
      '<form onsubmit="return false"><input id="u" name="username"><input id="p" type="password" name="password"><button>Sign in</button></form>';
  </script>`,
  splitShadow: `<div id="login"><x-a></x-a><x-b></x-b></div><script>
    document.querySelector("x-a").attachShadow({ mode: "open" }).innerHTML = '<input id="u" type="email">';
    document.querySelector("x-b").attachShadow({ mode: "open" }).innerHTML = '<input id="p" type="password">';
  </script>`,
  formlessSplitShadow: `<span id="wu"></span><span id="wp"></span><input type="submit"><script>
    document.getElementById("wu").attachShadow({ mode: "open" }).innerHTML = '<input id="u" name="username">';
    document.getElementById("wp").attachShadow({ mode: "open" }).innerHTML = '<input id="p" type="password" name="password">';
  </script>`,
  shadowLabel: `<form onsubmit="return false"><span>Card number</span><x-a></x-a></form><script>
    document.querySelector("x-a").attachShadow({ mode: "open" }).innerHTML = '<input id="c">';
  </script>`,
  bareLabels: `<form onsubmit="return false"><div>Card number <span>*</span></div><div><input id="c"></div><div><input id="v"><span>CVC</span></div>
    <div><input id="n"><span>CVC</span><input id="other"></div><div><input id="dl" data-label="Card number"></div>
    <span style="display:none">Card number</span><input id="hl"></form>
    <form onsubmit="return false"><p>E-posta adresiniz</p><input id="tu"><p>Parola</p><input id="tp" type="password"></form>`,
  namedHost: `<img name="host"><form onsubmit="return false"><input id="c"></form><div><input id="u" placeholder="Email"><input id="p" type="password"></div>`,
  controlled: `<form onsubmit="return false"><input id="u" name="username"><input id="p" type="password"></form><script>
    window.state = {};
    for (const el of document.querySelectorAll("input")) {
      const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      let tracked = "";
      Object.defineProperty(el, "value", { configurable: true, get() { return proto.get.call(this); }, set(v) { tracked = v; proto.set.call(this, v); } });
      el.addEventListener("input", () => { if (el.value !== tracked) { tracked = el.value; state[el.id] = el.value; } });
    }
  </script>`,
  dark: `<body style="background:#111"><form onsubmit="return false"><input id="u" name="username" style="background:transparent"><input id="p" type="password" style="background:#fff"></form>`,
  twoStep: `<form onsubmit="return false"><input id="u" name="username"><div id="step2" style="display:none"><input id="p" type="password" name="password"></div><button>Next</button></form>`,
  disabledGroup: `<form><fieldset disabled><input id="u" autocomplete="username"><input id="p" type="password"></fieldset></form>`,
  rejects: `<form onsubmit="window.sent=true;return false"><input type="password" id="p"><button>Sign in</button></form>`,
  isolatedSave: `<form><input type="email" value="other@example.org"></form><div><input type="password" value="typed"></div>`,
  autosubmit: `<form onsubmit="return false"><input id="u" name="username"><input id="p" type="password" name="password">
    <button type="button" id="show">Show password</button><button id="go" onclick="window.submitted='button'">Sign in</button></form>`,
  autosubmitEnter: `<form onsubmit="window.submitted='enter';return false"><input id="u" name="username"><input id="p" type="password" name="password"></form>`,
  autosubmitGone: `<form onsubmit="window.submitted='enter';return false"><input id="u" name="username">
    <input id="p" type="password" name="password" oninput="document.getElementById('go')?.remove()"><button id="go" onclick="window.submitted='button'">Sign in</button></form>`,
  long: `<form>${"x".repeat(3000)}<input name="${"n".repeat(1000)}"></form>`,
  custom: `<form onsubmit="return false"><input id="u" name="username"><input id="p" type="password" name="password">
    <label for="pin">Customer PIN</label><input id="pin"><input id="siteSearch" name="pin"><select id="plan"><option></option><option>gold</option></select>
    <input type="checkbox" id="remember" name="remember"><input type="checkbox" id="news" name="news" checked>
    <input type="radio" id="r" name="choice"><input type="file" id="doc" name="doc"><input id="trap" name="trap" style="display:none"></form>`,
  readonly: `<form onsubmit="return false"><input id="u" value="shown@example.com" readonly><input id="p" type="password"><button>Sign in</button></form>`,
  change: `<form onsubmit="return false"><input id="u" autocomplete="username"><input id="cur" type="password" autocomplete="current-password">
    <input id="new" type="password" autocomplete="new-password"><input id="rep" type="password"></form>`,
  revealedPass: `<form onsubmit="return false"><input id="u" autocomplete="username"><input id="p" type="text" autocomplete="current-password"><button>Sign in</button></form>`,
  maskedCss: `<form onsubmit="return false"><input id="u" name="username"><input id="p" type="text" name="password" style="-webkit-text-security:disc"><button>Sign in</button></form>`,
  clipZero: `<form onsubmit="return false"><input id="u" name="username" style="clip-path:inset(0)"><input id="p" type="password" style="clip-path:inset(0)"></form>`,
  clipFullInset: `<form onsubmit="return false"><input id="decoy" type="password" style="clip-path:inset(0 100% 0 0)"><input id="u" name="username"><input id="p" type="password"></form>`,
  trCheckout: `<form onsubmit="return false">
    <label for="ad">Ad</label><input id="ad" name="ad">
    <label for="soyad">Soyad</label><input id="soyad" name="soyad">
    <label for="firma">Firma Adı</label><input id="firma" name="firmaAdi">
    <label for="il">İl</label><input id="il" name="il">
    <label for="ilce">İlçe</label><input id="ilce" name="ilce">
    <label for="exp">Son Kullanma Tarihi</label><input id="exp" name="skt" placeholder="AA/YY">
    <label for="gk">Güvenlik Kodu</label><input id="gk" name="guvenlikKodu" type="tel" maxlength="3">
  </form>`,
  frameworkEvents: `<form onsubmit="return false"><input id="u" name="username"><input id="p" type="password" name="password"></form><script>
    window.fw = { input: 0, change: 0, blur: 0 };
    for (const el of document.querySelectorAll("input")) {
      el.addEventListener("input", () => { window.fw.input++; });
      el.addEventListener("change", () => { window.fw.change++; });
      el.addEventListener("blur", () => { window.fw.blur++; });
    }
  </script>`,
  maskedInputs: `<form onsubmit="return false">
    <input id="cc" name="kartNo" placeholder="Kart Numarası" maxlength="19">
    <input id="ex" name="skt" placeholder="AA / YY" maxlength="7">
    <label for="ph">Cep Telefonu</label><input id="ph" name="cepTel" type="tel" maxlength="15">
  </form><script>
    document.getElementById("cc").addEventListener("input", (e) => {
      const d = e.target.value.replace(/\\D/g, "").slice(0, 16);
      e.target.value = d.replace(/(.{4})/g, "$1 ").trim();
    });
    document.getElementById("ex").addEventListener("input", (e) => {
      const d = e.target.value.replace(/\\D/g, "").slice(0, 4);
      e.target.value = d.length > 2 ? d.slice(0, 2) + " / " + d.slice(2) : d;
    });
    document.getElementById("ph").addEventListener("input", (e) => {
      const d = e.target.value.replace(/\\D/g, "").replace(/^90|^0/, "").slice(0, 10);
      e.target.value = d.length > 6 ? "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + " " + d.slice(6, 8) + " " + d.slice(8) : d;
    });
  </script>`,
  heavyDom: `<div id="catalog"></div><form onsubmit="return false"><input id="u" name="username"><input id="p" type="password" name="password"><button>Giriş Yap</button></form><script>
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 1000; i++) {
      const card = document.createElement("div");
      card.className = "card";
      card.innerHTML = '<span>Ürün ' + i + '</span><b>199 TL</b><svg viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>';
      frag.append(card);
    }
    document.getElementById("catalog").append(frag);
  </script>`,
  leakyTraps: `<form onsubmit="return false">
    <input id="t1" type="password" name="password" style="opacity:0.01">
    <input id="t2" type="password" name="password" style="filter:opacity(0.01)">
    <input id="t3" type="password" name="password" style="transform:scale(0.001)">
    <input id="t4" type="password" name="password" style="position:absolute;width:1px;height:1px;padding:0;border:0;overflow:hidden">
    <input id="t5" type="password" name="password" style="position:absolute;left:-9999px;top:-9999px">
    <input name="submit" type="hidden"><input name="elements" type="hidden"><input name="length" type="hidden">
    <input id="u" name="username"><input id="p" type="password" name="password">
  </form>`,
  select2Card: `<style>.select2-hidden-accessible{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}</style>
    <form onsubmit="return false">
      <label for="cn">Kart Üzerindeki Ad Soyad</label><input id="cn" name="name">
      <label for="p1" aria-label="Kart Numarası"><input id="p1" name="rtaPan01" type="tel" maxlength="4"></label>
      <label for="p2" aria-label="Kart Numarası"><input id="p2" name="rtaPan02" type="tel" maxlength="4"></label>
      <label for="p3" aria-label="Kart Numarası"><input id="p3" name="rtaPan03" type="tel" maxlength="4"></label>
      <label for="p4" aria-label="Kart Numarası"><input id="p4" name="rtaPan04" type="tel" maxlength="4"></label>
      <label for="m">Ay</label><select id="m" name="expiryDate01" class="select2-hidden-accessible" aria-hidden="true"><option value="">Ay</option><option value="05">05</option></select><span class="select2-container" style="display:inline-block;width:120px;height:32px"></span>
      <label for="y">Yıl</label><select id="y" name="expiryDate02" class="select2-hidden-accessible" aria-hidden="true"><option value="">Yıl</option><option value="2028">2028</option></select><span class="select2-container" style="display:inline-block;width:120px;height:32px"></span>
      <div style="display:none"><label for="hm">Ay</label><select id="hm" name="hiddenMonth" class="select2-hidden-accessible" aria-hidden="true"><option value="">Ay</option><option value="05">05</option></select><span class="select2-container" style="display:inline-block;width:120px;height:32px"></span></div>
      <label for="cvc">CVC2</label><input id="cvc" name="cvc" type="tel" maxlength="3">
    </form>`,
};

const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (req.url === "/sandboxed") res.setHeader("content-security-policy", "sandbox allow-scripts");
  res.end("<!doctype html><meta charset='utf-8'><title>smoke</title><body></body>", "utf8");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// The extension targets Chromium: HELIUM_PATH, else Helium on this machine, else Playwright's Chromium (CI).
const helium = process.env.HELIUM_PATH ?? join(homedir(), "Applications/Helium.app/Contents/MacOS/Helium");
const executablePath = existsSync(helium) ? helium : chromium.executablePath();
const browser = await chromium.launch({ executablePath, headless: !process.env.HEADED });
const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
const errors = [];
const queue = [];
let pass = 0;

const values = (page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [...(function walk(root, out) {
        for (const el of root.querySelectorAll("input, select, textarea")) {
          out.push(el);
          if (el.shadowRoot) walk(el.shadowRoot, out);
        }
        return out;
      })(document, [])].map((el) => [el.id || el.placeholder || el.tagName, el.value]),
    ),
  );

const scenario = (name, key, fn) => queue.push({ name, key, fn });
const collect = (page, origin) => page.evaluate((origin) => warren.collect({ origin: origin ?? location.origin, mode: "FullPage" }), origin);

async function run(page, intent, valueOf, onlyEmpty, origin) {
  const details = await collect(page, origin);
  if (typeof details.filled === "boolean") return details;
  const plan = planFill(details, intent);
  if (!plan.ops.length) return { filled: false, reason: "noFields" };
  const ops = plan.ops
    .map((o) => {
      const raw = valueOf(o.source);
      const value = o.slice && raw ? raw.replace(/\D/g, "").slice(o.slice[0], o.slice[1]) : raw;
      return { fieldId: o.fieldId, value, format: o.format };
    })
    .filter((o) => o.value);
  return page.evaluate((req) => warren.execute({ ...req, origin: location.origin }), { ops, onlyEmpty, submit: plan.submit });
}

const fill = (page, { username = "user@example.com", password = "pa55word", onlyEmpty = false, passwordOnly = false, totp, autosubmit = false, origin, custom = [] } = {}) =>
  run(
    page,
    { kind: "login", onlyEmpty, passwordOnly, hasTotp: !!totp, autosubmit, customFields: custom.map((c) => c.name) },
    (s) => (s.startsWith("custom:") ? custom[Number(s.slice(7))].value : { username, password, totp }[s]),
    onlyEmpty,
    origin,
  );
const formFill = (page, values) => run(page, { kind: "form", keys: Object.keys(values) }, (s) => values[s]);
const read = (page) => page.evaluate(() => warren.readLogin());
const analyzed = async (page, id) => {
  const details = await page.evaluate((id) => warren.collectActive(document.getElementById(id)), id);
  const fieldId = details.fields.find((f) => f.isActive).fieldId;
  return { field: details.fields.find((f) => f.isActive), ...analyzePage(details).fields.find((f) => f.fieldId === fieldId) };
};

const focusOn = (page, id) => page.evaluate((id) => warren.setFocused(document.getElementById(id)), id);

scenario("heavy 5,000+ node e-commerce DOM collects, plans, and fills quickly", "heavyDom", async (page) => {
  const nodes = await page.evaluate(() => document.querySelectorAll("*").length);
  assert.ok(nodes >= 5000, `expected >= 5000 DOM nodes, got ${nodes}`);
  const t0 = performance.now();
  assert.deepEqual(await fill(page), { filled: true });
  const ms = performance.now() - t0;
  assert.ok(ms < 500, `heavy 5000-node DOM fill took ${ms.toFixed(1)} ms`);
  const v = await values(page);
  assert.deepEqual([v.u, v.p], ["user@example.com", "pa55word"]);
});

scenario("cross-origin iframe inputs are never collected or filled by the host frame", "", async () => {
  const other = createServer((_, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><body><form><input id="u" name="username"><input id="p" type="password" name="password"></form></body>`);
  });
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  const otherOrigin = `http://127.0.0.1:${other.address().port}`;
  const p = await context.newPage();
  try {
    await p.goto(base, { waitUntil: "domcontentloaded" });
    await p.setContent(`<!doctype html><body><iframe src="${otherOrigin}" width="400" height="200"></iframe></body>`);
    await p.waitForTimeout(150);
    await p.evaluate(bundle);
    const details = await collect(p);
    assert.equal(details.fields.length, 0);
    assert.deepEqual(await fill(p), { filled: false, reason: "noFields" });
  } finally {
    await p.close();
    other.close();
  }
});

scenario("SPA fetch login triggers loginSubmitted and rejects save on Turkish wrong-password alert", "", async () => {
  const p = await contentPage(`<input id="u" name="username"><input id="p" type="password" name="password"><button id="go" type="button">Giriş Yap</button><div id="err"></div>`);
  await p.evaluate(() => {
    document.getElementById("go").addEventListener("click", () => {
      setTimeout(() => {
        document.getElementById("err").innerHTML = '<div role="alert">Hatalı şifre veya kullanıcı adı</div>';
      }, 40);
    });
  });
  await p.fill("#u", "ada@tr.test");
  await p.fill("#p", "wrong-pass");
  await p.click("#go");
  await p.waitForFunction(() => window.sent.some((m) => m.type === "loginSubmitted"), null, { timeout: 2000 });
  await p.waitForFunction(() => window.sent.some((m) => m.type === "loginRejected"), null, { timeout: 2000 });
  await p.close();
});

scenario("fill fires input, change, and blur events for Vue/Angular reactive forms", "frameworkEvents", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const fw = await page.evaluate(() => window.fw);
  assert.equal(fw.input >= 2 && fw.change >= 2 && fw.blur >= 2, true);
});

scenario("masked card, AA / YY expiry, and Turkish phone inputs keep full formatted values", "maskedInputs", async (page) => {
  await formFill(page, { "cc-number": "4111111111111234", "cc-exp": "05/28", tel: "05321234567" });
  const v = await values(page);
  assert.deepEqual([v.cc, v.ex, v.ph], ["4111 1111 1111 1234", "05 / 28", "(532) 123 45 67"]);
});

scenario("leaky-autofill near-zero opacity, scaled, 1x1, offscreen traps and DOM clobbering are skipped", "leakyTraps", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.t1, v.t2, v.t3, v.t4, v.t5, v.u, v.p], ["", "", "", "", "", "user@example.com", "pa55word"]);
});

scenario("Turkish checkout fills Ad, Soyad, Firma Adı, İl, İlçe, AA/YY expiry, and Güvenlik Kodu", "trCheckout", async (page) => {
  await formFill(page, {
    "given-name": "Ada",
    "family-name": "Yılmaz",
    name: "Ada Yılmaz",
    organization: "Örnek A.Ş.",
    "address-level1": "İstanbul",
    "address-level2": "Kadıköy",
    "cc-exp": "05/28",
    "cc-exp-year": "2028",
    "cc-csc": "742",
  });
  const v = await values(page);
  assert.deepEqual([v.ad, v.soyad, v.firma, v.il, v.ilce, v.exp, v.gk], ["Ada", "Yılmaz", "Örnek A.Ş.", "İstanbul", "Kadıköy", "05/28", "742"]);
});

scenario("formless split shadow hosts directly under body still pair username and password", "formlessSplitShadow", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await page.evaluate(() => [
    document.getElementById("wu").shadowRoot.getElementById("u").value,
    document.getElementById("wp").shadowRoot.getElementById("p").value,
  ]);
  assert.deepEqual(v, ["user@example.com", "pa55word"]);
});

// Collector heuristics & multi-form disambiguation (real DOM layout + form grouping).
scenario("the login form wins over a registration form", "signup", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v["su-email"], v["su-pass"], v.u, v.p], ["", "", "user@example.com", "pa55word"]);
});
scenario("the form with the focused field wins", "twoForms", async (page) => {
  await focusOn(page, "u2");
  await fill(page);
  const v = await values(page);
  assert.deepEqual([v.u1, v.p1, v.u2, v.p2], ["", "", "user@example.com", "pa55word"]);
});
scenario("a page-load fill ignores the focused field", "twoForms", async (page) => {
  await focusOn(page, "u2");
  await fill(page, { onlyEmpty: true });
  assert.deepEqual([(await values(page)).u2, (await values(page)).p2], ["", ""]);
});
scenario("e-Devlet numeric id is the username, skips captcha, and reads back", "numericId", async (page) => {
  const id = await analyzed(page, "u");
  assert.deepEqual([id.menu, id.designation.autofillType], ["login", "Username"]);
  assert.equal((await analyzed(page, "cap")).designation.autofillType, "None");
  await fill(page, { username: "12345678901" });
  const v = await values(page);
  assert.deepEqual([v.u, v.p, v.cap], ["12345678901", "pa55word", ""]);
  assert.equal((await read(page)).username, "12345678901");
});
scenario("search, coupon and aria-hidden boxes never take the username", "avoid", async (page) => {
  await fill(page);
  const v = await values(page);
  assert.deepEqual([v.q, v.coupon, v.trap, v.p], ["", "", "", "pa55word"]);
  assert.equal((await analyzed(page, "q")).avoid, true);
});
scenario("a page-wide subscribe box is never the username", "nouser", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.news, v.p], ["", "pa55word"]);
});
scenario("form-less login blocks are paired, page-wide boxes are not", "modal", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.news, v.u, v.p], ["", "user@example.com", "pa55word"]);
});
scenario("a lone email box that continues is a login step, and takes the username", "emailFirst", async (page) => {
  assert.equal((await analyzed(page, "u")).menu, "login");
  await focusOn(page, "u");
  assert.deepEqual(await fill(page), { filled: true });
  assert.equal((await values(page)).u, "user@example.com");
});

scenario("combined sign-up and sign-in offers logins", "combinedLogin", async (page) => {
  assert.equal((await analyzed(page, "u")).menu, "login");
  await fill(page);
  assert.equal((await values(page)).u, "user@example.com");
});
scenario("a disabled continue button still recognizes an email-first login step", "disabledSubmit", async (page) => {
  assert.equal((await analyzed(page, "u")).menu, "login");
  await fill(page);
  assert.equal((await values(page)).u, "user@example.com");
  assert.equal(await page.evaluate(() => document.getElementById("go").disabled), false);
});
scenario("the middle cell of a numeric challenge opens the code menu", "splitCode", async (page) => {
  const cell = await analyzed(page, "d3");
  assert.equal(cell.menu, "login");
  assert.equal(cell.designation.autofillType, "OneTimeCode");
});
scenario("a paste-aware split code widget receives the full code via paste", "pasteSplitCode", async (page) => {
  await focusOn(page, "d0");
  const plan = planFill(await collect(page), { kind: "login", hasTotp: true });
  const code = "482910";
  const ops = plan.ops.map((o, i) => ({ fieldId: o.fieldId, value: code[i] }));
  assert.deepEqual(await page.evaluate(({ ops, code }) => warren.execute({ origin: location.origin, ops, pasteCode: code }), { ops, code }), { filled: true });
  assert.equal(await page.evaluate(() => window.pasted), code);
  const v = await values(page);
  assert.equal(Array.from({ length: 6 }, (_, i) => v[`d${i}`]).join(""), code);
});

// Security / origin / truncation / post-collection visibility invariants (checked by tools/mutate.mjs).
scenario("a frame on another origin is refused", "decoy", async (page) => {
  assert.deepEqual(await fill(page, { origin: "https://elsewhere.example", username: "u", password: "p" }), { filled: false, reason: "origin" });
  const v = await values(page);
  assert.deepEqual([v.u, v.p], ["", ""]);
});
scenario("a write for another origin is refused, even with a plan made in this frame", "decoy", async (page) => {
  const plan = planFill(await collect(page), { kind: "login" });
  const ops = plan.ops.map((o) => ({ fieldId: o.fieldId, value: "secret" }));
  assert.deepEqual(await page.evaluate((ops) => warren.execute({ origin: "https://elsewhere.example", ops }), ops), { filled: false, reason: "origin" });
  const v = await values(page);
  assert.deepEqual([v.u, v.p], ["", ""]);
});
scenario("a page that hides a field after collection does not get a value there", "decoy", async (page) => {
  const plan = planFill(await collect(page), { kind: "login" });
  await page.evaluate(() => (document.getElementById("p").style.display = "none"));
  const ops = plan.ops.map((o) => ({ fieldId: o.fieldId, value: "secret" }));
  await page.evaluate((ops) => warren.execute({ origin: location.origin, ops }), ops);
  const v = await values(page);
  assert.deepEqual([v.u, v.p], ["secret", ""]);
});
scenario("a page's field values are not part of what it reports", "decoy", async (page) => {
  await page.fill("#p", "typed-secret");
  assert.ok(!JSON.stringify(await collect(page)).includes("typed-secret"));
});
scenario("a page details oversized string is truncated before it leaves the frame", "long", async (page) => {
  const details = await collect(page);
  assert.equal(details.fields[0].htmlName.length, 300);
  assert.equal(details.forms[0].text.length, 2000);
});

scenario("a control named like a DOM property neither unhides a clipped form nor hangs the walk", "clobbered", async (page) => {
  assert.equal((await fill(page)).filled, false);
});
scenario("the same controls in a form that shows do not stop a fill", "clobberedShown", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  assert.equal((await values(page)).p, "pa55word");
});
for (const key of ["filteredOut", "clippedBox"])
  scenario(`fields an ancestor hides get nothing: ${key}`, key, async (page) => {
    assert.equal((await fill(page)).filled, false);
  });
scenario("an ancestor's clip-path hides only the field it cuts off", "clippedRow", async (page) => {
  await fill(page);
  const v = await values(page);
  assert.deepEqual([v.u, v.p], ["user@example.com", ""]);
});
for (const key of ["scrolledClip", "scrolledWrap"])
  scenario(`a field further down a scrolling box is still shown: ${key}`, key, async (page) => {
    await fill(page);
    const v = await values(page);
    assert.deepEqual([v.u, v.p], ["user@example.com", "pa55word"]);
  });
scenario("a scrolling box that is itself clipped away hides its fields", "scrolledOff", async (page) => {
  assert.equal((await fill(page)).filled, false);
});
scenario("a form reports every origin it can submit to, whole, buttons outside it included", "targets", async (page) => {
  const { forms } = await collect(page);
  assert.deepEqual(forms.find((f) => f.htmlId === "login").targets, [new URL(page.url()).origin, "https://sso.example.org", "https://evil.example"]);
});
scenario("a sandboxed document with the site's address is refused", "", async () => {
  const page = await context.newPage();
  // Helium's built-in blocker aborts loads of its first seconds.
  for (let i = 0; i < 20 && !page.url().endsWith("/sandboxed"); i++) await page.goto(`${base}/sandboxed`).catch(() => page.waitForTimeout(500));
  await page.evaluate(bundle);
  const refused = { filled: false, reason: "origin" };
  assert.deepEqual(await page.evaluate((o) => [location.origin, warren.frameOrigin(), warren.collect({ origin: o, mode: "FullPage" }), warren.execute({ origin: o, ops: [] })], base), [base, "null", refused, refused]);
  await page.close();
});

// CSS visibility, clip-path, -webkit-text-security, dark background marking.
scenario("a zero-size password decoy is skipped", "decoy", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.decoy, v.u, v.p], ["", "user@example.com", "pa55word"]);
});
scenario("clip-path: inset(0) does not hide real login inputs", "clipZero", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.u, v.p], ["user@example.com", "pa55word"]);
});
scenario("clip-path: inset(0 100% 0 0) decoy is rejected before the real password", "clipFullInset", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.decoy, v.u, v.p], ["", "user@example.com", "pa55word"]);
});
scenario("a CSS -webkit-text-security masked input is detected as a password", "maskedCss", async (page) => {
  const a = await analyzed(page, "p");
  assert.deepEqual([a.designation.autofillType, a.menu], ["CurrentPassword", "login"]);
  assert.deepEqual(await fill(page), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.u, v.p], ["user@example.com", "pa55word"]);
});
scenario("a filled field is marked for its background until it is edited", "dark", async (page) => {
  await fill(page);
  const mark = (id) => page.evaluate((id) => document.getElementById(id).getAttribute("data-warren-autofilled"), id);
  assert.deepEqual([await mark("u"), await mark("p")], ["dark", "light"]);
  await page.type("#u", "x");
  assert.equal(await mark("u"), null);
  await fill(page);
  assert.equal(await mark("u"), "dark");
});
scenario("a hidden password waits: only the username of a two-step form is filled", "twoStep", async (page) => {
  await fill(page);
  assert.deepEqual([(await values(page)).u, (await values(page)).p], ["user@example.com", ""]);
  assert.equal(await page.evaluate(() => ((document.getElementById("step2").style.display = "block"), warren.hasPasswordField())), true);
  await fill(page);
  assert.equal((await values(page)).p, "pa55word");
});

// Shadow DOM & DOM label walking.
scenario("fields inside an open shadow root are filled and read back", "shadow", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const login = await read(page);
  assert.deepEqual([login.username, login.password], ["user@example.com", "pa55word"]);
});
scenario("a login split over two shadow roots is paired", "splitShadow", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  const v = await page.evaluate(() => ["x-a", "x-b"].map((t) => document.querySelector(t).shadowRoot.querySelector("input").value));
  assert.deepEqual(v, ["user@example.com", "pa55word"]);
});
scenario("a label outside the input's shadow root names it", "shadowLabel", async (page) => {
  assert.deepEqual(await formFill(page, { "cc-number": "4111" }), { filled: true });
  assert.equal(await page.evaluate(() => document.querySelector("x-a").shadowRoot.querySelector("input").value), "4111");
});
scenario("DOM label walking handles asterisks, trailing labels, data-label and hidden text", "bareLabels", async (page) => {
  assert.deepEqual(await formFill(page, { "cc-number": "4111", "cc-csc": "123" }), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.c, v.v, v.n, v.other, v.dl, v.hl], ["4111", "123", "", "123", "4111", ""]);
  assert.match((await analyzed(page, "tu")).field.labelBefore, /E-posta/);
});
scenario("Turkish card form fills aria-labelled split PAN boxes and visible Select2 selects while skipping hidden ones", "select2Card", async (page) => {
  assert.equal((await analyzed(page, "p1")).menu, "card");
  assert.deepEqual(
    await formFill(page, { "cc-name": "Ada Test", "cc-number": "4111 2222 3333 4444", "cc-exp-month": "05", "cc-exp-year": "2028", "cc-csc": "789" }),
    { filled: true },
  );
  const v = await values(page);
  assert.deepEqual([v.cn, v.p1, v.p2, v.p3, v.p4, v.m, v.y, v.hm, v.cvc], ["Ada Test", "4111", "2222", "3333", "4444", "05", "2028", "", "789"]);
});
scenario("an element named host does not hang the walk up the tree", "namedHost", async (page) => {
  await fill(page);
  assert.equal((await values(page)).p, "pa55word");
});

// React value tracker, DOM reading, autosubmit, custom fields, disabled inputs.
scenario("a framework-controlled input sees the fill", "controlled", async (page) => {
  await fill(page);
  assert.deepEqual(await page.evaluate(() => window.state), { u: "user@example.com", p: "pa55word" });
});
scenario("a read-only account field, change-password and revealed password read back cleanly", "readonly", async (page) => {
  await page.fill("#p", "typed-pass");
  assert.deepEqual([(await read(page)).username, (await read(page)).password], ["shown@example.com", "typed-pass"]);
});
scenario("a change-password form reports the new password", "change", async (page) => {
  for (const [id, value] of [["u", "bar-user"], ["cur", "old-pass"], ["new", "new-pass"], ["rep", "new-pass"]]) await page.fill(`#${id}`, value);
  assert.deepEqual([(await read(page)).username, (await read(page)).password], ["bar-user", "new-pass"]);
});
scenario("a revealed password (type=text + current-password) fills and reads back", "revealedPass", async (page) => {
  assert.deepEqual(await fill(page), { filled: true });
  assert.deepEqual([(await read(page)).username, (await read(page)).password], ["user@example.com", "pa55word"]);
});
scenario("a disabled fieldset cannot receive credentials", "disabledGroup", async (page) => {
  assert.equal((await fill(page)).filled, false);
  assert.deepEqual(await values(page), { u: "", p: "" });
});
scenario("an unrelated email is not saved with a form-less password", "isolatedSave", async (page) => {
  const saved = await read(page);
  assert.deepEqual([saved.username, saved.usernames, saved.accountBox], ["", [], false]);
});
scenario("a password hidden by its own focus handler stays empty", "rejects", async (page) => {
  await page.evaluate(() => document.getElementById("p").onfocus = (e) => { e.target.hidden = true; });
  assert.equal((await fill(page, { autosubmit: true })).filled, false);
  assert.equal((await values(page)).p, "");
});
scenario("a cancelled beforeinput is not filled or submitted", "rejects", async (page) => {
  await page.evaluate(() => document.addEventListener("beforeinput", (e) => e.preventDefault()));
  assert.equal((await fill(page, { autosubmit: true })).filled, false);
  assert.equal(await page.evaluate(() => !!window.sent), false);
});
scenario("a password rejected on blur is not submitted", "rejects", async (page) => {
  await page.evaluate(() => document.getElementById("p").onblur = (e) => { e.target.value = ""; });
  assert.equal((await fill(page, { autosubmit: true })).filled, false);
  assert.equal(await page.evaluate(() => !!window.sent), false);
});
scenario("autosubmit clicks the login button", "autosubmit", async (page) => {
  await fill(page, { autosubmit: true });
  assert.equal(await page.evaluate(() => window.submitted), "button");
});
scenario("without a login button autosubmit presses Enter and submits the form", "autosubmitEnter", async (page) => {
  await fill(page, { autosubmit: true });
  assert.equal(await page.evaluate(() => window.submitted), "enter");
});
scenario("a login button that went away during the fill is not replaced by Enter", "autosubmitGone", async (page) => {
  assert.deepEqual(await fill(page, { autosubmit: true }), { filled: true });
  assert.equal(await page.evaluate(() => window.submitted ?? false), false);
});
scenario("a fill that writes nothing is no fill", "autosubmitEnter", async (page) => {
  const plan = planFill(await collect(page), { kind: "login", onlyEmpty: false, passwordOnly: false, hasTotp: false, autosubmit: false, customFields: [] });
  await page.evaluate(() => document.querySelectorAll("input").forEach((i) => (i.disabled = true)));
  const ops = plan.ops.map((o) => ({ fieldId: o.fieldId, value: "x" }));
  assert.deepEqual(await page.evaluate((ops) => warren.execute({ ops, origin: location.origin }), ops), { filled: false, reason: "noFields" });
});
scenario("custom fields fill by label, name and id, and tick checkboxes", "custom", async (page) => {
  const custom = [
    { name: "Customer PIN", value: "9876" }, { name: "id=plan", value: "gold" }, { name: "remember", value: "true" },
    { name: "news", value: "false" }, { name: "choice", value: "true" }, { name: "doc", value: "x" },
    { name: "trap", value: "secret" }, { name: "regex=^user", value: "custom-user" },
  ];
  assert.deepEqual(await fill(page, { custom }), { filled: true });
  const v = await values(page);
  assert.deepEqual([v.pin, v.siteSearch, v.plan, v.trap, v.u, v.p], ["9876", "", "gold", "", "custom-user", "pa55word"]);
  assert.deepEqual(await page.evaluate(() => ["remember", "news", "r"].map((id) => document.getElementById(id).checked)), [true, false, true]);
});

// Exercise the production guard in a real iframe. E2E builds deliberately skip this guard.
scenario("inline actions require a visible frame and recover after visibility returns", "visibility", async (page) => {
  const guard = (await build({
    stdin: { contents: 'import { guardClicks } from "./src/ui/dom.ts"; guardClicks();', resolveDir: root },
    bundle: true, write: false, format: "iife",
  })).outputFiles[0].text;
  const accepted = await page.evaluate(async (source) => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const doc = frame.contentDocument;
    const button = doc.createElement("button");
    button.textContent = "Select";
    doc.body.append(button);
    let clicked = false;
    button.onclick = () => { clicked = true; };
    const script = doc.createElement("script");
    script.textContent = "chrome.i18n = {getMessage: () => 'en'};\n" + source;
    doc.body.append(script);
    const click = () => { clicked = false; button.click(); return clicked; };
    const results = [click()];
    for (const opacity of ["1", "0", "1"]) {
      frame.style.opacity = opacity;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("frame visibility timeout")), 5000);
        const observer = new frame.contentWindow.IntersectionObserver((entries) => {
          if (entries.at(-1).isVisible !== (opacity === "1")) return;
          observer.disconnect();
          clearTimeout(timer);
          resolve();
        }, { trackVisibility: true, delay: 100 });
        observer.observe(doc.body);
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      results.push(click());
    }
    frame.remove();
    return results;
  }, guard);
  assert.deepEqual(accepted, [false, true, false, true]);
});

const concurrency = Math.min(6, queue.length);
// The content script itself, on a page of its own: its listeners would outlive the scenario in a worker's page. Loads
// nothing: Helium's built-in blocker holds, then aborts, every load of its first seconds.
async function contentPage(form, menu = { rows: 0 }, before = () => {}) {
  const page = await context.newPage();
  await page.setContent(`<form onsubmit="return false">${form}<button>Sign in</button></form>`);
  await page.evaluate(before);
  await page.evaluate((menu) => {
    window.sent = [];
    window.chrome = {
      runtime: { sendMessage: async (m) => (window.sent.push(m), { ok: true, data: menu }), onMessage: { addListener() {} }, getURL: (p) => `about:blank?${p}` },
      i18n: { getMessage: (k) => k },
    };
  }, menu);
  await page.evaluate(bundle);
  await page.evaluate(contentBundle);
  return page;
}
const sentBy = (page, type) => page.evaluate((type) => window.sent.filter((m) => m.type === type), type);

scenario("a password corrected a moment after a typo is reported too, one submit only once", "", async () => {
  const page = await contentPage(`<input id="u" name="username"><input id="p" type="password">`);
  await page.fill("#u", "ada");
  for (const password of ["typo", "right"]) {
    await page.fill("#p", password);
    await page.click("button");
    await page.waitForTimeout(1200);
  }
  assert.deepEqual((await sentBy(page, "loginSubmitted")).map((m) => m.password), ["typo", "right"]);
  await page.close();
});

scenario("a captcha is no second address line; an apartment is", "", async () => {
  const address = `<input name="firstname" value="Ada"><input name="address1" value="12 Main St"><input name="zipcode" value="12345">`;
  for (const [box, want] of [[`<input name="captcha" value="x7Gk2">`, ""], [`<input name="apt_no" value="Apt 4">`, "Apt 4"], [`<input name="aptNumber" value="4">`, "4"]]) {
    const page = await contentPage(address + box);
    await page.click("button");
    await page.waitForFunction(() => window.sent.some((m) => m.type === "identitySubmitted"));
    assert.equal((await sentBy(page, "identitySubmitted"))[0].address2, want);
    await page.close();
  }
});

scenario("a card or address goes to the save bar once per press, however often a page submits", "", async () => {
  const page = await contentPage(`<input name="firstname" value="Ada"><input name="address1" value="12 Main St"><input name="zipcode" value="12345">`);
  await page.click("button");
  await page.evaluate(async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 1100));
      document.querySelector("[name=address1]").value = `${i} Guess St`;
      document.querySelector("form").requestSubmit();
    }
  });
  assert.equal((await sentBy(page, "identitySubmitted")).length, 1);
  await page.click("button");
  await page.waitForFunction(() => window.sent.filter((m) => m.type === "identitySubmitted").length === 2);
  await page.close();
});

const menuCount = (page) => page.locator("[data-warren=menu]").count();
const asked = (page, n) => page.waitForFunction((n) => window.sent.filter((m) => m.type === "inlineFocus").length >= n, n);
scenario("a page's own custom element never holds the menu's frame", "", async () => {
  const page = await contentPage(`<input id="u" name="username">`, { rows: 1, kind: "login" }, () => {
    window.roots = [];
    for (const name of ["warren-menu", "warren-bar"])
      customElements.define(name, class extends HTMLElement { constructor() { super(); const i = this.attachInternals(); setTimeout(() => window.roots.push(i.shadowRoot)); } });
  });
  await page.click("#u");
  await page.waitForSelector("[data-warren=menu]", { state: "attached" });
  await page.waitForTimeout(50);
  assert.deepEqual(await page.evaluate(() => [window.roots.length, document.querySelector("[data-warren=menu]").shadowRoot]), [0, null]);
  await page.close();
});
scenario("a menu the page restyles or takes out of the top layer closes or stops showing", "", async () => {
  const page = await contentPage(`<input id="u" name="username">`, { rows: 1, kind: "login" });
  const open = async () => {
    await page.click("#u");
    await page.waitForSelector("[data-warren=menu]", { state: "attached" });
    await page.waitForTimeout(150);
    assert.equal(await menuCount(page), 1, "an untouched menu stays, scrolled too");
  };
  await page.evaluate(() => (document.body.style.height = "3000px"));
  await open();
  await page.evaluate(() => scrollBy(0, 2));
  await page.waitForTimeout(150);
  assert.equal(await menuCount(page), 1);
  for (const [k, v] of [["clip-path", "inset(0 80% 0 0)"], ["mask-image", "linear-gradient(transparent, black)"], ["width", "40px"], ["left", "200px"]]) {
    await page.evaluate(([k, v]) => document.querySelector("[data-warren=menu]").style.setProperty(k, v, "important"), [k, v]);
    await page.waitForFunction(() => !document.querySelector("[data-warren=menu]"), null, { timeout: 2000 });
    await open();
  }
  // A synchronous resize right after the change must not take it for our own.
  await page.evaluate(() => { document.querySelector("[data-warren=menu]").style.setProperty("left", "9px", "important"); dispatchEvent(new Event("resize")); });
  await page.waitForFunction(() => !document.querySelector("[data-warren=menu]"), null, { timeout: 2000 });
  await open();
  const height = () => page.evaluate(() => document.querySelector("[data-warren=menu]").getBoundingClientRect().height);
  assert.ok((await height()) > 0);
  await page.evaluate(() => document.querySelector("[data-warren=menu]").hidePopover());
  assert.equal(await height(), 0);
  await page.close();
});
scenario("cards are not offered from the keyboard on a field the page focused; logins are", "", async () => {
  for (const [kind, want] of [["card", 0], ["login", 1]]) {
    const page = await contentPage(`<input id="c">`, { rows: 1, kind });
    await page.evaluate(() => document.getElementById("c").focus());
    await page.keyboard.press("ArrowDown");
    await asked(page, 1);
    await page.waitForTimeout(100);
    assert.equal(await menuCount(page), want, kind);
    await page.close();
  }
  const page = await contentPage(`<input id="c">`, { rows: 1, kind: "card" });
  await page.click("#c");
  await page.waitForSelector("[data-warren=menu]", { state: "attached" });
  await page.close();
});
scenario("a page emptying its field by command asks for no menu; the user's Backspace does", "", async () => {
  const page = await contentPage(`<input id="u" name="username">`, { rows: 1, kind: "login" });
  await page.evaluate(() => {
    const u = document.getElementById("u");
    window.trusted = [];
    u.addEventListener("input", (e) => window.trusted.push(e.isTrusted));
    u.focus();
    document.execCommand("insertText", false, "x");
    document.execCommand("delete");
  });
  await page.waitForTimeout(100);
  assert.deepEqual(await page.evaluate(() => window.trusted), [true, true], "Chromium calls these input events trusted");
  assert.equal((await sentBy(page, "inlineFocus")).length, 0);
  await page.keyboard.press("y");
  await page.keyboard.press("Backspace");
  await asked(page, 1);
  await page.close();
});
scenario("guided password change: allEmpty refuses to overwrite user-typed new passwords, and field-watcher fires again when new-password mounts after current-password", "change", async (page) => {
  await page.fill("#new", "already-typed");
  const details = await collect(page);
  const newId = details.fields.find((f) => f.htmlId === "new").fieldId;
  const repId = details.fields.find((f) => f.htmlId === "rep").fieldId;
  const blocked = await page.evaluate((ops) => window.warren.execute({ origin: location.origin, ops, onlyEmpty: true, allEmpty: true }), [
    { fieldId: newId, value: "generated" },
    { fieldId: repId, value: "generated" },
  ]);
  assert.deepEqual(blocked, { filled: false, reason: "noFields" });
  assert.deepEqual(await page.evaluate(() => ["new", "rep"].map((i) => document.getElementById(i).value)), ["already-typed", ""]);

  await page.fill("#new", "");
  const ok = await page.evaluate((ops) => window.warren.execute({ origin: location.origin, ops, onlyEmpty: true, allEmpty: true }), [
    { fieldId: newId, value: "generated" },
    { fieldId: repId, value: "generated" },
  ]);
  assert.deepEqual(ok, { filled: true });
  assert.deepEqual(await page.evaluate(() => ["new", "rep"].map((i) => document.getElementById(i).value)), ["generated", "generated"]);

  // Same-URL two-step change flow: visible current-password triggers first pageLoad; a later new-password triggers one more.
  const watcherPage = await contentPage(`<input id="cur" type="password" autocomplete="current-password">`);
  await watcherPage.waitForFunction(() => window.sent.filter((m) => m.type === "pageLoad").length === 1, null, { timeout: 2000 });
  await watcherPage.evaluate(() => {
    const n = document.createElement("input");
    n.type = "password";
    n.autocomplete = "new-password";
    document.querySelector("form").append(n);
  });
  await watcherPage.waitForFunction(() => window.sent.filter((m) => m.type === "pageLoad").length === 2, null, { timeout: 2000 });
  await watcherPage.close();
});
scenario("hidden usernames: readLogin and readFormUsername use explicit hidden autocomplete=username without overriding visible account boxes", "", async (page) => {
  await page.setContent(`<!doctype html><body>
    <form id="f1"><input type="hidden" autocomplete="username" value="ada@example.com"><input id="cur" type="password" autocomplete="current-password" value="old"><input id="n1" type="password" autocomplete="new-password" value="fresh-1"></form>
    <form id="f2"><input type="text" autocomplete="username" value="bob@example.com" style="display:none"><input id="n2" type="password" autocomplete="new-password" value="fresh-2"></form>
    <form id="f3"><input type="hidden" autocomplete="username" value="stale@example.com"><input type="email" autocomplete="email" value=""><input id="n3" type="password" autocomplete="new-password" value="fresh-3"></form>
  </body>`);
  await page.evaluate(bundle);
  const res = await page.evaluate(() => {
    const details = window.warren.collect({ origin: location.origin, mode: "FullPage" });
    const idFor = (id) => details.fields.find((f) => f.htmlId === id).fieldId;
    return {
      l1: window.warren.readLogin(document.getElementById("f1")),
      l2: window.warren.readLogin(document.getElementById("f2")),
      l3: window.warren.readLogin(document.getElementById("f3")),
      u1: window.warren.readFormUsername(idFor("n1")),
      u2: window.warren.readFormUsername(idFor("n2")),
    };
  });
  assert.deepEqual([res.l1.username, res.l1.password], ["ada@example.com", "fresh-1"]);
  assert.deepEqual([res.l2.username, res.l2.password], ["bob@example.com", "fresh-2"]);
  assert.equal(res.l3.username, "", "visible empty account box is not overridden by a hidden username");
  assert.deepEqual([res.u1, res.u2], ["ada@example.com", "bob@example.com"]);
});
scenario("rejected password changes: native validity, mismatched confirm, and async server errors suppress or cancel the save prompt", "", async () => {
  // 1. Native minlength failure blocks loginSubmitted on click.
  const invalidPage = await contentPage(`<input id="n" type="password" autocomplete="new-password" minlength="12" required>`);
  await invalidPage.fill("#n", "short");
  await invalidPage.click("button");
  await invalidPage.waitForTimeout(100);
  assert.equal((await sentBy(invalidPage, "loginSubmitted")).length, 0);
  await invalidPage.close();

  // 2. Mismatched confirm password blocks loginSubmitted.
  const mismatchPage = await contentPage(`<input id="n" type="password" autocomplete="new-password"><input id="r" type="password" autocomplete="new-password">`);
  await mismatchPage.fill("#n", "Password-One-123");
  await mismatchPage.fill("#r", "Password-Two-456");
  await mismatchPage.click("button");
  await mismatchPage.waitForTimeout(100);
  assert.equal((await sentBy(mismatchPage, "loginSubmitted")).length, 0);
  await mismatchPage.close();

  // 3. Async rejection after submit sends loginRejected and allows a subsequent valid retry with the same new password.
  const asyncPage = await contentPage(`<p>Password must be at least 12 characters</p><input id="cur" type="password" autocomplete="current-password"><input id="n" type="password" autocomplete="new-password"><input id="r" type="password" autocomplete="new-password"><div id="msg" role="alert"></div>`);
  await asyncPage.evaluate(() => {
    let attempts = 0;
    document.querySelector("form").addEventListener("submit", () => {
      attempts++;
      const msg = document.getElementById("msg");
      if (attempts === 1) setTimeout(() => { msg.textContent = "Current password is incorrect"; }, 40);
      else msg.textContent = "Password updated successfully";
    });
  });
  await asyncPage.fill("#cur", "wrong-old");
  await asyncPage.fill("#n", "Fresh-Password-123");
  await asyncPage.fill("#r", "Fresh-Password-123");
  await asyncPage.click("button");
  await asyncPage.waitForFunction(() => window.sent.some((m) => m.type === "loginRejected"), null, { timeout: 2000 });
  assert.equal((await sentBy(asyncPage, "loginSubmitted")).length, 1);
  // Retry with corrected current password and the same new password succeeds without another loginRejected.
  await asyncPage.fill("#cur", "right-old");
  await asyncPage.click("button");
  await asyncPage.waitForFunction(() => window.sent.filter((m) => m.type === "loginSubmitted").length === 2, null, { timeout: 2000 });
  // 4. Static policy checklist + loading spinner inside the form must NOT trigger a false loginRejected.
  const spinnerPage = await contentPage(`<p>Must match confirmation and cannot be the same as your old password; invalid characters are not allowed.</p><input id="n" type="password" autocomplete="new-password"><input id="r" type="password" autocomplete="new-password">`);
  await spinnerPage.evaluate(() => {
    document.querySelector("form").addEventListener("submit", () => {
      const s = document.createElement("span");
      s.textContent = "Saving...";
      document.querySelector("form").append(s);
    });
  });
  await spinnerPage.fill("#n", "Fresh-Password-123");
  await spinnerPage.fill("#r", "Fresh-Password-123");
  await spinnerPage.click("button");
  await spinnerPage.waitForFunction(() => window.sent.filter((m) => m.type === "loginSubmitted").length === 1, null, { timeout: 2000 });
  await spinnerPage.waitForTimeout(120);
  assert.equal((await sentBy(spinnerPage, "loginRejected")).length, 0);
  await spinnerPage.close();

  // 5. An untouched required password box inside another <form> must NOT block a formless login submit.
  const formlessPage = await context.newPage();
  await formlessPage.setContent(`<form><input type="password" required></form><div><input id="u" autocomplete="username"><input id="p" type="password"><button id="go" type="button">Sign in</button></div>`);
  await formlessPage.evaluate(() => {
    window.sent = [];
    window.chrome = {
      runtime: { sendMessage: async (m) => (window.sent.push(m), { ok: true, data: { rows: 0 } }), onMessage: { addListener() {} }, getURL: (p) => `about:blank?${p}` },
      i18n: { getMessage: (k) => k },
    };
  });
  await formlessPage.evaluate(bundle);
  await formlessPage.evaluate(contentBundle);
  await formlessPage.fill("#u", "ada");
  await formlessPage.fill("#p", "secret-123");
  await formlessPage.click("#go");
  await formlessPage.waitForFunction(() => window.sent.filter((m) => m.type === "loginSubmitted").length === 1, null, { timeout: 2000 });
  await formlessPage.close();
});

let cursor = 0;
async function worker() {
  const page = await context.newPage();
  let current = "";
  page.on("pageerror", (e) => errors.push(`${current}: ${e.message}`));
  // Establish HTTP origin once per worker; setContent keeps the origin without extra network navigations.
  await page.goto(base, { waitUntil: "domcontentloaded" });
  while (cursor < queue.length) {
    const job = queue[cursor++];
    current = job.name;
    await page.setContent(`<!doctype html><meta charset="utf-8"><title>${job.key}</title><body>${fixtures[job.key] ?? ""}</body>`, { waitUntil: "domcontentloaded" });
    // setContent replaces the DOM but retains the worker page's window between scenarios.
    await page.evaluate(() => { delete window.submitted; });
    await page.evaluate(bundle);
    try {
      await job.fn(page);
      pass++;
    } catch (e) {
      console.log(`✘ ${job.name}`);
      throw e;
    }
  }
  await page.close();
}
await Promise.all(Array.from({ length: concurrency }, worker));
await context.close();
await browser.close();
server.close();
assert.deepEqual(errors, []);
console.log(`${pass} autofill DOM scenarios passed`);

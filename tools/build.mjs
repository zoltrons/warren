#!/usr/bin/env node
// Builds the extension into dist/ext (dist/ext-e2e with --e2e). Run tools/build-wasm.sh first (dist/wasm).
//   node tools/build.mjs [--watch] [--dev] [--e2e]
// --e2e compiles in the test-only hooks, into its own folder so dist/ext always stays a real build.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const watch = args.includes("--watch");
const dev = args.includes("--dev") || watch;
const e2e = args.includes("--e2e");
const out = join(root, e2e ? "dist/ext-e2e" : "dist/ext");

const wasmDir = join(root, "dist/wasm");
if (!existsSync(join(wasmDir, "core_wasm_bg.wasm"))) {
  console.error("dist/wasm missing: run `npm run build:wasm` first");
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

function copyStatic() {
  const manifest = JSON.parse(readFileSync(join(root, "src/manifest.json"), "utf8"));
  // Tests cannot click permission prompts: grant the optional permissions up front in e2e builds.
  if (e2e) manifest.permissions.push(...(manifest.optional_permissions ?? []));
  // A test-only public key (its private half was never kept) fixes the e2e build's id, dohmhofkhlkcdphkpjfnljokmonbdiio:
  // the e2e server allows that origin for passkey logins (PASSKEY_LOGIN_EXTRA_ORIGINS, dev/vaultwarden/docker-compose.yml).
  if (e2e) manifest.key = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvNkooUCU3O71n4NEKftpFOT9rB2XafcXJnI6pnKB1e7aKk0g8m4Lxkz+fXZRmacMa5k0hOTSeA2ddQdXPYkfxeTQXpQlQ6IQR4klhfR+2SMIsjVRWM61piMh1jsEwD8i+GR1MNoNF7tRNwM4034yEvhC62f1i0xBn3BKf4pnfMJVgdJWUeffUNI7eELItu+NIpo6rHHOtbwU7jQwxyEFlkGfNUEUuQIpev1fdOYTN7JWaUuBYLGrDVrOBLrcaZUKbEKz4c4SyFul5rEwdkCkiJ8QmYKpR/7CiZB5iO9Yak3kOREmzCas5JqCBJT36lc5r117ojkRrHT+A7V5Yf92PQIDAQAB"; // gitleaks:allow (a public key)
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
  cpSync(join(root, "src/ui/popup.html"), join(out, "popup.html"));
  // Same UI in the side panel; the body class switches it to a fluid layout.
  writeFileSync(join(out, "sidepanel.html"), readFileSync(join(root, "src/ui/popup.html"), "utf8").replace('<html lang="en">', '<html lang="en" class="panel">').replace("<body>", '<body class="panel">'));
  const css = readFileSync(join(root, "src/ui/popup.css"), "utf8");
  writeFileSync(join(out, "popup.css"), esbuild.transformSync(css, { loader: "css", minifyWhitespace: !dev }).code);
  for (const f of ["menu.html", "bar.html", "phishing.html"]) cpSync(join(root, "src/ui", f), join(out, f));
  cpSync(join(root, "src/offscreen/offscreen.html"), join(out, "offscreen.html"));
  cpSync(join(wasmDir, "core_wasm_bg.wasm"), join(out, "core_wasm_bg.wasm"));
  if (!existsSync(join(root, "dist/psl.json"))) throw new Error("dist/psl.json missing: run `node tools/fetch-psl.mjs`");
  cpSync(join(root, "dist/psl.json"), join(out, "psl.json"));
  cpSync(join(root, "src/ui/identity-data.json"), join(out, "identity-data.json"));
  cpSync(join(root, "src/shared/common-words.json"), join(out, "common-words.json"));
  cpSync(join(root, "src/shared/totp-sites.json"), join(out, "totp-sites.json"));
  cpSync(join(root, "src/managed_schema.json"), join(out, "managed_schema.json"));
  cpSync(join(root, "src/_locales"), join(out, "_locales"), { recursive: true });
  cpSync(join(root, "src/icons"), join(out, "icons"), { recursive: true });
  cpSync(join(root, "src/ui/fonts"), join(out, "fonts"), { recursive: true });
  // GPL-3.0 and the Apache-2.0 / MPL-2.0 notices travel with every build.
  for (const f of ["LICENSE", "NOTICE"]) cpSync(join(root, f), join(out, f));
}

const options = {
  absWorkingDir: root,
  entryPoints: {
    background: "src/background/index.ts",
    offscreen: "src/offscreen/offscreen.ts",
    worker: "src/offscreen/worker.ts",
    popup: "src/ui/popup.ts",
    menu: "src/ui/menu.ts",
    bar: "src/ui/bar.ts",
    phishing: "src/ui/phishing.ts",
  },
  outdir: out,
  entryNames: "[name]",
  bundle: true,
  format: "esm",
  target: "chrome156",
  minify: !dev,
  sourcemap: dev ? "inline" : false,
  legalComments: "none",
  logLevel: "info",
  define: { E2E: String(e2e) },
};

// Registered content scripts are classic scripts: bundle them as IIFEs.
const contentScripts = {
  ...options,
  entryPoints: {
    "passkey-page": "src/autofill/passkey-page.ts",
    "passkey-relay": "src/autofill/passkey-relay.ts",
    "sso-callback": "src/autofill/sso-callback.ts",
    page: "src/autofill/page.ts",
    content: "src/autofill/content.ts",
  },
  format: "iife",
};

copyStatic();
if (watch) {
  for (const o of [options, contentScripts]) await (await esbuild.context(o)).watch();
  console.log("watching…");
} else {
  await Promise.all([esbuild.build(options), esbuild.build(contentScripts)]);
  for (const f of ["background.js", "offscreen.js", "worker.js", "popup.js", "popup.css", "page.js", "content.js", "menu.js", "bar.js", "passkey-page.js", "passkey-relay.js", "core_wasm_bg.wasm"])
    console.log(f.padEnd(20), String(statSync(join(out, f)).size).padStart(8), "B");
}

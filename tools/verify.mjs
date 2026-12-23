#!/usr/bin/env node
// The one entry point for every check, the same locally and in CI (ci.yml calls the same stages).
//   node tools/verify.mjs [stage|task ...] [--only|--except <e2e group,...>] [--coverage]
//
//   quick  (default)  typecheck, oxlint, unit tests, contrast (run in parallel)  ~1-2 s, after every change
//   guards            mutation checks in a temporary copy after quick
//   rebuild           compare an existing dist/ext with a clean bundle from the same inputs
//   rust              cargo fmt --check, clippy, crypto test vectors
//   ext               wasm build, extension build, size budget, fill/biometric smoke tests (no server)
//   lint              actionlint, zizmor, gitleaks in the images ci.yml pins (docker or Apple container)
//   e2e               extension e2e vs. Vaultwarden on :8080: --only auth,send,... locally; every group in CI or with --all
//   push              what CI runs for this change but e2e (tools/scope.mjs, from the files that differ from
//                     origin/main): run it before every push
//   full              wasm + quick + rust + ext + lint: every check but e2e, as a release's full CI run has them
//   all               full + e2e
// A task name (typecheck, oxlint, unit, contrast, fmt, clippy, vectors, wasm, build, size, fill, biometric,
// lint, e2e) runs just that task. Independent tasks within a stage run in parallel; each prints its time.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_SHARDS, scope } from "./scope.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const take = (name, withValue) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const [, value] = args.splice(i, withValue ? 2 : 1);
  if (withValue && (!value || value.startsWith("-"))) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return withValue ? value : name;
};
const only = take("--only", true);
const except = take("--except", true);
const coverage = take("--coverage", false) !== undefined;
const all = take("--all", false) !== undefined || args.includes("all");
const isBun = Boolean(process.versions.bun);

// One toolchain and one browser for every child process.
if (spawnSync("rustup", ["--version"], { stdio: "ignore" }).status === 0) {
  // A Homebrew cargo earlier on PATH has no wasm target; rustup's honours rust-toolchain.toml.
  const cargo = spawnSync("rustup", ["which", "cargo"], { cwd: root, encoding: "utf8" }).stdout.trim();
  if (cargo) process.env.PATH = `${dirname(cargo)}:${process.env.CARGO_HOME ?? join(homedir(), ".cargo")}/bin:${process.env.PATH}`;
}
const helium = join(homedir(), "Applications/Helium.app/Contents/MacOS/Helium");
if (!process.env.CHROME_PATH && existsSync(helium)) process.env.CHROME_PATH = helium;
process.env.PATH = `${join(root, "node_modules/.bin")}:${process.env.PATH}`;

const sh = (cmd, env = {}) => () =>
  new Promise((resolve) => {
    const child = spawn(cmd, { cwd: root, shell: "/bin/bash", stdio: "inherit", env: { ...process.env, ...env } });
    child.on("close", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
const shBuf = (cmd, env = {}) => () =>
  new Promise((resolve) => {
    const child = spawn(cmd, { cwd: root, shell: "/bin/bash", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ ok: code === 0, out }));
    child.on("error", (e) => resolve({ ok: false, out: String(e) }));
  });
const have = (bin) => spawnSync("bash", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0;
// Downloads are done once per checkout; delete the file or folder to fetch again.
const changedAt = (f) => statSync(join(root, f), { throwIfNoEntry: false })?.mtimeMs ?? 0;
// Fetched again when the pinned commit or the file's format may have changed since.
const pslIsFresh = () => changedAt("dist/psl.json") > Math.max(changedAt("upstream.lock"), changedAt("tools/fetch-psl.mjs"));
const ensurePsl = () => (pslIsFresh() ? true : spawnSync("node", ["tools/fetch-psl.mjs"], { cwd: root, stdio: "inherit" }).status === 0);
// A no-op while its sources are unchanged (build-wasm.sh keeps a stamp).
const wasmRegister = () => "bash tools/build-wasm.sh --features register --out dist/wasm-register && ";

const unitCmd = () => {
  if (isBun) return `bun test${coverage ? " --coverage" : ""} src tools`;
  return coverage
    ? `mkdir -p coverage && node --test --experimental-strip-types --experimental-test-coverage --test-reporter=spec --test-reporter-destination=stdout --test-reporter-lcov --test-reporter-destination=coverage/lcov.info "src/**/*.test.ts" "tools/*.test.mjs"`
    : `node --test --experimental-strip-types "src/**/*.test.ts" "tools/*.test.mjs"`;
};

const tasks = {
  typecheck: () => (ensurePsl() ? shBuf("tsc -p tsconfig.json --noEmit")() : Promise.resolve({ ok: false, out: "fetch-psl failed" })),
  oxlint: shBuf("oxlint --type-aware src"),
  unit: () => shBuf(unitCmd())(),
  // Mutations must never edit the developer's files, even if interrupted.
  guards: sh(`set -eu
    scratch=$(mktemp -d)
    trap 'rm -rf "$scratch"' EXIT
    cp -R src tools package.json "$scratch/"
    ln -s "$PWD/node_modules" "$scratch/node_modules"
    mkdir "$scratch/dist"
    cp -R dist/psl.json dist/wasm "$scratch/dist/"
    cd "$scratch"
    node tools/verify.mjs unit > baseline.log || { tail -80 baseline.log; exit 1; }
    node tools/mutate.mjs --named`),
  contrast: shBuf("node tools/check-contrast.mjs"),
  fmt: shBuf("cargo fmt --check"),
  clippy: sh("cargo clippy --all-targets -- -D warnings"),
  // fetch-test-vectors.sh downloads only when target/test-vectors is not at upstream.lock's rev.
  vectors: sh("bash tools/fetch-test-vectors.sh && cargo test -p warren-core-wasm", { WARREN_TEST_VECTORS: "target/test-vectors" }),
  wasm: sh("bash tools/build-wasm.sh --simd && bash tools/build-wasm.sh --features register --out dist/wasm-register"),
  build: () => (ensurePsl() ? sh("node tools/build.mjs")() : Promise.resolve(false)),
  rebuild: sh(`set -eu
    snapshot=$(mktemp -d)
    trap 'rm -rf "$snapshot"' EXIT
    cp -R dist/ext "$snapshot/original"
    node tools/build.mjs
    diff -qr "$snapshot/original" dist/ext`),
  size: async () => {
    const r = spawnSync("node", ["tools/size-report.mjs", "--check"], { cwd: root, encoding: "utf8" });
    process.stdout.write(r.stdout + r.stderr);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + r.stdout + "```\n");
    return r.status === 0;
  },
  fill: shBuf("node --experimental-strip-types tools/smoke-fill.mjs"),
  biometric: () => shBuf(`${wasmRegister()}node tools/build.mjs --e2e && node tools/smoke-biometric.mjs`)(),
  // ci.yml's container checks (actionlint, zizmor, gitleaks), run in parallel using the pinned images from ci.yml.
  lint: async () => {
    const rt = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 ? "docker" : have("container") ? "container" : "";
    if (!rt) return console.log("no docker or Apple container: CI runs actionlint, zizmor and gitleaks"), true;
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const cmds = [...ci.matchAll(/^\s+(?:- )?run: (docker run .+)$/gm)].map((m) => m[1].replace(/^docker/, rt));
    if (!cmds.length) return false;
    const results = await Promise.all(cmds.map((c) => shBuf(c)()));
    for (const r of results) if (r.out) process.stdout.write(r.out);
    return results.every((r) => r.ok);
  },
  e2e: async () => {
    const up = spawnSync("curl", ["-sf", "-o", "/dev/null", `${process.env.VW_URL ?? "http://localhost:8080"}/alive`]).status === 0;
    if (!up) {
      console.error("Vaultwarden is not answering on :8080. Start it (docker or Apple container): bash dev/vaultwarden/up.sh");
      return false;
    }
    // The whole suite takes minutes and CI runs it on both Vaultwarden tags: locally, name the groups the change touches.
    if (!only && !except && !all && !process.env.CI) {
      console.error("e2e needs --only <group,...> locally (docs/AGENT_MAP.md section 4 maps changes to groups); CI runs every group. --all to run them anyway.");
      return false;
    }
    if (!ensurePsl()) return false;
    return sh(`bash tools/fetch-test-vectors.sh && ${wasmRegister()}node tools/build.mjs --e2e >/dev/null && node --experimental-strip-types tests/e2e/run.ts${only ? ` --only ${only}` : ""}${except ? ` --except ${except}` : ""}`)();
  },
};
const stages = {
  quick: ["typecheck", "oxlint", "unit", "contrast"],
  rust: ["fmt", "clippy", "vectors"],
  ext: ["wasm", "build", "size", "fill", "biometric"],
  lint: ["lint"],
};
// wasm first: typecheck reads the wasm-bindgen declarations in dist/wasm.
stages.full = ["wasm", ...stages.quick, ...stages.rust, ...stages.ext, "lint"];
stages.all = [...stages.full, "e2e"];
if (args.includes("push")) stages.push = pushPlan();

// The jobs CI runs for this change (ci.yml `changes`), from every file that differs from where it left origin/main:
// commits, uncommitted edits and new files. e2e stays CI's (docs/AGENT_MAP.md section 4).
function pushPlan() {
  const git = (...a) => spawnSync("git", a, { cwd: root, encoding: "utf8" }).stdout ?? "";
  const base = git("merge-base", "origin/main", "HEAD").trim();
  const files = base ? [git("diff", "--name-only", "--no-renames", base), git("ls-files", "-o", "--exclude-standard")].flatMap((o) => o.split("\n")).filter(Boolean) : undefined;
  const s = files ? scope(files) : { rust: true, ext: true, e2e: true, workflows: true, advisories: true, shards: ALL_SHARDS };
  const jobs = ["rust", "ext", "e2e", "workflows", "advisories"].filter((k) => s[k]);
  console.log(`push: ${files ? `${files.length} files differ from origin/main` : "no origin/main to compare with"}, CI runs ${jobs.length ? jobs.join(", ") : "only secrets"}${s.e2e ? ` (e2e shards: ${s.shards.join(", ")}; run locally with --only)` : ""}`);
  return [...(s.ext ? ["wasm", ...stages.quick] : []), ...(s.rust ? stages.rust : []), ...(s.ext ? stages.ext : []), ...(s.workflows ? ["lint"] : [])];
}

// Groups of tasks that can run concurrently without interfering with one another.
const PARALLEL_GROUPS = [
  new Set(["typecheck", "oxlint", "unit", "contrast"]),
  new Set(["fill", "biometric"]),
];

const wanted = (args.length ? args : ["quick"]).flatMap((a) => stages[a] ?? (tasks[a] ? [a] : (console.error(`unknown stage or task: ${a}`), process.exit(2))));
const plan = [...new Set(wanted)];

// Pack adjacent tasks belonging to the same parallel group into one batch.
const batches = [];
for (const name of plan) {
  const prev = batches.at(-1);
  const grp = PARALLEL_GROUPS.find((g) => g.has(name));
  if (prev && grp && prev.every((x) => grp.has(x))) prev.push(name);
  else batches.push([name]);
}

const totalStart = performance.now();
const done = [];
let failed = "";
for (const batch of batches) {
  if (batch.length === 1) {
    const [name] = batch;
    console.log(`\n▶ ${name}`);
    const t = performance.now();
    const res = await tasks[name]();
    const ok = typeof res === "boolean" ? res : res.ok;
    if (typeof res === "object" && res.out) process.stdout.write(res.out);
    done.push(`${ok ? "ok  " : "FAIL"} ${name.padEnd(10)} ${((performance.now() - t) / 1000).toFixed(1).padStart(6)} s`);
    if (!ok) {
      failed = name;
      break;
    }
  } else {
    if (batch.includes("typecheck")) ensurePsl();
    console.log(`\n▶ ${batch.join(" + ")} (parallel)`);
    const results = await Promise.all(
      batch.map(async (name) => {
        const t = performance.now();
        const res = await tasks[name]();
        const ok = typeof res === "boolean" ? res : res.ok;
        const out = typeof res === "object" ? res.out : "";
        return { name, ok, out, sec: (performance.now() - t) / 1000 };
      }),
    );
    for (const r of results) {
      if (!r.ok || r.name === "unit" || r.name === "oxlint" || r.name === "fill" || r.name === "biometric") {
        if (r.out) {
          console.log(`--- ${r.name} ---`);
          process.stdout.write(r.out);
        }
      }
      done.push(`${r.ok ? "ok  " : "FAIL"} ${r.name.padEnd(10)} ${r.sec.toFixed(1).padStart(6)} s`);
      if (!r.ok && !failed) failed = r.name;
    }
    if (failed) break;
  }
}
const wall = ((performance.now() - totalStart) / 1000).toFixed(1);
console.log(`\n${done.join("\n")}${failed ? `\n\nverify failed at ${failed} (${wall} s)` : `\n\nverify ok (${plan.length} tasks in ${wall} s)`}`);
process.exit(failed ? 1 : 0);

// End-to-end suite: the real extension in a Chromium-based browser against a local Vaultwarden (`testing` or `latest`, VW_TAG).
// Run it through `node tools/verify.mjs e2e [--only|--except <group,...>]`, which builds dist/ext-e2e, checks the server and
// picks the browser. By hand: node --experimental-strip-types tests/e2e/run.ts [--only vault,inline]
//
// Each group is a module of `await step("…")` blocks, run in the order below. A group imports the groups whose fixtures
// it uses (inline imports autofill imports vault), so --only runs those first; the others start on their own with
// ensureSignedIn(). Shared fixtures, the browser and the test site live in harness.ts.
import { rmSync } from "node:fs";

const GROUPS = ["auth", "webauthn", "send", "vault", "vault-collab", "autofill", "inline", "passkeys", "vectors", "sso"];
const list = (flag: string) => {
  const at = process.argv.indexOf(flag);
  return at > 0 ? (process.argv[at + 1] ?? "").split(",").filter(Boolean) : undefined;
};
// --except: every other group, as CI's second e2e job runs them (a new group lands there without a ci.yml change).
const except = list("--except") ?? [];
const only = (list("--only") ?? GROUPS).filter((g) => !except.includes(g));
const unknown = [...only, ...except].filter((g) => !GROUPS.includes(g));
if (!only.length || unknown.length) {
  console.error(`unknown e2e group: ${unknown.join(",") || "(none given)"}; groups: ${GROUPS.join(", ")}`);
  process.exit(2);
}

const { ctx, endGroup, passed, profile, site, skipped } = await import("./harness.ts");
try {
  for (const g of GROUPS) {
    if (!only.includes(g)) continue;
    await import(`./${g}.ts`);
    endGroup();
  }
  console.log(`\n${passed.length} steps passed, ${skipped.length} skipped (${(await ctx.browser()?.version()) ?? "persistent context"})`);
} finally {
  await ctx.close();
  site.close();
  rmSync(profile, { recursive: true, force: true });
}

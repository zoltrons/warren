#!/usr/bin/env node
// Mutation check for the SECURITY.md invariants (docs/VERIFICATION.md): removes or inverts one check at a time, runs
// the suite that should notice, and restores the file. KILLED = a test failed, SURVIVED = nothing
// noticed the check was gone. Run on a clean tree: an interrupted run can leave a mutant behind (`git diff` shows it).
//   node tools/mutate.mjs [id...]      no ids: all of them (several minutes; a hung suite waits for its timeout)
//   node tools/mutate.mjs --named      only the ones that name their expected test (`verify guards`, nightly)
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const unit = "node tools/verify.mjs unit";
const fill = "node tools/verify.mjs fill";
const preview = "node dev/preview/build.mjs && node dev/preview/shot.mjs";
const M = [
  // Local storage and request gates. The nightly check requires the named regression to fail.
  ["storage-pin", "src/background/account.ts", "if (pinOnly && (await getSettings()).limitSignInStorage)", "if (false)", unit, "limited sign-in storage"],
  ["storage-token", "src/background/account-core.ts", "if (t.TwoFactorToken && !(await getSettings()).limitSignInStorage)", "if (t.TwoFactorToken)", unit, "limited sign-in storage"],
  ["storage-forget", "src/background/store.ts", "const forget = next.limitSignInStorage && !current.limitSignInStorage;", "const forget = false;", unit, "limited sign-in storage"],
  ["queued-lock", "src/background/reply.ts", "if (read) assertEpoch(epoch);\n      const data", "const data", unit, "a lock cancels queued reads"],
  ["reply-lock", "src/background/reply.ts", "if (read) assertEpoch(epoch);\n      result", "result", unit, "a lock suppresses delayed read replies"],
  ["item-confirm", "src/background/vault.ts", "  await requireReprompt(id);\n  return coreCall({ op, id }", "  return coreCall({ op, id }", unit, "item and TOTP reads stop at the summary"],
  ["offscreen-sender", "src/offscreen/offscreen.ts", "sender.url !== SW_URL || sender.tab", "sender.tab", unit, "offscreen accepts only the background worker"],
  // 7a guardKdf
  ["kdf-floorMin", "src/background/account-core.ts", "if (tooWeak(kdf))", "if (false && tooWeak(kdf))", unit],
  ["kdf-downgrade", "src/background/account-core.ts", "if (kdfDowngrade(kdf, floors[key]))", "if (false && kdfDowngrade(kdf, floors[key]))", unit],
  ["kdf-noPersist", "src/background/account-core.ts", 'await setLocal("kdfFloors",', 'if (false) await setLocal("kdfFloors",', unit],
  ["kdf-tokenUnguarded", "src/background/account-core.ts", "const accountKdf = await guardKdf(ctx.base, ctx.email, kdfFromToken(t, ctx.kdf));", "const accountKdf = kdfFromToken(t, ctx.kdf);", unit],
  ["kdf-ssoUnguarded", "src/background/account-extra.ts", "const kdf = await guardKdf(base, email, kdfFromToken(t, await prelogin(base, email)));", "const kdf = kdfFromToken(t, await prelogin(base, email));", unit],
  ["kdf-pbkdf2Min", "src/background/kdf.ts", "export const PBKDF2_MIN = 600_000;", "export const PBKDF2_MIN = 5000;", unit],
  ["kdf-reverifyMin", "src/background/account-core.ts", '  if (tooWeak(account.kdf)) throw new UserError("badServer"', '  if (false) throw new UserError("badServer"', unit],
  // 4 guardClicks + frame secrets
  ["clicks-300to0", "src/ui/dom.ts", "Date.now() - since >= 300", "Date.now() - since >= 0", unit],
  ["clicks-ignoreVisible", "src/ui/dom.ts", ".isVisible ? since || Date.now() : 0", ".isVisible || true ? since || Date.now() : 0", unit],
  ["clicks-moveNoReset", "src/ui/dom.ts", "if (since) since = Date.now();", "", unit],
  ["frame-nonce", "src/background/inline.ts", "if (req.nonce !== ctx.nonce) throw", "if (false) throw", unit],
  ["frame-barToken", "src/background/save-bar.ts", "if (!p.token || req.token !== p.token) throw", "if (false) throw", unit],
  // 8b epochs
  ["epoch-assertNoop", "src/background/lock.ts", "if (e !== epoch) throw", "if (false) throw", unit],
  ["epoch-checkNoop", "src/background/account-core.ts", "if (lockEpoch() === epoch) return write?.();", "if (true) return write?.();", unit],
  ["epoch-ownerNoop", "src/background/lock.ts", "if (taken.some((o) => o !== owner)) throw", "if (false) throw", unit],
  ["epoch-engineGuard", "src/background/engine.ts", "      const guard = () => assertEpoch(req.epoch);", "      const guard = () => undefined;", unit],
  ["epoch-reprompt", "src/background/account-core.ts", "  await verifyMasterPassword(password);\n  assertEpoch(epoch);", "  await verifyMasterPassword(password);", unit],
  ["epoch-afterUnlock", "src/background/account-core.ts", "await checkEpoch(epoch, () => updateSession({ unlocked: true }));", "await updateSession({ unlocked: true });", unit],
  ["epoch-saveBar", "src/background/save-bar.ts", '  if (epoch !== lockEpoch()) return;\n  await setTabState("save", tabId, { ...p, token });', '  await setTabState("save", tabId, { ...p, token });', unit],
  ["epoch-loginSubmitted", "src/background/save-bar.ts", '  if (outcome === "ignore" || epoch !== lockEpoch()) return;\n  await setTabState("save", tabId, outcome);', '  if (outcome === "ignore") return;\n  await setTabState("save", tabId, outcome);', unit],
  // 3 guided password change: which page gets the current password
  ["change-httpDowngrade", "src/background/change-password.ts", '  if (pending.https && url.protocol !== "https:") return undefined;\n', "", unit],
  ["change-anyHost", "src/background/change-password.ts", "return sameHost(url.hostname, pending.host) || sameHost(url.hostname, pending.landed ?? \"\") ? pending : undefined;", "return sameSite(url.hostname, pending.host) ? pending : undefined;", unit],
  ["change-noExpiry", "src/background/change-password.ts", "if (Date.now() - pending.at > WINDOW_MS) {", "if (false) {", unit],
  // 8b popup: a screen change still waiting for its view-transition frame never lands after a lock
  ["render-staleSwap", "src/ui/popup.ts", "    if (seq !== renderSeq) return;\n", "", preview],
  ["epoch-lockFirst", "src/background/lock.ts", "  const mine = ++epoch;\n  revokeReprompts();", "  revokeReprompts();\n  await Promise.resolve();\n  const mine = ++epoch;", unit],
  // 1 sender
  ["sender-frameUrlFromTab", "src/background/inline.ts", "const url = httpUrl(sender)?.href;", "const url = httpUrl(sender.tab)?.href;", unit],
  ["sender-passkeyAnyFrame", "src/background/passkey.ts", "if (info.frameId === 0 ? ancestors.length : ancestors.at(-1) !== info.topOrigin) return port.disconnect();", "if (false) return port.disconnect();", unit],
  // 2 parsers
  ["parse-unknownTag", "src/shared/validate.ts", "    if (!validator) throw new ValidationError(unknownMsg);", "    if (!validator) return v as Union;", unit],
  ["parse-credIds64", "src/shared/messages.ts", "const credIdList = bounded(64, capped(1024));", "const credIdList = arr(capped(1024));", unit],
  ["parse-challengeCap", "src/shared/messages.ts", "const challengeField = capped(64 * 1024);", "const challengeField = str;", unit],
  ["parse-pageString", "src/shared/messages.ts", "const pageString = opt(capped(MAX_PAGE_STRING));", "const pageString = opt(str);", unit],
  // 3 origin in page
  ["origin-collect", "src/autofill/page.ts", "if (location.origin !== req.origin || self.origin !== req.origin) return", "if (false) return", fill, "a frame on another origin is refused"],
  ["origin-execute", "src/autofill/executor/fill.ts", "if (location.origin !== req.origin || self.origin !== req.origin) return", "if (false) return", fill, "a write for another origin is refused"],
  // 10a, 10c keys and types from the server
  ["pins-device", "src/background/account-pins.ts", "proven || (now.key && now.key === pin.key)", "true", unit, "log in with device: only with the keys a secret of the user's opened here before"],
  ["pins-version", "src/background/account-pins.ts", "if (now.version < pin.version) return", "if (false) return", unit, "an account seen as V2 is not opened as V1 again"],
  ["types-kept", "src/background/item-types.ts", "if (old !== undefined && !Object.is(typeOf(old), typeOf(c))) return [old];", "", unit, "a login the server sends again as a card"],
  // 11 checkRpId
  ["rp-noSuffix", "src/offscreen/fido2.ts", "|| (isPublicSuffix(id) && !isLoopback(id))", "", unit],
  ["rp-noSecure", "src/offscreen/fido2.ts", "if (!secure ||", "if (", unit],
  ["rp-noDot", "src/offscreen/fido2.ts", "host.endsWith(`.${id}`)", "host.endsWith(id)", unit],
  ["rp-noLabelled", "src/offscreen/fido2.ts", "|| !labelled ||", "||", unit],
  ["rp-assertUnchecked", "src/offscreen/passkeys.ts", "  await checkRp(rpId, origin, relatedOrigin);\n  const creds", "  const creds", unit],
  ["rp-createUnchecked", "src/offscreen/passkeys.ts", "  await checkRp(input.rpId, input.origin, input.relatedOrigin);\n", "", unit],
  // 8b per call site
  ["epoch-pickerStart", "src/background/picker.ts", "  assertEpoch(epoch);\n  await updateSession({ picker: { tabId, panel } });", "  await updateSession({ picker: { tabId, panel } });", unit],
  ["epoch-pickerFinish", "src/background/picker.ts", "if (epoch !== lockEpoch()) return; // a lock ended the picker meanwhile", "", unit],
  ["epoch-passkeySave", "src/background/passkey.ts", '  if (pending.get(p.id) !== p) throw new UserError("sessionExpired", msg("errTheSiteCancelledThePasskey"));\n  assertEpoch(epoch);', '  if (pending.get(p.id) !== p) throw new UserError("sessionExpired", msg("errTheSiteCancelledThePasskey"));', unit],
  ["epoch-vaultCommit", "src/background/vault.ts", "    assertEpoch(epoch);\n    return run(cache);", "    return run(cache);", unit],
  ["epoch-vaultLoad", "src/background/vault.ts", "}, () => assertEpoch(epoch));\n\n/** Changes", "}, () => undefined);\n\n/** Changes", unit],
  ["equiv-onlyFlag", "src/offscreen/vault.ts", "...(!direct ? { equivOnly: true as const } : {})", "...({})", unit, "a login matched only through an equivalent domain is flagged"],
  ["equiv-publicSuffix", "src/autofill/match.ts", "return base && !psl.isPublicSuffix(base) ? [base] : [];", "return base ? [base] : [];", unit, "equivalent domains match under Domain strategy only"],
  ["epoch-vaultPut", "src/background/vault.ts", "  assertEpoch(epoch);\n  guard?.();", "  guard?.();", unit],
  // 3 pure-TS autofill engine invariants
  ["autofill-fillableCustom", "src/autofill/plan.ts", "if (!isFillable(f) || NOT_CUSTOM_TYPES.has(f.type) || isSearchBox(f)) continue;", "if (NOT_CUSTOM_TYPES.has(f.type) || isSearchBox(f)) continue;", unit],
  ["autofill-safeRegexCap", "src/autofill/safe-regex.ts", "if (states.length >= MAX_STATES) throw new BadRegex", "if (false) throw new BadRegex", unit],
  ["autofill-pageLoadNewPass", "src/autofill/plan.ts", "return f !== undefined && sameLoginScope(f, loginField) && !newPasswords.has(id);", "return f !== undefined && sameLoginScope(f, loginField);", unit],
  ["autofill-submitNever", "src/autofill/plan.ts", "    if (RE_NEVER.test(text)) continue;", "", unit],
];

const named = process.argv[2] === "--named";
const only = named ? [] : process.argv.slice(2);
for (const name of only) {
  if (!M.some(([id]) => id === name)) throw new Error(`Unknown mutation: ${name}`);
}
for (const [id, file, from, to, cmd, expected] of M) {
  if (named ? !expected : only.length && !only.includes(id)) continue;
  const path = join(root, file);
  const orig = readFileSync(path, "utf8");
  const n = orig.split(from).length - 1;
  if (n !== 1) {
    process.exitCode = 1;
    console.log(`| ${id} | NOT APPLIED (${n} matches) |`);
    continue;
  }
  writeFileSync(path, orig.replace(from, to));
  let status = "SURVIVED";
  let failed = "";
  try {
    execSync(cmd, { cwd: root, stdio: "pipe", timeout: 240_000 });
  } catch (e) {
    status = "INCONCLUSIVE";
    const out = String(e.stdout) + String(e.stderr);
    if (cmd === preview) failed = out.match(/^lock during a screen change shows .+$/m)?.[0] ?? "";
    else if (cmd === fill) failed = out.match(/^✘ (.+)$/m)?.[1] ?? "";
    else {
      // Node prints "✖ name (1.2ms)"; Bun, which runs `node` on some machines, prints "(fail) name [1.2ms]".
      const names = [...out.matchAll(/^\s*(?:✖|not ok \d+ -|\(fail\)) (.+?)(?: \(\d.*| \[\d.*)?$/gm)].map((m) => m[1].trim());
      failed = [...new Set(names.filter((name) => name !== "failing tests:"))].slice(0, 3).join(" ; ");
    }
    const singleFailure = cmd !== unit || /(?:ℹ|#) fail 1\b|^\s*1 fail$/m.test(out);
    if (e.status === 1 && failed && (!expected || (failed.startsWith(expected) && singleFailure))) status = "KILLED";
    if (!failed) failed = out.split("\n").filter((l) => /error|Error/.test(l)).slice(0, 2).join(" / ");
  } finally {
    writeFileSync(path, orig);
  }
  if (status !== "KILLED") process.exitCode = 1;
  console.log(`| ${id} | ${file} | ${cmd} | ${status} | ${failed} |`);
}

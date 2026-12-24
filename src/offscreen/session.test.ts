// The worker's vault on the real crypto core: what a hostile server's answers can make a save encrypt, and to which key.
import "../shared/uint8-polyfill.ts"; // Node 24 in CI
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../../dist/wasm/core_wasm.js";
import { store } from "./store-state.ts";
import { getCipher, loadVault, prepareSave, prepareSend } from "./vault.ts";

core.initSync({ module: readFileSync(new URL("../../dist/wasm/core_wasm_bg.wasm", import.meta.url)) });
// A session without an account: a random user key, handed over as an approving device would.
const { publicKey } = JSON.parse(core.authRequestCreate("a@b.test")) as { publicKey: string };
const rsa = await crypto.subtle.importKey("spki", Buffer.from(publicKey, "base64"), { name: "RSA-OAEP", hash: "SHA-1" }, false, ["encrypt"]);
const wrapped = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsa, crypto.getRandomValues(new Uint8Array(64)));
core.authRequestUnlock(`4.${Buffer.from(wrapped).toString("base64")}`, undefined);

type Json = Record<string, unknown>;
const encrypted = (id: string, more: Json = {}): Json => ({
  ...(JSON.parse(core.encryptCipher(JSON.stringify({ type: 1, name: "Bank", login: { username: "ada", password: "pw", uris: [{ uri: "https://bank.test", match: null }] } }), false)) as Json), id, ...more,
});
const load = (ciphers: Json[], sends: Json[] = []) => loadVault({ ciphers, folders: [], sends, orgKeys: {}, collections: [], orgs: [] });

test("an item made without a key of its own gets one when it is edited, unless its attachments need the old one", () => {
  const attachments = [{ id: "f", fileName: encrypted("x").name }];
  load([encrypted("plain"), encrypted("files", { attachments })]);
  assert.equal(getCipher("plain").key, undefined);
  const saved = prepareSave(getCipher("plain"));
  assert.equal(typeof saved.key, "string");
  const back = JSON.parse(core.decryptCipher(JSON.stringify(saved))) as { login: { password: string; uris: Json[] } };
  assert.equal(back.login.password, "pw");
  assert.equal(back.login.uris[0]?.uri, "https://bank.test", "its address is bound to it now");
  assert.equal(prepareSave(getCipher("files")).key, undefined);
});

test("an item that moved to an organization behind an open editor is not saved", () => {
  load([encrypted("1")]);
  const opened = structuredClone(getCipher("1")); // what the popup got
  Object.assign(store.ciphers?.get("1") ?? {}, { organizationId: "org" });
  assert.throws(() => prepareSave({ ...opened, name: "typed since" }), /changed owner/);
});

test("a Send edit is refused when the server's copy has another key, and the known one stays", () => {
  const send = (text: string): Json => ({ ...(JSON.parse(core.encryptSend(JSON.stringify({ type: 0, name: "n", text: { text, hidden: false } }))) as Json), id: "s" });
  const [mine, planted] = [send("old"), send("planted")];
  load([], [mine]);
  const { urlKey } = store.sends.get("s") ?? {};
  assert.ok(urlKey);
  assert.throws(() => prepareSend({ id: "s", name: "new" }, planted), /another key/);
  assert.equal(store.sends.get("s")?.urlKey, urlKey);
  assert.equal(typeof prepareSend({ id: "s", name: "new" }, mine).name, "string");
});

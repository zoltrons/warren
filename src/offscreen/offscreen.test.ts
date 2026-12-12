import assert from "node:assert/strict";
import { test } from "node:test";
import { OFFSCREEN_TARGET } from "../shared/messages.ts";

test("offscreen accepts only the background worker and the correct envelope", async () => {
  type Sender = { id: string; url: string; tab?: object };
  type Listener = (msg: unknown, sender: Sender, reply: (value: unknown) => void) => boolean;
  let receive: Listener | undefined;
  const getURL = (path: string) => "chrome-extension://warren/" + path;
  Object.assign(globalThis, {
    trustedTypes: { createPolicy: (_name: string, policy: unknown) => policy },
    chrome: { runtime: { id: "warren", getURL, onMessage: { addListener: (fn: Listener) => { receive = fn; } } } },
  });
  await import("./offscreen.ts");
  assert.ok(receive);
  const worker = { id: "warren", url: getURL("background.js") };
  const envelope = { target: OFFSCREEN_TARGET, req: { op: "vaultLoaded" } };
  const replies: unknown[] = [];
  const reply = (value: unknown) => replies.push(value);
  receive(envelope, { ...worker, id: "other" }, reply);
  receive(envelope, { ...worker, url: getURL("popup.html") }, reply);
  receive(envelope, { ...worker, tab: {} }, reply);
  receive({ ...envelope, target: "other" }, worker, reply);
  assert.deepEqual(replies, []);
  receive(envelope, worker, reply);
  assert.deepEqual(replies, [{ ok: true, value: false }]);
});

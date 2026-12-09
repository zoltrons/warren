// Offscreen document: owns the dedicated crypto worker and relays requests from the service worker only.
import { clipboardDigest } from "../shared/digest.ts";
import { type CoreRequest, type CoreResult, OFFSCREEN_TARGET, parseCoreRequest } from "../shared/messages.ts";

// Trusted Types (manifest CSP): the worker is the only script URL our pages build, and it must stay in the extension.
declare const trustedTypes: {
  createPolicy(name: string, rules: { createScriptURL(url: string): string }): { createScriptURL(url: string): string };
};
const scriptUrls = trustedTypes.createPolicy("warren", {
  createScriptURL: (url: string) => {
    if (new URL(url).origin !== location.origin) throw new TypeError("script URL outside the extension");
    return url;
  },
});

let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, (r: CoreResult) => void>();

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(scriptUrls.createScriptURL(new URL("worker.js", import.meta.url).href), { type: "module", name: "warren-core" });
  worker.addEventListener("message", (ev: MessageEvent<{ id: number; result: CoreResult }>) => {
    pending.get(ev.data.id)?.(ev.data.result);
    pending.delete(ev.data.id);
  });
  worker.addEventListener("error", (ev) => {
    for (const reply of pending.values()) reply({ ok: false, error: `worker error: ${ev.message || "load failed"}` });
    pending.clear();
    worker?.terminate();
    worker = undefined;
  });
  return worker;
}

function callWorker(req: CoreRequest): Promise<CoreResult> {
  const id = ++nextId;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker.postMessage takes no targetOrigin
    getWorker().postMessage({ id, req });
  });
}

function terminateWorker(): void {
  // Locking tears the worker down immediately (even mid-Argon2id); the WASM memory goes with it.
  worker?.terminate();
  worker = undefined;
  for (const r of pending.values()) r({ ok: false, error: "locked" });
  pending.clear();
}

const SW_URL = chrome.runtime.getURL("background.js");

function extractReq(msg: unknown): { target?: unknown; req?: unknown } | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  return msg;
}

function handleLocal(req: CoreRequest, reply: (r: CoreResult) => void): boolean | undefined {
  if (req.op === "lock") {
    terminateWorker();
    reply({ ok: true, value: true });
    return false;
  }
  if (req.op === "vaultLoaded" && !worker) {
    reply({ ok: true, value: false });
    return false;
  }
  if (req.op === "readClipboard") {
    reply({ ok: true, value: readClipboard() ?? "" });
    return false;
  }
  if (req.op !== "writeClipboard" && req.op !== "clearClipboard") return undefined;
  const p = req.op === "writeClipboard" ? writeClipboard(req.text) : clearClipboard(req.hash);
  void p.then(
    (ok) => reply({ ok: true, value: ok }),
    (e: unknown) => reply({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  );
  return true;
}

chrome.runtime.onMessage.addListener((msg: unknown, sender, reply: (r: CoreResult) => void) => {
  if (sender.id !== chrome.runtime.id || sender.url !== SW_URL || sender.tab) return false;
  const envelope = extractReq(msg);
  if (envelope?.target !== OFFSCREEN_TARGET) return false;
  let req: CoreRequest;
  try {
    req = parseCoreRequest(envelope.req);
  } catch (e) {
    reply({ ok: false, error: String(e) });
    return false;
  }
  const local = handleLocal(req, reply);
  if (local !== undefined) return local;
  void callWorker(req).then(reply);
  return true;
});

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Offscreen documents lack focus; fall back to synthetic copy.
  }
  const onCopy = (e: ClipboardEvent) => {
    e.clipboardData?.setData("text/plain", text);
    e.preventDefault();
  };
  document.addEventListener("copy", onCopy);
  try {
    return document.execCommand("copy");
  } finally {
    document.removeEventListener("copy", onCopy);
  }
}

function readClipboard(): string | undefined {
  const box = document.body.appendChild(document.createElement("textarea"));
  try {
    box.focus();
    return document.execCommand("paste") ? box.value : undefined;
  } finally {
    box.remove();
  }
}

async function clearClipboard(hash?: string): Promise<boolean> {
  const now = hash === undefined ? undefined : readClipboard();
  if (now !== undefined && (await clipboardDigest(now)) !== hash) return false;
  return writeClipboard("");
}

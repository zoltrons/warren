import assert from "node:assert/strict";
import { test } from "node:test";
import { clearFavicons, isPublicIconHost, loadFavicon, toneOf } from "./favicon.ts";

/** 16x16 icon: `n` pixels of `rgb`, the rest transparent (or `fill` when given). */
function icon(n: number, rgb: [number, number, number], fill?: [number, number, number]): Uint8ClampedArray {
  const px = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 256; i++) {
    const c = i < n ? rgb : fill;
    if (c) px.set([...c, 255], i * 4);
  }
  return px;
}

test("favicon tone", () => {
  assert.equal(toneOf(icon(120, [20, 20, 20])), "tone-dark"); // black logo on transparent
  assert.equal(toneOf(icon(120, [250, 250, 250])), "tone-light"); // white logo on transparent
  assert.equal(toneOf(icon(120, [66, 133, 244])), ""); // colourful logo
  assert.equal(toneOf(icon(120, [0, 0, 0], [255, 255, 255])), ""); // opaque square brings its own backdrop
  assert.equal(toneOf(icon(0, [0, 0, 0])), ""); // empty
});

test("isPublicIconHost filters local, private, hidden-service hosts and IP literals", () => {
  for (const host of ["github.com", "musicbrainz.org", "kariyer.garantibbva.com.tr", "example.com."]) {
    assert.equal(isPublicIconHost(host), true, host);
  }
  for (const host of [
    "pi.local", "dietpi.local", "localhost", "app.localhost", "box.localdomain",
    "nas.lan", "svc.internal", "app.intranet", "my.home", "ad.corp", "db.private",
    "printer.home.arpa", "hidden.onion", "node.i2p", "app.test", "bad.invalid", "site.example",
    "router", "192.168.50.1", "130.61.48.33", "[::1]", "",
  ]) {
    assert.equal(isPublicIconHost(host), false, host);
  }
});

test("clearFavicons settles queued waiters to null without leaking slots", async () => {
  const prevFetch = globalThis.fetch;
  const releases: (() => void)[] = [];
  globalThis.fetch = (() => new Promise<Response>((resolve) => releases.push(() => resolve(new Response(null, { status: 404 }))))) as typeof fetch;
  try {
    // 8 concurrent calls: 6 enter fetch, 2 wait in waitQueue.
    const loads = Array.from({ length: 8 }, (_, i) => loadFavicon(`https://vault.test/icons/site${i}.example/icon.png`));
    clearFavicons();
    for (const r of releases) r();
    const results = await Promise.all(loads);
    assert.deepEqual(results, Array(8).fill(null));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

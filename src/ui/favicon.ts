// Website icons from the server's icon service, fetched once per popup and checked for tone: a near-black logo
// (GitHub) vanishes on a dark theme and a near-white one on a light theme, so those get a contrasting plate.

type Tone = "" | "tone-dark" | "tone-light";
export interface Favicon {
  url: string;
  tone: Tone;
}

/**
 * Tone of RGBA pixels: only see-through icons need a plate (an opaque square brings its own background),
 * and only when what is drawn is almost all dark or almost all light.
 */
export function toneOf(px: Uint8ClampedArray): Tone {
  let drawn = 0;
  let sum = 0;
  for (let i = 0; i + 3 < px.length; i += 4) {
    if ((px[i + 3] ?? 0) < 128) continue;
    drawn++;
    sum += (0.2126 * (px[i] ?? 0) + 0.7152 * (px[i + 1] ?? 0) + 0.0722 * (px[i + 2] ?? 0)) / 255;
  }
  if (!drawn || drawn > 0.9 * (px.length / 4)) return "";
  const avg = sum / drawn;
  if (avg < 0.25) return "tone-dark";
  return avg > 0.8 ? "tone-light" : "";
}

const done = new Map<string, Favicon | null>();
const pending = new Map<string, Promise<Favicon | null>>();
let toneCtx: OffscreenCanvasRenderingContext2D | null | undefined;
let generation = 0;

// Cap simultaneous favicon fetches/decodes so fast scrolling through hundreds of rows never floods the main thread.
const MAX_CONCURRENT = 6;
let activeLoads = 0;
const waitQueue: (() => void)[] = [];

function acquireSlot(): Promise<void> {
  if (activeLoads < MAX_CONCURRENT) {
    activeLoads++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waitQueue.push(resolve));
}

function releaseSlot(gen: number): void {
  if (gen !== generation) return;
  const next = waitQueue.shift();
  if (next) next();
  else activeLoads = Math.max(0, activeLoads - 1);
}

async function detectTone(blob: Blob): Promise<Tone> {
  try {
    const bmp = await createImageBitmap(blob, { resizeWidth: 16, resizeHeight: 16 });
    try {
      // One reused CPU-backed OffscreenCanvas avoids allocating a canvas per icon and avoids GPU readbacks.
      toneCtx ??= new OffscreenCanvas(16, 16).getContext("2d", { willReadFrequently: true });
      if (!toneCtx) return "";
      toneCtx.clearRect(0, 0, 16, 16);
      toneCtx.drawImage(bmp, 0, 0);
      return toneOf(toneCtx.getImageData(0, 0, 16, 16).data);
    } finally {
      bmp.close();
    }
  } catch {
    /* undecodable here (e.g. some .ico): shown as is, without a plate */
    return "";
  }
}

async function fetchFavicon(src: string, gen: number): Promise<Favicon | null> {
  await acquireSlot();
  try {
    if (gen !== generation) return null;
    // Redirects followed: the server admin's ICON_SERVICE choice (google, duckduckgo…) is applied as configured.
    // A hung request would hold one of the MAX_CONCURRENT slots and starve every icon behind it.
    const r = await fetch(src, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000) });
    if (!r.ok || !r.headers.get("content-type")?.startsWith("image/")) return null;
    const blob = await r.blob();
    if (gen !== generation) return null;
    const tone = await detectTone(blob);
    if (gen !== generation) return null;
    return { url: URL.createObjectURL(blob), tone };
  } catch {
    return null;
  } finally {
    releaseSlot(gen);
  }
}

/** Settled result for `src` (null: no icon), or undefined while it is still loading. */
export const cachedFavicon = (src: string): Favicon | null | undefined => done.get(src);

export function loadFavicon(src: string): Promise<Favicon | null> {
  let p = pending.get(src);
  if (!p) {
    const gen = generation;
    p = fetchFavicon(src, gen).then((f) => {
      if (gen === generation) done.set(src, f);
      else if (f) URL.revokeObjectURL(f.url);
      return f;
    });
    pending.set(src, p);
  }
  return p;
}

/** Public domain hostname eligible for website icons: skips IPs, localhost, single-label, local and hidden-service suffixes. */
export function isPublicIconHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/\.$/, "");
  if (!clean || !clean.includes(".") || clean.startsWith("[") || /^\d+(\.\d+){3}$/.test(clean)) return false;
  return !/\.(local|localhost|localdomain|internal|intranet|lan|home|corp|private|arpa|onion|i2p|test|invalid|example)$/.test(clean);
}

/** Revokes every cached blob URL and drops cached icons (called on lock/logout so no site icons linger in memory). */
export function clearFavicons(): void {
  generation++;
  for (const f of done.values()) if (f) URL.revokeObjectURL(f.url);
  done.clear();
  pending.clear();
  // Resolve queued waiters so their promises settle cleanly to null on the generation check instead of hanging.
  for (const wake of waitQueue.splice(0)) wake();
  activeLoads = 0;
}

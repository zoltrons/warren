// Minimal QR Code encoder: byte mode, error correction level M, versions 1-10 (up to 213 bytes).
// Enough for URLs and authenticator keys; the layout follows ISO/IEC 18004 (same algorithm as Nayuki's generator).

const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
export const MAX_QR_BYTES = 213;

const bit = (x: number, i: number): boolean => ((x >>> i) & 1) !== 0;

function rawCodewords(ver: number): number {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const a = Math.floor(ver / 7) + 2;
    n -= (25 * a - 10) * a - 55;
    if (ver >= 7) n -= 36;
  }
  return Math.floor(n / 8);
}

const dataCodewords = (ver: number): number => rawCodewords(ver) - (ECC_PER_BLOCK[ver] ?? 0) * (BLOCKS[ver] ?? 0);

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) z = (z << 1) ^ ((z >>> 7) * 0x11d) ^ (((y >>> i) & 1) * x);
  return z & 0xff;
}

export function reedSolomon(data: number[], degree: number): number[] {
  const divisor = Array.from({ length: degree }, () => 0);
  divisor[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      const scaled = gfMul(divisor[j] ?? 0, root);
      divisor[j] = j + 1 < degree ? scaled ^ (divisor[j + 1] ?? 0) : scaled;
    }
    root = gfMul(root, 2);
  }
  const rem = Array.from({ length: degree }, () => 0);
  for (const b of data) {
    const factor = b ^ (rem.shift() ?? 0);
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] = (rem[i] ?? 0) ^ gfMul(divisor[i] ?? 0, factor);
  }
  return rem;
}

/** Data codewords for `bytes`: mode, length, payload, terminator and the 0xEC/0x11 padding. */
function encodeData(bytes: Uint8Array, ver: number): number[] {
  const bits: number[] = [];
  const put = (v: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = dataCodewords(ver) * 8;
  put(0, Math.min(4, cap - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; out.length < dataCodewords(ver); pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

function interleave(blocks: number[][], short: number, shortDataLen: number): number[] {
  const maxLen = blocks[0]?.length ?? 0;
  const out: number[] = [];
  for (let i = 0; i < maxLen; i++) {
    for (let j = 0; j < blocks.length; j++) {
      if (i !== shortDataLen || j >= short) out.push(blocks[j]?.[i] ?? 0);
    }
  }
  return out;
}

/** Splits into blocks, appends each block's error correction and interleaves them. */
function addEcc(data: number[], ver: number): number[] {
  const n = BLOCKS[ver] ?? 0;
  const ecc = ECC_PER_BLOCK[ver] ?? 0;
  const raw = rawCodewords(ver);
  const short = n - (raw % n);
  const shortDataLen = Math.floor(raw / n) - ecc;
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < n; i++) {
    const dat = data.slice(k, k + shortDataLen + (i < short ? 0 : 1));
    k += dat.length;
    const e = reedSolomon(dat, ecc);
    if (i < short) dat.push(0); // placeholder so that all blocks line up
    blocks.push(dat.concat(e));
  }
  return interleave(blocks, short, shortDataLen);
}

function alignPositions(ver: number): number[] {
  if (ver === 1) return [];
  const count = Math.floor(ver / 7) + 2;
  const step = Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2;
  const pos = [6];
  for (let p = ver * 4 + 17 - 7; pos.length < count; p -= step) pos.splice(1, 0, p);
  return pos;
}

function formatBits(mask: number): number {
  const data = (0 << 3) | mask; // level M = 0
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const FINDER_PAT = [true, false, true, true, true, false, true];
const cell = (m: readonly boolean[][], x: number, y: number): boolean => m[y]?.[x] ?? false;

function linePenalty(size: number, get: (i: number) => boolean): number {
  let score = 0;
  let run = 1;
  for (let i = 1; i <= size; i++) {
    if (i < size && get(i) === get(i - 1)) {
      run++;
    } else {
      if (run >= 5) score += run - 2;
      run = 1;
    }
  }
  for (let i = 0; i <= size - 7; i++) {
    if (FINDER_PAT.every((v, k) => get(i + k) === v)) score += 40;
  }
  return score;
}

function boxPenalty(m: boolean[][]): number {
  let score = 0;
  for (let y = 0; y < m.length - 1; y++) {
    for (let x = 0; x < m.length - 1; x++) {
      const c = cell(m, x, y);
      if (c === cell(m, x + 1, y) && c === cell(m, x, y + 1) && c === cell(m, x + 1, y + 1)) score += 3;
    }
  }
  return score;
}

function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = boxPenalty(m);
  for (let a = 0; a < size; a++) {
    score += linePenalty(size, (b) => cell(m, b, a));
    score += linePenalty(size, (b) => cell(m, a, b));
  }
  const dark = m.flat().filter(Boolean).length;
  return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
}

interface QrGrid {
  size: number;
  mods: boolean[][];
  fn: boolean[][];
  set: (x: number, y: number, dark: boolean) => void;
}

function createGrid(size: number): QrGrid {
  const mods = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  const fn = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  const set = (x: number, y: number, dark: boolean) => {
    const modRow = mods[y];
    const fnRow = fn[y];
    if (!modRow || !fnRow || x < 0 || x >= size) return;
    modRow[x] = dark;
    fnRow[x] = true;
  };
  return { size, mods, fn, set };
}

function drawFormat(g: QrGrid, mask: number): void {
  const bits = formatBits(mask);
  for (let i = 0; i <= 5; i++) g.set(8, i, bit(bits, i));
  g.set(8, 7, bit(bits, 6));
  g.set(8, 8, bit(bits, 7));
  g.set(7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i++) g.set(14 - i, 8, bit(bits, i));
  for (let i = 0; i < 8; i++) g.set(g.size - 1 - i, 8, bit(bits, i));
  for (let i = 8; i < 15; i++) g.set(8, g.size - 15 + i, bit(bits, i));
  g.set(8, g.size - 8, true);
}

function drawFinder(g: QrGrid, cx: number, cy: number): void {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      g.set(cx + dx, cy + dy, d !== 2 && d !== 4);
    }
  }
}

function drawAlignment(g: QrGrid, ver: number): void {
  const pos = alignPositions(ver);
  const last = pos.length - 1;
  pos.forEach((px, i) =>
    pos.forEach((py, j) => {
      if ((i === 0 && (j === 0 || j === last)) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) g.set(px + dx, py + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }),
  );
}

function drawVersion(g: QrGrid, ver: number): void {
  if (ver < 7) return;
  let rem = ver;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  const bits = (ver << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const a = g.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    g.set(a, b, bit(bits, i));
    g.set(b, a, bit(bits, i));
  }
}

function placeData(g: QrGrid, codewords: number[]): void {
  let k = 0;
  const totalBits = codewords.length * 8;
  const place = (x: number, y: number) => {
    const row = g.mods[y];
    if (!row || cell(g.fn, x, y) || k >= totalBits) return;
    row[x] = bit(codewords[k >>> 3] ?? 0, 7 - (k & 7));
    k++;
  };
  for (let right = g.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < g.size; vert++) {
      const y = upward ? g.size - 1 - vert : vert;
      place(right, y);
      place(right - 1, y);
    }
  }
}

function applyMask(g: QrGrid, mask: number): boolean[][] {
  const fn = MASKS[mask];
  return g.mods.map((row, y) => row.map((v, x) => (cell(g.fn, x, y) || !fn ? v : v !== fn(x, y))));
}

/** The QR matrix for `text` (true = dark). Throws when it does not fit version 10-M. */
export function qrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  let ver = 1;
  while (ver <= 10 && 4 + (ver < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(ver) * 8) ver++;
  if (ver > 10) throw new Error("too long for a QR code");
  const g = createGrid(ver * 4 + 17);
  for (let i = 0; i < g.size; i++) {
    g.set(6, i, i % 2 === 0);
    g.set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [g.size - 4, 3], [3, g.size - 4]] as const) drawFinder(g, cx, cy);
  drawAlignment(g, ver);
  drawFormat(g, 0); // reserve the area before placing data
  drawVersion(g, ver);
  placeData(g, addEcc(encodeData(bytes, ver), ver));
  // choose the mask with the lowest penalty
  let best = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const p = penalty(applyMask(g, mask));
    if (p < bestScore) [best, bestScore] = [mask, p];
  }
  applyMask(g, best).forEach((row, y) => (g.mods[y] = row)); // function modules are untouched by the mask
  drawFormat(g, best);
  return g.mods;
}

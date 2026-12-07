// SignalR MessagePack hub protocol: the subset Vaultwarden's /notifications/hub speaks
// (vaultwarden src/api/notifications.rs). Server -> client only; we send the handshake and pings.
import { asObject } from "../shared/validate.ts";

export const HANDSHAKE = '{"protocol":"messagepack","version":1}\x1e';
/** A length-prefixed SignalR ping ([6]). Vaultwarden echoes it, so traffic flows both ways. */
export const PING = new Uint8Array([0x02, 0x91, 0x06]);

/** Vaultwarden UpdateType values we act on. 0-14 except 11 change the vault, settings or sends. */
export const HUB = { LogOut: 11, AuthRequest: 15, AuthRequestResponse: 16 } as const;

export interface HubUpdate {
  type: number;
  /** Device that caused it (absent for some). */
  contextId?: string;
  /** Payload.Id: the cipher, folder, send or auth request. */
  id?: string;
}

/** Each message is prefixed with its length as a 7-bit varint (at most 5 bytes). */
function readVarint(buf: Uint8Array, start: number): [len: number, next: number] {
  let at = start;
  let len = 0;
  for (let shift = 0; ; shift += 7) {
    const b = buf[at++];
    if (b === undefined || shift > 28) throw new Error("bad frame length");
    len += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return [len, at];
  }
}

function toHubUpdate(msg: unknown): HubUpdate | undefined {
  // [1 = Invocation, headers, invocationId, target, [ { ContextId, Type, Payload } ]]
  if (!Array.isArray(msg) || msg[0] !== 1 || msg[3] !== "ReceiveMessage") return undefined;
  const arg = Array.isArray(msg[4]) ? asObject(msg[4][0]) : undefined;
  if (!arg || typeof arg.Type !== "number") return undefined;
  const payload = asObject(arg.Payload);
  return {
    type: arg.Type,
    ...(typeof arg.ContextId === "string" ? { contextId: arg.ContextId } : {}),
    ...(typeof payload?.Id === "string" ? { id: payload.Id } : {}),
  };
}

/** The `ReceiveMessage` invocations in one binary WebSocket message. Throws on malformed data. */
export function parseHubMessages(buf: Uint8Array): HubUpdate[] {
  const out: HubUpdate[] = [];
  // Vaultwarden sends the handshake answer `{}\x1e` as a binary frame too.
  let at = buf[0] === 0x7b ? buf.indexOf(0x1e) + 1 || buf.length : 0;
  while (at < buf.length) {
    const [len, bodyStart] = readVarint(buf, at);
    const end = bodyStart + len;
    if (end > buf.length) throw new Error("truncated frame");
    const update = toHubUpdate(decode(buf.subarray(bodyStart, end)));
    if (update) out.push(update);
    at = end;
  }
  return out;
}

class MsgPackReader {
  readonly view: DataView;
  private readonly b: Uint8Array;
  private at = 0;

  constructor(b: Uint8Array) {
    this.b = b;
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }

  take(n: number): number {
    if (this.at + n > this.b.length) throw new Error("truncated");
    this.at += n;
    return this.at - n;
  }

  u8 = (): number => this.view.getUint8(this.take(1));
  u16 = (): number => this.view.getUint16(this.take(2));
  u32 = (): number => this.view.getUint32(this.take(4));
  skip = (n: number): null => (this.take(n), null);
  text = (n: number): string => new TextDecoder().decode(this.b.subarray(this.take(n), this.at));

  // Every element takes at least a byte: a count beyond what is left is malformed (and never allocated).
  private count(n: number): number {
    if (n > this.b.length - this.at) throw new Error("truncated");
    return n;
  }

  list = (n: number, d: number): unknown[] => Array.from({ length: this.count(n) }, () => this.read(d + 1));

  map(n: number, d: number): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    Object.setPrototypeOf(o, null);
    for (let i = this.count(n); i > 0; i--) o[String(this.read(d + 1))] = this.read(d + 1);
    return o;
  }

  read(d: number): unknown {
    if (d > 32) throw new Error("too deep");
    const t = this.u8();
    if (t < 0x80) return t;
    if (t < 0x90) return this.map(t & 0x0f, d);
    if (t < 0xa0) return this.list(t & 0x0f, d);
    if (t < 0xc0) return this.text(t & 0x1f);
    if (t >= 0xe0) return t - 0x100;
    if (t >= 0xd4 && t <= 0xd8) return this.skip(1 + 2 ** (t - 0xd4));
    const fn = READERS[t];
    if (!fn) throw new Error("bad msgpack type");
    return fn(this, d);
  }
}

const READERS: Record<number, (r: MsgPackReader, d: number) => unknown> = {
  0xc0: () => null, 0xc2: () => false, 0xc3: () => true,
  0xc4: (r) => r.skip(r.u8()), 0xc5: (r) => r.skip(r.u16()), 0xc6: (r) => r.skip(r.u32()),
  0xc7: (r) => r.skip(r.u8() + 1), 0xc8: (r) => r.skip(r.u16() + 1), 0xc9: (r) => r.skip(r.u32() + 1),
  0xca: (r) => r.view.getFloat32(r.take(4)), 0xcb: (r) => r.view.getFloat64(r.take(8)),
  0xcc: (r) => r.u8(), 0xcd: (r) => r.u16(), 0xce: (r) => r.u32(), 0xcf: (r) => Number(r.view.getBigUint64(r.take(8))),
  0xd0: (r) => r.view.getInt8(r.take(1)), 0xd1: (r) => r.view.getInt16(r.take(2)),
  0xd2: (r) => r.view.getInt32(r.take(4)), 0xd3: (r) => Number(r.view.getBigInt64(r.take(8))),
  0xd9: (r) => r.text(r.u8()), 0xda: (r) => r.text(r.u16()), 0xdb: (r) => r.text(r.u32()),
  0xdc: (r, d) => r.list(r.u16(), d), 0xdd: (r, d) => r.list(r.u32(), d),
  0xde: (r, d) => r.map(r.u16(), d), 0xdf: (r, d) => r.map(r.u32(), d),
};

/** MessagePack to plain values. Binary and extension values (dates) come back as null. */
export const decode = (b: Uint8Array): unknown => new MsgPackReader(b).read(0);

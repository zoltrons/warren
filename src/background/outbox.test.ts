import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, NetworkError } from "../transport/http.ts";
import { canQueue, enqueue, localCopy, replay, unreachable, withOutbox, type QueuedSave } from "./outbox.ts";

test("only an unreachable server queues a save, and only a personal item without collections", () => {
  assert.equal(unreachable(new NetworkError("offline")), true);
  assert.equal(unreachable(new ApiError(502, null, "bad gateway")), true);
  assert.equal(unreachable(new ApiError(400, null, "out of date")), false);
  assert.equal(unreachable(new Error("x")), false);
  assert.equal(canQueue({ name: "2.a" }), true);
  assert.equal(canQueue({ name: "2.a", organizationId: "org" }), false);
  assert.equal(canQueue({ name: "2.a" }, ["col"]), false);
});

test("a later save of a waiting item replaces it, and a new item stays a create under its made-up id", () => {
  const first = enqueue([], { name: "2.new" }, 1);
  assert.equal(first.entry.create, true);
  const again = enqueue(first.outbox, { id: first.entry.id, name: "2.newer", lastKnownRevisionDate: null }, 2);
  assert.deepEqual(again.outbox.map((q) => [q.id, q.create, q.enc.name]), [[first.entry.id, true, "2.newer"]]);
  const edit = enqueue(again.outbox, { id: "srv", name: "2.e" }, 3);
  assert.deepEqual(edit.outbox.map((q) => [q.id, q.create]), [[first.entry.id, true], ["srv", false]]);
});

test("the vault shows the waiting save over the stored copy and keeps the server's revision", () => {
  const stored = { Id: "srv", Name: "2.old", RevisionDate: "2026-01-01T00:00:00Z", Edit: true, Attachments: [{ id: "a" }] };
  const q: QueuedSave = { id: "srv", create: false, enc: { id: "srv", name: "2.new", lastKnownRevisionDate: "2026-01-01T00:00:00Z" }, at: 5 };
  const shown = localCopy(q, stored);
  assert.equal(shown.name, "2.new");
  assert.equal(shown.revisionDate, "2026-01-01T00:00:00Z");
  assert.deepEqual(shown.attachments, [{ id: "a" }]);
  assert.equal("lastKnownRevisionDate" in shown, false);
  const created: QueuedSave = { id: "tmp", create: true, enc: { name: "2.c" }, at: 0 };
  const list = withOutbox([stored, { id: "other" }], [q, created]);
  assert.deepEqual(list.map((c) => (c as { id: string }).id), ["srv", "other", "tmp"]);
  assert.equal((list[2] as { edit: boolean }).edit, true);
});

test("replay: sends what the server lacks, keeps a stale edit as a copy, stops while offline", async () => {
  const q = (id: string, create: boolean, name: string): QueuedSave => ({ id, create, enc: { id, name, lastKnownRevisionDate: "r" }, at: 1 });
  const sent: Record<string, unknown>[] = [];
  const server = [{ id: "landed", name: "2.already" }];
  const answer = (enc: Record<string, unknown>) => {
    sent.push(enc);
    if (enc.id === "stale") return Promise.reject(new ApiError(400, null, "The client copy of this cipher is out of date. Resync the client and try again."));
    if (enc.name === "2.refused") return Promise.reject(new ApiError(400, null, "bad field"));
    if (enc.name === "2.offline") return Promise.reject(new NetworkError("down"));
    return Promise.resolve({ id: enc.id ?? "new-id" });
  };
  const outbox = [q("landed", false, "2.already"), q("tmp", true, "2.created"), q("stale", false, "2.mine"), q("bad", false, "2.refused"), q("off", false, "2.offline"), q("later", false, "2.later")];
  const r = await replay(outbox, server, answer);
  assert.deepEqual(r.done.map((x) => x.id), ["landed", "tmp", "stale"]);
  assert.deepEqual(r.copies, ["new-id"]);
  // The create and the copy go without an id or a revision; the first offline answer stops the rest.
  assert.deepEqual(sent.map((e) => [e.id, e.name, "lastKnownRevisionDate" in e]), [
    [undefined, "2.created", false], ["stale", "2.mine", true], [undefined, "2.mine", false], ["bad", "2.refused", true], ["off", "2.offline", true],
  ]);
});

test("a later edit of a waiting item keeps the first one's revision and remembers its name ciphertext", () => {
  const first = enqueue([], { id: "srv", name: "2.one", lastKnownRevisionDate: "r1" }, 1);
  // The shown copy now sits on another device's r2: the second edit would name r2 and overwrite it unseen.
  const second = enqueue(first.outbox, { id: "srv", name: "2.two", lastKnownRevisionDate: "r2" }, 2);
  assert.equal(second.entry.enc.lastKnownRevisionDate, "r1");
  assert.deepEqual(second.entry.names, ["2.one"]);
});

test("replay: an earlier attempt that landed is edited, not made twice; refusals and server errors are told apart", async () => {
  const sent: Record<string, unknown>[] = [];
  const create: QueuedSave = { id: "tmp", create: true, enc: { id: "tmp", name: "2.second" }, at: 1, names: ["2.first"] };
  const refused: QueuedSave = { id: "x", create: false, enc: { id: "x", name: "2.bad", lastKnownRevisionDate: "r" }, at: 2 };
  const later: QueuedSave = { id: "y", create: false, enc: { id: "y", name: "2.later", lastKnownRevisionDate: "r" }, at: 3 };
  const r = await replay([create, refused, later], [{ id: "srv-1", name: "2.first", revisionDate: "r5", archivedDate: "a1" }], (enc) => {
    sent.push(enc);
    if (enc.name === "2.bad") return Promise.reject(new ApiError(400, null, "invalid"));
    if (enc.name === "2.later") return Promise.reject(new ApiError(500, null, "boom"));
    return Promise.resolve({ ...enc });
  });
  // Archived on another device meanwhile (that does not re-encrypt the name): the edit keeps it archived.
  assert.deepEqual(sent[0], { id: "srv-1", name: "2.second", lastKnownRevisionDate: "r5", archivedDate: "a1" });
  assert.deepEqual(r.done.map((q) => q.id), ["tmp"]);
  assert.deepEqual(r.created.map((c) => [c.id, c.saved.id]), [["tmp", "srv-1"]]);
  assert.deepEqual(r.refused.map((q) => q.id), ["x"]);
  // A server error is not a refusal: "y" waits for the next sync.
  assert.equal(sent.length, 3);
});

test("replay: an expired token, a rate limit or a lock meanwhile keeps the save queued; only a server refusal drops it", async () => {
  const q = (id: string): QueuedSave => ({ id, create: false, enc: { id, name: `2.${id}`, lastKnownRevisionDate: "r" }, at: 1 });
  for (const e of [new ApiError(401, null, "expired"), new ApiError(429, null, "slow down"), new Error("The vault was locked meanwhile")]) {
    const r = await replay([q("a"), q("b")], [], () => Promise.reject(e));
    assert.deepEqual([r.done.length, r.refused.length], [0, 0], e.message);
  }
});


import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitingCount, badgeTick, resetBadge } from "./badge.mjs";
import { load, save } from "./rules.mjs";

const card = (column, labels = []) => ({ column, labels, history: [] });

test("the count is Review plus decision cards in Blocked, over every board", () => {
  const store = { boards: {
    a: { workspace: "w1", cards: { 1: card("review"), 2: card("doing"), 3: card("blocked", ["decision"]), 4: card("blocked"), 5: card("done"), 6: { ...card("done", ["decision"]), closed: { reason: "moot", by: "lead", at: "2026-12-12T00:00:00Z" } } } },
    b: { workspace: "w2", cards: { 1: card("review"), 2: card("ready") } },
  } };
  assert.equal(waitingCount(store), 3);
  assert.equal(waitingCount({ boards: {} }), 0);
  assert.equal(waitingCount(store, ["w2"]), 1, "a workspace the Board is off in does not count");
  assert.equal(waitingCount(store, []), 0);
});

test("a 204 answer (no body) is a success, so the count is sent once", async () => {
  const { createServer } = await import("node:http");
  let puts = 0;
  const srv = createServer((req, res) => { puts++; res.statusCode = 204; res.end(); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "board-badge-"));
  const env = { u: process.env.PICODE_URL, t: process.env.PICODE_EXT_TOKEN };
  process.env.PICODE_URL = "http://127.0.0.1:" + srv.address().port; process.env.PICODE_EXT_TOKEN = "t";
  try {
    const { hostCall } = await import("./process.mjs");
    resetBadge();
    await badgeTick(dir, hostCall);
    await badgeTick(dir, hostCall);
    assert.equal(puts, 1, "the second pass finds nothing changed");
  } finally {
    srv.close(); rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of [["PICODE_URL", env.u], ["PICODE_EXT_TOKEN", env.t]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("the count is sent when it changes, not on every pass", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-badge-"));
  try {
    resetBadge();
    const store = load(dir);
    store.boards = { a: { id: "a", name: "a", workspace: "w1", seq: 3, cards: {} } };
    save(dir, store);
    const sent = [];
    const call = async (path, o) => { sent.push([path, o.method, o.body.count]); };
    await badgeTick(dir, call);
    await badgeTick(dir, call);
    assert.deepEqual(sent, [["/api/ext/v1/badge", "PUT", 0]], "0 is sent once, to clear");
    const fail = async () => { throw new Error("403"); };
    resetBadge();
    await assert.rejects(badgeTick(dir, fail));
    await badgeTick(dir, call);
    assert.equal(sent.length, 2, "after a refusal the next pass sends again");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unlinked branches add to the badge and clearing them updates it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "board-badge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  resetBadge();
  const sent = [];
  const call = async (_path, { body }) => { sent.push(body.count); };
  await badgeTick(dir, call, [], Date.now(), 2);
  await badgeTick(dir, call, [], Date.now(), 2);
  await badgeTick(dir, call, [], Date.now(), 0);
  assert.deepEqual(sent, [2, 0]);
});

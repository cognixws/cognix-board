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
    a: { workspace: "w1", cards: { 1: card("review"), 2: card("doing"), 3: card("blocked", ["decision"]), 4: card("blocked"), 5: card("done") } },
    b: { workspace: "w2", cards: { 1: card("review"), 2: card("ready") } },
  } };
  assert.equal(waitingCount(store), 3);
  assert.equal(waitingCount({ boards: {} }), 0);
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

// Board rules and page endpoints: node --test examples/extensions/picode-board/rules.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { ops, load, save, COLUMNS } from "./rules.mjs";
import { createHandler } from "./process.mjs";

const NOW = "2026-10-29T12:00:00.000Z";
const who = { agent: "tester", wipLimit: 2, now: NOW };

function seed(over = {}) {
  return {
    boards: {
      main: {
        id: "main", name: "main", seq: 3, cards: {
          "001": { id: "001", title: "first", body: "", source: "github:o/r#1", labels: [], priority: "high",
            column: "ready", assignee: null, blockedBy: [], updatedAt: NOW, history: [] },
          "002": { id: "002", title: "second", body: "", source: null, labels: [], priority: "medium",
            column: "backlog", assignee: null, blockedBy: ["001"], updatedAt: NOW, history: [] },
          "003": { id: "003", title: "third", body: "", source: null, labels: [], priority: "low",
            column: "doing", assignee: { agent: "a1", since: NOW, leaseUntil: new Date(Date.now() + 45 * 60000).toISOString() }, blockedBy: [], updatedAt: NOW, history: [] },
        },
      },
    },
    ...over,
  };
}

test("claim refuses unknown, blocked, claimed and over-WIP", () => {
  const store = seed();
  assert.throws(() => ops.claim(store, { card: "999" }, who), /Unknown card 999/);
  assert.throws(() => ops.claim(store, { card: "002" }, who), /blocked/);
  assert.throws(() => ops.claim(store, { card: "003" }, who), /claimed by a1/);
  const store2 = seed();
  ops.claim(store2, { card: "001" }, who); // doing now holds 001 + 003 = the cap
  store2.boards.main.cards["002"].blockedBy = []; // the WIP refusal needs an unblocked card
  assert.throws(() => ops.claim(store2, { card: "002" }, { ...who }), /at its limit of 2/);
});

test("claim moves to doing with a bounded lease and records it", () => {
  const store = seed();
  const card = ops.claim(store, { card: "001", lease_min: 999 }, who);
  assert.equal(card.column, "doing");
  assert.equal(card.assignee.agent, "tester");
  const lease = Date.parse(card.assignee.leaseUntil) - Date.now();
  assert.ok(Math.abs(lease - 240 * 60000) < 5000, "lease clamped to the 240 m maximum"); // seconds of tolerance
  assert.equal(card.history.at(-1).event, "claimed for 240m");
});

test("release returns a card to ready", () => {
  const store = seed();
  const card = ops.release(store, { card: "003" }, who);
  assert.equal(card.column, "ready");
  assert.equal(card.assignee, null);
});

test("move to done needs an observed merge; other columns pass", () => {
  const store = seed();
  assert.throws(() => ops.move(store, { card: "001", to: "done" }, who), /merge <revision>/);
  assert.throws(() => ops.move(store, { card: "001", to: "nope" }, who), /Unknown column nope/);
  const card = ops.move(store, { card: "001", to: "done", reason: "merge a1b2c3d" }, who);
  assert.equal(card.column, "done");
  assert.equal(card.history.at(-1).event, "moved to done: merge a1b2c3d");
});

test("comment appends a note event", () => {
  const store = seed();
  const card = ops.comment(store, { card: "001", text: "progress" }, who);
  assert.equal(card.history.at(-1).event, "note: progress");
});

test("create is idempotent per external source and seeds a missing board", () => {
  const store = seed();
  const { card, duplicate } = ops.create(store, { board: "main", title: "x", source: "github:o/r#9" }, who);
  assert.equal(duplicate, false);
  assert.equal(card.column, "backlog");
  const again = ops.create(store, { board: "main", title: "x", source: "github:o/r#9" }, who);
  assert.equal(again.duplicate, true);
  assert.equal(again.card.id, card.id);
  const onNew = ops.create(store, { board: "fresh", title: "y" }, who);
  assert.equal(onNew.card.id, "001");
  assert.ok(store.boards.fresh);
});

test("next picks the unclaimed, unblocked ready card by priority", () => {
  const store = seed();
  const pick = ops.next(store, {});
  assert.equal(pick.id, "001"); // 002 is blocked by 001, ready wins over claimed doing
  const store2 = seed({ boards: { main: { ...seed().boards.main } } });
  store2.boards.main.cards["001"].column = "doing";
  assert.equal(ops.next(store2, {}), null);
});

test("list filters by column", () => {
  const store = seed();
  assert.equal(ops.list(store, { column: "ready" }).length, 1);
  assert.equal(ops.list(store, {}).length, 3);
  assert.deepEqual(COLUMNS, ["backlog", "ready", "doing", "review", "blocked", "done"]);
});

async function withServer(t, secret) {
  const dir = mkdtempSync(join(tmpdir(), "board-test-"));
  const server = http.createServer(createHandler({ dataDir: dir, secret, onSync: async () => {} }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: "http://127.0.0.1:" + server.address().port + "/", dir };
}

test("GET /board returns boards, sync and the WIP limit", async (t) => {
  const { server, url, dir } = await withServer(t, "");
  save(dir, seed());
  const r = await fetch(new URL("/board", url));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.boards.main.cards["001"].title, "first");
  assert.equal(body.wip_limit, 2);
  assert.ok("sync" in body);
});

test("POST /card creates through the shared rules; POST /move enforces the merge rule", async (t) => {
  const { server, url, dir } = await withServer(t, "");
  save(dir, seed());
  const made = await fetch(new URL("/card", url), { method: "POST", body: JSON.stringify({ board: "main", title: "from the page" }) });
  assert.equal(made.status, 200);
  const { card } = await made.json();
  assert.equal(card.column, "backlog");
  assert.equal((await (await fetch(new URL("/move", url), { method: "POST", body: JSON.stringify({ board: "main", card: card.id, to: "done" }) })).json()).error,
    "Done needs an observed merge: pass reason as in merge <revision>.");
  const ok = await fetch(new URL("/move", url), { method: "POST", body: JSON.stringify({ board: "main", card: card.id, to: "done", reason: "merge a1b2c3d" }) });
  assert.equal(ok.status, 200);
  const store = JSON.parse(readFileSync(join(dir, "boards.json"), "utf8"));
  assert.equal(store.boards.main.cards[card.id].column, "done");
});

test("writes demand the proxy secret when one is set", async (t) => {
  const { server, url, dir } = await withServer(t, "s3cret");
  save(dir, seed());
  const r = await fetch(new URL("/comment", url), { method: "POST", body: JSON.stringify({ card: "001", text: "x" }) });
  assert.equal(r.status, 403);
  const ok = await fetch(new URL("/comment", url), { method: "POST", headers: { "x-picode-proxy-secret": "s3cret" }, body: JSON.stringify({ card: "001", text: "note" }) });
  assert.equal(ok.status, 200);
  const bad = await fetch(new URL("/card", url), { method: "POST", headers: { "x-picode-proxy-secret": "s3cret" }, body: "{}" });
  assert.equal((await bad.json()).error, "Give the card a title.");
});

test("GET /status still answers and unknown paths 404", async (t) => {
  const { server, url } = await withServer(t, "");
  const s = await (await fetch(new URL("/status", url))).json();
  assert.equal(s.id, "picode-board");
  assert.equal((await fetch(new URL("/nope", url))).status, 404);
});

test("load repairs a corrupt store file", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-test-"));
  writeFileSync(join(dir, "boards.json"), "{not json");
  assert.deepEqual(load(dir), { boards: {} });
});

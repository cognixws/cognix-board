// A card's checklist (0.12.0, plan board-cards C2, owner D4 a). One test
// per row of the decision table in docs/plans/board-cards.md ("C2 as built"):
//
//   caller                 board's list  what                           outcome
//   any agent              empty         add steps                      added, ids s1.., activity "check"
//   a controller           not empty     add, tick                      done
//   an agent off the list  not empty     add, tick, untick, remove      refused, store untouched
//   the person (page)      not empty     add, tick, untick, remove      done, "owner (page)"
//   any                    any           tick a step                    done, who and when kept
//   any                    any           tick a ticked step             nothing changes, no activity
//   any                    any           untick                         undone, who and when cleared
//   any                    any           remove                         removed; ids are never reused
//   any                    any           add at a position, done        inserted there, ticked
//   any                    any           step by number or by id        the same step
//   any                    any           a step that is not there       refused
//   any                    any           empty, too long, 51st, nothing refused
//   any                    any           add and step together          refused
//   any                    any           a done card                    allowed
//   any                    any           a card that does not exist     refused
//   any                    any           before the settings moved      refused, like move
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { load, save, STEPS_MAX } from "./rules.mjs";
import { closeAll } from "./store.mjs";
import { runTool } from "./tools.mjs";
import { createHandler } from "./process.mjs";

const made = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "board-check-")); made.push(dir); return dir; };
after(() => { closeAll(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const NOW = "2026-11-21T12:00:00.000Z";
const WS = "ws-picode";
const BOSS = "admin-1", HAND = "worker-1";

function seeded(controllers = [], moved = true) {
  const dir = tmp();
  const card = (id, column) => ({ id, title: `card ${id}`, body: "", source: null, labels: [], priority: "medium", column, assignee: null, blockedBy: [], updatedAt: NOW, history: [] });
  save(dir, {
    boards: { [WS]: { id: WS, name: "PiCode", workspace: WS, seq: 2, settings: { github_repo: "", controllers, wip_limit: 2, dispatch_template: "" }, cards: { "001": card("001", "doing"), "002": card("002", "done") } } },
    ...(moved ? { settingsMoved: { at: NOW, from: "install", copied: [] } } : {}),
  });
  return dir;
}
function check(dir, args, agent) {
  const store = load(dir);
  const req = { protocol: "picode-tools/1", capability: "board", tool: "check", arguments: args, context: { dataDir: dir, agent, workspace: WS } };
  const { result, write } = runTool(store, req, NOW);
  if (write) save(dir, store);
  return { text: result.content[0].text, refused: !!result.isError, card: result.structuredContent?.card };
}
const steps = (dir, id = "001") => load(dir).boards[WS].cards[id].checklist ?? [];
const last = (dir, id = "001") => load(dir).boards[WS].cards[id].history.at(-1);
const snap = (dir) => JSON.stringify(load(dir));

test("row: any agent on a board with no list adds steps; each gets an id and an activity row", () => {
  const dir = seeded();
  const r = check(dir, { card: "001", add: ["Write the migration", "Test every row"] }, HAND);
  assert.equal(r.refused, false, r.text);
  assert.equal(r.text, "Checklist of 001: 0/2 done.\n1. [ ] Write the migration\n2. [ ] Test every row");
  assert.deepEqual(steps(dir).map((s) => [s.id, s.text, s.done, s.by]), [["s1", "Write the migration", false, HAND], ["s2", "Test every row", false, HAND]]);
  assert.deepEqual([last(dir).kind, last(dir).event], ["check", "added step: Test every row"]);
  assert.deepEqual(r.card.steps, [{ n: 1, id: "s1", text: "Write the migration", done: false }, { n: 2, id: "s2", text: "Test every row", done: false }]);
  // One text is a list of one.
  assert.equal(check(dir, { card: "001", add: "  Review   the page " }, HAND).card.steps[2].text, "Review the page");
});

test("row: a controller adds and ticks on a board with a list", () => {
  const dir = seeded([BOSS]);
  check(dir, { card: "001", add: ["a"] }, BOSS);
  assert.equal(check(dir, { card: "001", step: 1 }, BOSS).text, "Checklist of 001: 1/1 done.\n1. [x] a");
});

test("row: an agent off the board's list is refused every change, and nothing is written", () => {
  const dir = seeded([BOSS]);
  check(dir, { card: "001", add: ["a"] }, BOSS);
  const before = snap(dir);
  for (const args of [{ add: ["b"] }, { step: 1 }, { step: 1, done: false }, { step: 1, remove: true }]) {
    const r = check(dir, { card: "001", ...args }, HAND);
    assert.equal(r.refused, true, JSON.stringify(args));
    assert.match(r.text, /controlled by admin-1.*change its checklist/s);
  }
  assert.equal(snap(dir), before);
});

test("row: ticking keeps who and when; ticking again changes nothing; unticking clears them", () => {
  const dir = seeded();
  check(dir, { card: "001", add: ["a", "b"] }, HAND);
  check(dir, { card: "001", step: 2, done: true }, HAND);
  assert.deepEqual([steps(dir)[1].done, steps(dir)[1].doneBy, steps(dir)[1].doneAt], [true, HAND, NOW]);
  assert.deepEqual([last(dir).event, last(dir).op, last(dir).step], ["ticked step: b", "ticked", "s2"]);
  const rows = load(dir).boards[WS].cards["001"].history.length;
  assert.equal(check(dir, { card: "001", step: "s2" }, HAND).refused, false);
  assert.equal(load(dir).boards[WS].cards["001"].history.length, rows);
  check(dir, { card: "001", step: 2, done: false }, HAND);
  assert.deepEqual([steps(dir)[1].done, "doneBy" in steps(dir)[1], last(dir).event], [false, false, "unticked step: b"]);
});

test("row: removing a step takes it off, and its id is never given again", () => {
  const dir = seeded();
  check(dir, { card: "001", add: ["a", "b", "c"] }, HAND);
  check(dir, { card: "001", step: "s3", remove: true }, HAND);
  assert.equal(last(dir).event, "removed step: c");
  check(dir, { card: "001", add: ["d"] }, HAND);
  assert.deepEqual(steps(dir).map((s) => s.id), ["s1", "s2", "s4"]);
});

test("row: add at a position, already done (the page's Undo of a removal)", () => {
  const dir = seeded();
  check(dir, { card: "001", add: ["a", "c"] }, HAND);
  check(dir, { card: "001", add: ["b"], at: 2, done: true }, HAND);
  assert.deepEqual(steps(dir).map((s) => [s.text, s.done]), [["a", false], ["b", true], ["c", false]]);
  assert.equal(steps(dir)[1].doneBy, HAND);
});

test("row: a step that is not there is refused", () => {
  const dir = seeded();
  check(dir, { card: "001", add: ["a"] }, HAND);
  for (const step of [0, 2, "s9", "x"]) {
    const r = check(dir, { card: "001", step }, HAND);
    assert.equal(r.refused, true, String(step));
    assert.match(r.text, /001 has no step/);
  }
});

test("row: empty, too long, a 51st step, or nothing at all is refused, and nothing is written", () => {
  const dir = seeded();
  const before = snap(dir);
  for (const add of ["", "   ", ["ok", ""], "x".repeat(201), []]) {
    assert.equal(check(dir, { card: "001", add }, HAND).refused, true, JSON.stringify(add).slice(0, 30));
  }
  assert.equal(snap(dir), before);
  check(dir, { card: "001", add: Array.from({ length: STEPS_MAX }, (_, i) => `s${i}`) }, HAND);
  assert.match(check(dir, { card: "001", add: ["one more"] }, HAND).text, /can hold 50 steps; it has 50/);
});

test("row: add and step together, or neither, is refused", () => {
  const dir = seeded();
  check(dir, { card: "001", add: ["a"] }, HAND);
  assert.match(check(dir, { card: "001", add: ["b"], step: 1 }, HAND).text, /not both/);
  assert.match(check(dir, { card: "001" }, HAND).text, /not both/);
});

test("row: a done card takes changes; a card that does not exist is refused", () => {
  const dir = seeded();
  assert.equal(check(dir, { card: "002", add: ["follow-up"] }, HAND).refused, false);
  const before = snap(dir);
  assert.equal(check(dir, { card: "999", add: ["x"] }, HAND).refused, true);
  assert.equal(snap(dir), before);
});

test("row: before the install's settings moved to each board, check waits like move", () => {
  const dir = seeded([], false);
  assert.match(check(dir, { card: "001", add: ["a"] }, HAND).text, /moving its settings/);
});

test("row: the person adds, ticks, unticks and removes from the page, whoever controls the board", async (t) => {
  const dir = seeded([BOSS]);
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", toolKey: "k", onSync: async () => {} }));
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/check`, { method: "POST", body: JSON.stringify({ board: WS, card: "001", ...body }) });
  assert.equal((await post({ add: ["a", "b"] })).status, 200);
  const r = await post({ step: "s1", done: true });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).card.steps.map((s) => s.done), [true, false]);
  assert.equal(steps(dir)[0].doneBy, "owner (page)");
  assert.equal((await post({ step: "s1", done: false })).status, 200);
  assert.equal((await post({ step: "s2", remove: true })).status, 200);
  assert.deepEqual(steps(dir).map((s) => [s.id, s.done]), [["s1", false]]);
  assert.equal(last(dir).by, "owner (page)");
  const bad = await post({ step: "s7" });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /no step s7/);
  const none = await fetch(`http://127.0.0.1:${server.address().port}/check`, { method: "POST", body: JSON.stringify({ board: WS }) });
  assert.equal(none.status, 400);
});

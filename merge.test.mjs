// Done when the merge lands (0.13.0, plan board-cards C3, owner D3 b). One
// test per row of the decision table in docs/plans/board-cards.md ("C3 as
// built"):
//
//   card                                  host answers                     outcome
//   not in Review, Doing or Blocked       —                                not asked (0.15.0: Doing and Blocked watch what the card names; see follow.test.mjs)
//   Review, no branch link, no holder     —                                not asked
//   Review, a branch link                 —                                asked about the branch
//   Review, no link, a holder             —                                asked about the holder's own branch
//   Review                                no branch of its own (folder)    nothing changes, nothing written
//   Review, first read                    merged                           watched, not moved (an old or empty branch)
//   Review                                not merged                       watched: seen open, its tip kept
//   Review, seen open                     merged, revision R               Done, "merge R", by Board, the merge linked
//   Review, seen open, branch deleted     merged through the kept tip      Done (the tip is asked with the branch)
//   Review                                nothing (host away, older host)  nothing changes
//   moved out of Review while watched     —                                the watch is dropped
//   moved out of Review during the read   merged                           not moved by the Board
//   another branch linked after watching  —                                the watch starts again
//   pre-0.9.0 store (settings not moved)  —                                not asked
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load, save } from "./rules.mjs";
import { closeAll } from "./store.mjs";
import { mergeTick } from "./process.mjs";

const made = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "board-merge-")); made.push(dir); return dir; };
after(() => { closeAll(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const NOW = "2026-11-22T12:00:00.000Z";
const WS = "ws-picode";
const AGENT = "worker-1";
const TIP = "a".repeat(40), MERGE = "b".repeat(40);

function seeded(cards, moved = true) {
  const dir = tmp();
  const card = (id, extra) => ({ id, title: `card ${id}`, body: "", source: null, labels: [], priority: "medium", column: "review", assignee: { agent: AGENT, since: NOW, leaseUntil: NOW }, blockedBy: [], updatedAt: NOW, history: [], ...extra });
  save(dir, {
    boards: { [WS]: { id: WS, name: "PiCode", workspace: WS, seq: 9, settings: { github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" }, cards: Object.fromEntries(Object.entries(cards).map(([id, extra]) => [id, card(id, extra)])) } },
    ...(moved ? { settingsMoved: { at: NOW, from: "install", copied: [] } } : {}),
  });
  return dir;
}
const cardOf = (dir, id = "001") => load(dir).boards[WS].cards[id];
// A host that answers from a script, and records what it was asked.
function host(answers) {
  const asked = [];
  const read = async (q) => { asked.push(q); const a = typeof answers === "function" ? answers(q, asked.length) : answers; return a; };
  return { asked, read };
}
const tick = (dir, read) => mergeTick(dir, read, () => NOW);
const open = { branch: "board-cards-c3", target: "main", exists: true, tip: TIP, merged: false, revision: "" };
const landed = { ...open, merged: true, revision: MERGE };

test("rows: a card not in Review, or one with no branch link and no holder, is not asked about", async () => {
  const dir = seeded({ "001": { column: "doing" }, "002": { assignee: null } });
  const h = host(open);
  assert.deepEqual(await tick(dir, h.read), { asked: 0, moved: 0 });
  assert.equal(h.asked.length, 0);
});

test("row: all branch links are asked about with the workspace", async () => {
  const links = [{ kind: "branch", ref: "old-branch", title: "old-branch", by: AGENT, at: NOW }, { kind: "url", ref: "https://x.test/", title: "x", by: AGENT, at: NOW }, { kind: "branch", ref: "board-cards-c3", title: "board-cards-c3", by: AGENT, at: NOW }];
  const dir = seeded({ "001": { links } });
  const h = host(open);
  await tick(dir, h.read);
  assert.deepEqual(h.asked.map(({ workspace, branch, agentId }) => ({ workspace, branch, agentId })), [{ workspace: WS, branch: "old-branch", agentId: undefined }, { workspace: WS, branch: "board-cards-c3", agentId: undefined }]);
});

test("row: with no branch link, the holder's own branch is asked about", async () => {
  const dir = seeded({ "001": {} });
  const h = host(open);
  await tick(dir, h.read);
  assert.equal(h.asked[0].agentId, AGENT);
  assert.equal(h.asked[0].branch, undefined);
});

test("row: an agent with no branch of its own (it works in the workspace folder) changes nothing", async () => {
  const dir = seeded({ "001": {} });
  const before = JSON.stringify(load(dir));
  await tick(dir, host({ branch: "", target: "main", exists: false, tip: "", merged: false, revision: "" }).read);
  assert.equal(JSON.stringify(load(dir)), before);
});

test("row: a branch already merged when first seen is watched, never moved", async () => {
  const dir = seeded({ "001": {} });
  assert.deepEqual(await tick(dir, host(landed).read), { asked: 1, moved: 0 });
  assert.equal(cardOf(dir).column, "review");
  assert.equal(cardOf(dir).mergeWatch.mergedFirst, true);
  // And stays so on later reads.
  await tick(dir, host(landed).read);
  assert.equal(cardOf(dir).column, "review");
});

test("rows: seen open, then merged: Done with the revision, by the Board, the merge linked", async () => {
  const dir = seeded({ "001": {} });
  await tick(dir, host(open).read);
  assert.deepEqual([cardOf(dir).mergeWatch.seenOpen, cardOf(dir).mergeWatch.tip], [true, TIP]);
  assert.deepEqual(await tick(dir, host(landed).read), { asked: 1, moved: 1 });
  const c = cardOf(dir);
  assert.equal(c.column, "done");
  assert.equal(c.mergeWatch, undefined);
  const h = c.history.at(-1);
  assert.deepEqual([h.by, h.kind, h.event, h.reason, h.observed, h.branch], ["board", "moved", `moved to done: merge ${MERGE}`, `merge ${MERGE}`, true, "board-cards-c3"]);
  assert.deepEqual(c.links.map(({ kind, ref, title, by }) => ({ kind, ref, title, by })), [{ kind: "merge", ref: MERGE, title: MERGE.slice(0, 12), by: "board" }]);
  // Done is not asked about again.
  const again = host(landed);
  await tick(dir, again.read);
  assert.equal(again.asked.length, 0);
});

test("row: a branch deleted after the land is read through the tip the Board kept", async () => {
  const dir = seeded({ "001": { links: [{ kind: "branch", ref: "gone", title: "gone", by: AGENT, at: NOW }] } });
  await tick(dir, host({ ...open, branch: "gone" }).read);
  const h = host((q) => (q.tip === TIP ? { branch: "gone", target: "main", exists: false, tip: TIP, merged: true, revision: MERGE } : { branch: "gone", exists: false, tip: "", merged: false }));
  await tick(dir, h.read);
  assert.equal(h.asked[0].tip, TIP);
  assert.equal(cardOf(dir).column, "done");
});

test("row: the host saying nothing (away, an older host) changes nothing", async () => {
  const dir = seeded({ "001": {} });
  await tick(dir, host(open).read);
  const before = JSON.stringify(load(dir));
  await tick(dir, host(null).read);
  assert.equal(JSON.stringify(load(dir)), before);
});

test("row: a card moved out of the watched columns (here to Ready) drops its watch", async () => {
  const dir = seeded({ "001": {} });
  await tick(dir, host(open).read);
  const store = load(dir);
  store.boards[WS].cards["001"].column = "ready";
  save(dir, store);
  await tick(dir, host(landed).read);
  assert.equal(cardOf(dir).mergeWatch, undefined);
  assert.equal(cardOf(dir).column, "ready");
});

test("row: a card moved out of Review while the host was being asked is not moved by the Board", async () => {
  const dir = seeded({ "001": {} });
  await tick(dir, host(open).read);
  const h = host(() => { const s = load(dir); s.boards[WS].cards["001"].column = "doing"; save(dir, s); return landed; });
  assert.deepEqual(await tick(dir, h.read), { asked: 1, moved: 0 });
  assert.equal(cardOf(dir).column, "doing");
});

test("row: another branch linked after the watch began starts the watch again", async () => {
  const dir = seeded({ "001": { links: [{ kind: "branch", ref: "first", title: "first", by: AGENT, at: NOW }] } });
  await tick(dir, host({ ...open, branch: "first" }).read);
  const store = load(dir);
  store.boards[WS].cards["001"].links.push({ kind: "branch", ref: "second", title: "second", by: AGENT, at: NOW });
  save(dir, store);
  // The second branch is already merged. The first must land too.
  await tick(dir, ({ branch }) => ({ ...(branch === "first" ? open : landed), branch }));
  assert.equal(cardOf(dir).column, "review");
  assert.deepEqual(cardOf(dir).mergeTips, { first: TIP, second: TIP });
  await tick(dir, ({ branch }) => ({ ...landed, branch }));
  assert.equal(cardOf(dir).column, "done");
});

test("row: a store from before 0.9.0 (settings not moved yet) is not asked about", async () => {
  const dir = seeded({ "001": {} }, false);
  const h = host(open);
  await tick(dir, h.read);
  assert.equal(h.asked.length, 0);
});

test("multi-branch polling remembers each tip, requires complete answers and resolves a deleted ref", async () => {
  const links = ["feat/one", "feat/two"].map((ref) => ({ kind: "branch", ref, by: AGENT }));
  const dir = seeded({ "001": { links } });
  const tips = { "feat/one": TIP, "feat/two": "c".repeat(40) };
  await tick(dir, host((q) => ({ ...open, branch: q.branch, tip: tips[q.branch] })).read);
  assert.deepEqual(cardOf(dir).mergeTips, tips);
  const store = load(dir);
  store.boards[WS].cards["001"].landedBranches = [{ branch: "feat/one", tip: TIP, revision: MERGE }];
  save(dir, store);
  const part = host((q) => q.branch === "feat/one" ? null : { ...landed, branch: q.branch, tip: q.tip });
  assert.equal((await tick(dir, part.read)).moved, 0);
  assert.equal(cardOf(dir).column, "review");
  const complete = host((q) => ({ ...landed, exists: q.branch !== "feat/one", branch: q.branch, tip: q.tip }));
  assert.equal((await tick(dir, complete.read)).moved, 1);
  assert.equal(complete.asked[0].tip, TIP);
  assert.equal(cardOf(dir).column, "done");
});

test("multi-branch polling keeps a squash event confirmed by the current tip", async () => {
  const links = ["feat/squashed", "feat/other"].map((ref) => ({ kind: "branch", ref, by: AGENT }));
  const dir = seeded({ "001": { links, landedBranches: [{ branch: "feat/squashed", tip: TIP, revision: MERGE }] } });
  const complete = host((q) => ({ ...(q.branch === "feat/squashed" ? open : landed), branch: q.branch }));
  assert.equal((await tick(dir, complete.read)).moved, 1);
  assert.equal(cardOf(dir).column, "done");
});

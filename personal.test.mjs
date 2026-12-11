// The built-in Personal workspace (COGNIX[WS] ws_free) as a Board workspace
// (0.23.0): a board like any other, with no repository behind it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ops, findBoard, boardOf, boardSettings, saveSettings, placeRepo, moveSettings, newBoard, adopt, mergeQuestion, PERSONAL_ID, isPersonal, NO_REPO } from "./rules.mjs";
import { applyWork } from "./work.mjs";
import { syncStore } from "./github.mjs";
import { runTool } from "./tools.mjs";
import { onWorkspaces, tidyBoards } from "./process.mjs";

const NOW = "2026-12-11T12:00:00.000Z";
const SITE = "ws-site";
const store = () => ({
  boards: { [SITE]: newBoard(SITE, "Site"), [PERSONAL_ID]: newBoard(PERSONAL_ID, "Personal") },
  settingsMoved: { at: NOW, from: "install", copied: [] },
});
const call = (s, tool, args, workspace = PERSONAL_ID) =>
  runTool(s, { protocol: "picode-tools/1", capability: "board", tool, arguments: args, context: { agent: "agent-p", workspace } }, NOW);

test("the host's Personal workspace keeps its personal mark through onWorkspaces", () => {
  assert.deepEqual(onWorkspaces([
    { id: PERSONAL_ID, name: "Personal", path: "", personal: true, extensionOn: true },
    { id: SITE, name: "Site", path: "/s", extensionOn: true },
    { id: "ws-off", name: "Off", extensionOn: false },
  ]), [{ id: PERSONAL_ID, name: "Personal", personal: true }, { id: SITE, name: "Site" }]);
});

test("an agent in Personal creates, lists and moves cards on Personal's board by default", () => {
  const s = { boards: { [SITE]: newBoard(SITE, "Site") }, settingsMoved: { at: NOW, from: "install", copied: [] } };
  const made = call(s, "create", { title: "Pay the bills" });
  assert.equal(made.write, true, JSON.stringify(made.result));
  assert.ok(s.boards[PERSONAL_ID].cards["001"], "the first card makes Personal's board");
  tidyBoards(s, [{ id: PERSONAL_ID, name: "Personal", personal: true }]);
  assert.equal(s.boards[PERSONAL_ID].name, "Personal");
  const listed = call(s, "list", {});
  assert.match(JSON.stringify(listed.result), /Pay the bills/);
  assert.equal(call(s, "move", { card: "001", to: "doing" }).write, true);
  assert.equal(s.boards[PERSONAL_ID].cards["001"].column, "doing");
  assert.equal(Object.keys(s.boards[SITE].cards).length, 0, "nothing lands on another workspace's board");
});

// Decision table: closing a card in Done.
// | board    | decision card | reason            | result  |
// |----------|---------------|-------------------|---------|
// | Personal | no            | done: <outcome>   | Done    |
// | Personal | no            | merge <rev>       | Done    |
// | Personal | no            | (none)            | refused |
// | Personal | yes           | decided: <answer> | Done    |
// | project  | no            | done: <outcome>   | refused |
// | project  | no            | merge <rev>       | Done    |
test("Done on Personal takes what finished the card; a project board still needs the merge", () => {
  for (const [board, decision, reason, ok] of [
    [PERSONAL_ID, false, "done: paid", true],
    [PERSONAL_ID, false, "merge a1b2c3d", true],
    [PERSONAL_ID, false, "", false],
    [PERSONAL_ID, false, "Done: Paid", true],
    [PERSONAL_ID, false, "done:", false],
    [PERSONAL_ID, true, "decided: yes", true],
    [SITE, false, "done: paid", false],
    [SITE, false, "merge a1b2c3d", true],
  ]) {
    const s = store();
    const { card } = ops.create(s, { board, title: "x", labels: decision ? ["decision"] : [] }, { agent: "p", person: true, now: NOW });
    const run = () => ops.move(s, { board, card: card.id, to: "done", reason }, { agent: "p", person: true, now: NOW });
    if (ok) { run(); assert.equal(s.boards[board].cards[card.id].column, "done", `${board} ${reason}`); }
    else assert.throws(run, board === PERSONAL_ID ? /done: <what finished it>/ : /observed merge/, `${board} ${reason}`);
  }
});

test("Personal syncs no GitHub repository: saving one is refused, a stored one is never read", () => {
  const s = store();
  assert.throws(() => saveSettings(s, PERSONAL_ID, { github_repo: "o/r" }), new RegExp(NO_REPO));
  const saved = saveSettings(s, PERSONAL_ID, { github_repo: "", wip_limit: 3 });
  assert.equal(saved.wip_limit, 3);
  s.boards[PERSONAL_ID].settings.github_repo = "o/r"; // written by an older Board
  assert.equal(boardSettings(s.boards[PERSONAL_ID]).github_repo, "");
  s.settingsMoved = { at: NOW, from: "install", copied: [], repo: "o/r" };
  assert.throws(() => placeRepo(s, PERSONAL_ID), /no repository/);
  assert.equal(placeRepo(s, SITE), "o/r");
});

test("moving install-wide settings never gives the repository to Personal", () => {
  const s = { boards: {} };
  moveSettings(s, { github_repo: "o/r" }, [{ id: PERSONAL_ID, name: "Personal", personal: true }, { id: SITE, name: "Site" }], NOW);
  assert.equal(s.settingsMoved.repoBoard, SITE);
  const alone = { boards: {} };
  moveSettings(alone, { github_repo: "o/r" }, [{ id: PERSONAL_ID, name: "Personal", personal: true }], NOW);
  assert.equal(alone.settingsMoved.repo, "o/r", "with only Personal on, the repository waits for the person");
});

test("Personal answers to its names in each language", () => {
  const s = store();
  for (const ref of [PERSONAL_ID, "Personal", "pessoal", "PESSOAL", "free"]) assert.equal(findBoard(s, ref), PERSONAL_ID, ref);
  assert.equal(boardOf(s, undefined, PERSONAL_ID).key, PERSONAL_ID);
  assert.equal(isPersonal(s.boards[PERSONAL_ID]), true);
  assert.equal(isPersonal(s.boards[SITE]), false);
});

// Decision table: the board from before 0.8.0 ("main", no workspace) and
// the workspaces the Board is on in.
// | on in               | old board synced o/r | cards go to | repository         |
// |---------------------|----------------------|-------------|--------------------|
// | Personal only       | yes                  | Personal    | waits for a board  |
// | Personal + Site     | yes                  | Site        | Site               |
// | Site only           | yes                  | Site        | Site               |
// | Personal + 2 sites  | yes                  | (person)    | stays on old board |
test("the old board's repository never moves to Personal; Personal beside one project lets the project adopt", () => {
  const legacy = () => ({
    boards: { main: { id: "main", name: "main", cards: { "001": { id: "001", title: "old", column: "backlog", history: [], labels: [], blockedBy: [] } }, seq: 1, settings: { github_repo: "o/r" }, sync: { repo: "o/r", issues: 3 } } },
    settingsMoved: { at: NOW, from: "install", copied: [], repoBoard: "main" },
    sync: { github: { board: "main" } },
  });
  const P = { id: PERSONAL_ID, name: "Personal", personal: true }, S = { id: SITE, name: "Site" };
  for (const [on, to, repoAt] of [[[P], PERSONAL_ID, "waiting"], [[P, S], SITE, SITE], [[S], SITE, SITE], [[P, S, { id: "ws-2", name: "Two" }], null, "main"]]) {
    const s = legacy();
    tidyBoards(s, on, NOW);
    const label = on.map((w) => w.id).join("+");
    if (!to) { assert.ok(s.boards.main, label); continue; }
    assert.equal(Object.keys(s.boards[to].cards).length, 1, label);
    if (repoAt === "waiting") {
      assert.equal(s.boards[to].settings.github_repo, "", label);
      assert.equal(s.boards[to].sync, undefined, label);
      assert.equal(s.settingsMoved.repo, "o/r", label);
      assert.equal(s.settingsMoved.repoBoard, undefined, label);
      assert.equal(placeRepo(s, SITE in s.boards ? SITE : (s.boards[SITE] = newBoard(SITE, "Site"), SITE)), "o/r");
    } else assert.equal(boardSettings(s.boards[repoAt]).github_repo, "o/r", label);
  }
  const s = legacy();
  adopt(s, "main", P, NOW); // the person's own choice on the page
  assert.equal(s.settingsMoved.repo, "o/r");
});

test("no merge is watched or applied on Personal's board", () => {
  const s = store();
  for (const b of [PERSONAL_ID, SITE]) {
    const { card } = ops.create(s, { board: b, title: "w" }, { agent: "p", person: true, now: NOW });
    ops.move(s, { board: b, card: card.id, to: "review" }, { agent: "p", person: true, now: NOW });
    ops.link(s, { board: b, card: card.id, kind: "branch", ref: "feat/x" }, { agent: "owner (page)", person: true, now: NOW });
  }
  assert.equal(mergeQuestion(s.boards[PERSONAL_ID], s.boards[PERSONAL_ID].cards["001"]), null);
  assert.ok(mergeQuestion(s.boards[SITE], s.boards[SITE].cards["001"]));
  applyWork(s, { type: "merge.landed", workspaceIds: [PERSONAL_ID, SITE], branch: "feat/x", tip: "a1b2c3d4", revision: "a1b2c3d4" }, NOW, []);
  assert.equal(s.boards[PERSONAL_ID].cards["001"].column, "review");
  assert.equal(s.boards[SITE].cards["001"].column, "done");
});

test("an install from 0.8.0 or before, on only in Personal: the old board's cards go there, the install's repository waits", () => {
  const s = {
    boards: { main: { id: "main", name: "main", cards: { "001": { id: "001", title: "issue", source: "github:o/r#1", column: "backlog", history: [], labels: [], blockedBy: [] } }, seq: 1 } },
    sync: { github: { since: NOW, issues: 1 } },
  };
  const P = [{ id: PERSONAL_ID, name: "Personal", personal: true }];
  tidyBoards(s, P, NOW); // the order the process runs them in
  moveSettings(s, { github_repo: "o/r" }, P, NOW);
  assert.ok(s.boards[PERSONAL_ID].cards["001"]);
  assert.equal(s.boards[PERSONAL_ID].settings.github_repo, "");
  assert.equal(s.boards[PERSONAL_ID].sync, undefined);
  assert.equal(s.settingsMoved.repo, "o/r");
  assert.equal(s.settingsMoved.repoBoard, undefined);
});

test("an issue whose card went to Personal is not imported again by the board that later syncs its repository", () => {
  const s = store();
  ops.create(s, { board: PERSONAL_ID, title: "old issue", source: "github:o/r#7" }, { agent: "board", person: true, now: NOW });
  const counts = syncStore(s, "o/r", [{ number: 7, title: "old issue, renamed", state: "open", labels: [] }, { number: 8, title: "new", state: "open", labels: [] }], SITE, NOW);
  assert.equal(counts.created, 1);
  assert.deepEqual(Object.values(s.boards[SITE].cards).map((c) => c.source), ["github:o/r#8"]);
  assert.equal(s.boards[PERSONAL_ID].cards["001"].title, "old issue, renamed");
});

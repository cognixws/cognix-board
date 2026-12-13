// Board rules and page endpoints: node --test examples/extensions/board/rules.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { ops, load, save, parseControllers, mayControl, adopt, findBoard, boardSettings, cleanSettings, moveSettings, saveSettings, placeRepo, COLUMNS } from "./rules.mjs";
import { closeAll } from "./store.mjs";
import { runTool } from "./tools.mjs";
import { createHandler, agentsOnCards, githubView, onWorkspaces, tidyBoards, dispatchPass, settingsToMove } from "./process.mjs";
import { mirrorableNotes } from "./github.mjs";

const NOW = "2026-10-29T12:00:00.000Z";
// The workspace the seeded board belongs to.
const WS = "ws-picode";
// Every store of a test lives in a folder of its own, removed when the file ends.
const made = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "board-test-")); made.push(dir); return dir; };
after(() => { closeAll(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const who = { agent: "tester", now: NOW };

function seed(over = {}) {
  return {
    boards: {
      [WS]: {
        id: WS, name: "PiCode", workspace: WS, seq: 3, cards: {
          "001": { id: "001", title: "first", body: "", source: "github:o/r#1", labels: [], priority: "high",
            column: "ready", assignee: null, blockedBy: [], updatedAt: NOW, history: [] },
          "002": { id: "002", title: "second", body: "", source: null, labels: [], priority: "medium",
            column: "backlog", assignee: null, blockedBy: ["001"], updatedAt: NOW, history: [] },
          "003": { id: "003", title: "third", body: "", source: null, labels: [], priority: "low",
            column: "doing", assignee: { agent: "a1", since: NOW, leaseUntil: new Date(Date.now() + 45 * 60000).toISOString() }, blockedBy: [], updatedAt: NOW, history: [] },
        },
      },
    },
    // Moved to each board's settings already (0.9.0), with nothing to copy.
    settingsMoved: { at: NOW, from: "install", copied: [] },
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
  store2.boards[WS].cards["002"].blockedBy = []; // the WIP refusal needs an unblocked card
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

test("the holder claiming again renews the lease; another agent is still refused", () => {
  const store = seed();
  const card = store.boards[WS].cards["003"];
  card.column = "review"; // a renewal leaves the card where it is
  const before = card.assignee.since;
  ops.claim(store, { card: "001" }, who); // doing is at its limit of 2 only if 003 counts; it is in review
  const renewed = ops.claim(store, { card: "003", lease_min: 120 }, { ...who, agent: "a1", wipLimit: 0 });
  assert.equal(renewed.column, "review");
  assert.equal(renewed.assignee.since, before, "the claim keeps its start");
  const lease = Date.parse(renewed.assignee.leaseUntil) - Date.now();
  assert.ok(Math.abs(lease - 120 * 60000) < 5000, "the lease runs from now");
  assert.equal(renewed.history.at(-1).event, "renewed for 120m");
  assert.throws(() => ops.claim(store, { card: "003" }, who), /claimed by a1/);
});

test("an expired claim is taken again through the normal claim, limit included", () => {
  const store = seed();
  const card = store.boards[WS].cards["003"];
  card.assignee.leaseUntil = new Date(Date.now() - 60000).toISOString();
  const again = ops.claim(store, { card: "003" }, { ...who, agent: "a1" });
  assert.equal(again.history.at(-1).event, "claimed for 45m");
  assert.equal(again.column, "doing");
});

test("a decision card closes with its answer, any other card still needs the merge", () => {
  const store = seed();
  store.boards[WS].cards["001"].labels = ["decision"];
  assert.throws(() => ops.move(store, { card: "001", to: "done" }, who), /decided: <answer>/);
  assert.throws(() => ops.move(store, { card: "001", to: "done", reason: "decided:" }, who), /decided: <answer>/);
  const card = ops.move(store, { card: "001", to: "done", reason: "decided: keep the Inbox approval" }, who);
  assert.equal(card.history.at(-1).event, "moved to done: decided: keep the Inbox approval");
  assert.throws(() => ops.move(store, { card: "002", to: "done", reason: "decided: yes" }, who), /merge <revision>/);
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

test("create is idempotent per external source; a workspace's first card makes its board", () => {
  const store = seed();
  const { card, duplicate } = ops.create(store, { board: WS, title: "x", source: "github:o/r#9" }, who);
  assert.equal(duplicate, false);
  assert.equal(card.column, "backlog");
  const again = ops.create(store, { board: WS, title: "x", source: "github:o/r#9" }, who);
  assert.equal(again.duplicate, true);
  assert.equal(again.card.id, card.id);
  const onNew = ops.create(store, { title: "y" }, { ...who, workspace: "ws-fresh" });
  assert.equal(onNew.card.id, "001");
  assert.deepEqual([store.boards["ws-fresh"].id, store.boards["ws-fresh"].workspace], ["ws-fresh", "ws-fresh"]);
  // A board nobody has is not made by naming it.
  assert.throws(() => ops.create(store, { board: "fresh", title: "y" }, who), /Unknown board fresh\. Boards: PiCode, ws-fresh\./);
});

test("next picks the unclaimed, unblocked ready card by priority", () => {
  const store = seed();
  const pick = ops.next(store, {});
  assert.equal(pick.id, "001"); // 002 is blocked by 001, ready wins over claimed doing
  const store2 = seed({ boards: { [WS]: { ...seed().boards[WS] } } });
  store2.boards[WS].cards["001"].column = "doing";
  assert.equal(ops.next(store2, {}), null);
});

test("list filters by column", () => {
  const store = seed();
  assert.equal(ops.list(store, { column: "ready" }).length, 1);
  assert.equal(ops.list(store, {}).length, 3);
  assert.deepEqual(COLUMNS, ["backlog", "ready", "doing", "review", "blocked", "done"]);
});

async function withServer(t, secret) {
  const dir = tmp();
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
  assert.equal(body.boards[WS].cards["001"].title, "first");
  // Each board's settings, defaults filled, and its GitHub sync.
  assert.deepEqual(body.settings[WS], { github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" });
  assert.deepEqual(body.github[WS], { state: "off" });
});

test("GET /board joins only the agents the cards name, and says null when the host has none", async (t) => {
  const dir = tmp();
  const all = { a1: { name: "Kepler", cli: "claude-code", state: "working", running: true }, other: { name: "Elsewhere", cli: "codex", state: "idle", running: true } };
  let answer = all;
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", onSync: async () => {}, agents: async () => answer }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/board";
  save(dir, seed());
  const body = await (await fetch(url)).json();
  assert.deepEqual(body.agents, { a1: all.a1 });
  assert.equal(body.github[WS].state, "off");
  answer = null;
  assert.equal((await (await fetch(url)).json()).agents, null);
});

test("agentsOnCards keeps the holder and the history's authors", () => {
  const store = seed();
  store.boards[WS].cards["001"].history = [{ at: NOW, by: "writer", event: "note: x" }, { at: NOW, by: "owner (page)", event: "created" }];
  const all = { a1: { name: "A" }, writer: { name: "W" }, unused: { name: "U" } };
  assert.deepEqual(Object.keys(agentsOnCards(store, all)).sort(), ["a1", "writer"]);
  assert.equal(agentsOnCards(store, null), null);
});

test("githubView says off, ok or stopped with the reason, for one board", () => {
  const idle = { providers: [], lastError: null, lastOk: null };
  const board = (settings, sync) => ({ id: WS, name: "PiCode", workspace: WS, cards: {}, settings, ...(sync ? { sync } : {}) });
  assert.deepEqual(githubView(board({}), idle, true), { state: "off" });
  assert.deepEqual(githubView(board({ github_repo: "o/r" }), idle, false), { state: "stopped", why: "notoken", repo: "o/r", lastOk: null });
  assert.equal(githubView(board({ github_repo: "o/r" }), { ...idle, lastError: "settings: GET /api/ext/v1/settings answered 500" }, true).why, "settings");
  assert.equal(githubView(board({ github_repo: "o/r" }, { repo: "o/r", error: "Bad credentials", errorCode: "auth" }), idle, true).why, "token");
  assert.equal(githubView(board({ github_repo: "o/r" }, { repo: "o/r", error: "502", errorCode: "http" }), idle, true).why, "github");
  assert.deepEqual(githubView(board({ github_repo: "o/r" }, { repo: "o/r", lastOk: NOW, issues: 7 }), idle, true), { state: "ok", repo: "o/r", lastOk: NOW, issues: 7 });
});

test("only the workspaces the Board is on in count, by id and name", () => {
  assert.deepEqual(onWorkspaces([{ id: "real", name: "Real", extensionOn: false }, { id: "smoke", name: "Smoke", path: "/x", extensionOn: true }]), [{ id: "smoke", name: "Smoke" }]);
  assert.deepEqual(onWorkspaces([{ id: "real", extensionOn: false }]), []);
  assert.deepEqual(onWorkspaces(undefined), []);
});

test("POST /card creates through the shared rules; POST /move enforces the merge rule", async (t) => {
  const { server, url, dir } = await withServer(t, "");
  save(dir, seed());
  const made = await fetch(new URL("/card", url), { method: "POST", body: JSON.stringify({ board: WS, title: "from the page" }) });
  assert.equal(made.status, 200);
  const { card } = await made.json();
  assert.equal(card.column, "backlog");
  assert.equal((await (await fetch(new URL("/move", url), { method: "POST", body: JSON.stringify({ board: WS, card: card.id, to: "done" }) })).json()).error,
    "Done needs an observed merge or a close reason: pass reason as in merge <revision> or closed: <why>.");
  const ok = await fetch(new URL("/move", url), { method: "POST", body: JSON.stringify({ board: WS, card: card.id, to: "done", reason: "merge a1b2c3d" }) });
  assert.equal(ok.status, 200);
  assert.equal(load(dir).boards[WS].cards[card.id].column, "done");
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
  assert.equal(s.id, "board");
  assert.equal((await fetch(new URL("/nope", url))).status, 404);
});

test("an unreadable database is refused, never read as an empty board", () => {
  const dir = tmp();
  writeFileSync(join(dir, "data.db"), "not a database at all, and long enough to have a header");
  assert.throws(() => load(dir));
});

// Who controls cards (setting `controllers`). One test per row of the table
// in docs/plans/board-extension.md, slice S4:
//
//   caller                     tool                          list        outcome
//   the person on the page     any write                     any         allowed
//   any agent                  list, next, comment           any         allowed; list and next say who controls
//   any agent                  create, move, claim, release  empty       allowed, as before the setting
//   an agent on the list       create, move, claim, release  not empty   allowed
//   an agent off the list      create, move, claim, release  not empty   refused, store untouched
//   a holder off the list      claim (renew), release        not empty   refused
//   an agent off the list      a decision card               not empty   refused
//   the dispatch pass          files and marks a ready card  any         works
const BOSS = "admin-7be757ca9efe5c94", HAND = "worker-0a1b2c3d4e5f6a7b";

// One tool call: the request the host writes on the executor's stdin, run
// the way the process runs it (the executor hands it over: store.test.mjs
// drives that hop end to end). `controllers`, when given, is saved as every
// board's own list first, the way the person sets it on the page (0.9.0).
function tool(dir, name, args, agent, controllers, workspace = WS) {
  if (controllers !== undefined) setControllers(dir, controllers);
  const req = { protocol: "picode-tools/1", capability: "board", tool: name, arguments: args, context: { dataDir: dir, agent, workspace }, settings: {} };
  const store = load(dir);
  const { result: out, write } = runTool(store, req);
  if (write) save(dir, store);
  return { text: out.content[0].text, refused: !!out.isError, data: out.structuredContent };
}
function setControllers(dir, controllers) {
  const store = load(dir);
  let changed = false;
  for (const b of Object.values(store.boards)) {
    const want = parseControllers(controllers);
    if (JSON.stringify(boardSettings(b).controllers) !== JSON.stringify(want)) { b.settings = { ...boardSettings(b), controllers: want }; changed = true; }
  }
  if (changed) save(dir, store);
}
const seeded = () => { const dir = tmp(); save(dir, seed()); return dir; };
const stored = (dir) => JSON.stringify(load(dir));
// The cards as they are, for "the store is untouched": the settings a test
// saves first are not what a refused call could change.
// One board's settings, saved as the person saves them on the page.
function setSettings(dir, key, settings) {
  const store = load(dir);
  store.boards[key].settings = { ...boardSettings(store.boards[key]), ...settings };
  save(dir, store);
}
const cardsNow = (dir) => JSON.stringify(Object.fromEntries(Object.entries(load(dir).boards).map(([k, b]) => [k, b.cards])));

test("the controllers setting reads ids apart by commas or spaces, once each", () => {
  assert.deepEqual(parseControllers(` ${BOSS}, ${HAND}\n${BOSS} `), [BOSS, HAND]);
  assert.deepEqual(parseControllers(""), []);
  assert.deepEqual(parseControllers(undefined), []);
  assert.equal(mayControl([], HAND), true);
  assert.equal(mayControl([BOSS], HAND), false);
  assert.equal(mayControl([BOSS], BOSS), true);
});

test("row: an empty list lets every agent create, claim, move and release, as before", () => {
  for (const setting of [undefined, "", "  "]) {
    const dir = seeded();
    assert.equal(tool(dir, "create", { title: "new" }, HAND, setting).refused, false);
    assert.equal(tool(dir, "claim", { card: "001" }, HAND, setting).refused, false);
    assert.equal(tool(dir, "move", { card: "001", to: "review" }, HAND, setting).refused, false);
    assert.equal(tool(dir, "release", { card: "001" }, HAND, setting).refused, false);
    const list = tool(dir, "list", {}, HAND, setting);
    assert.equal(list.data.control, undefined);
    assert.doesNotMatch(list.text, /controlled by/);
  }
});

test("row: an agent on the list creates, claims, moves and releases", () => {
  const dir = seeded();
  assert.equal(tool(dir, "create", { title: "new" }, BOSS, BOSS).text, "Created 004 in backlog.");
  assert.match(tool(dir, "claim", { card: "001" }, BOSS, BOSS).text, /^Claimed 001/);
  assert.equal(tool(dir, "move", { card: "001", to: "review" }, BOSS, BOSS).text, "Moved 001 to review.");
  // A controller returns another agent's card to Ready.
  assert.equal(tool(dir, "release", { card: "003" }, BOSS, `${HAND}, ${BOSS}`).text, "Released 003 to ready.");
  assert.deepEqual(tool(dir, "list", {}, BOSS, BOSS).data.control, { board: "PiCode", controllers: [BOSS], you: true });
});

test("row: an agent off the list is refused create, claim, move and release, and the store is untouched", () => {
  const dir = seeded();
  const before = cardsNow(dir);
  const asks = { create: "create the card", claim: "put the card in Doing", move: "move the card", release: "return the card to Ready" };
  const calls = { create: { title: "new" }, claim: { card: "001" }, move: { card: "001", to: "review" }, release: { card: "003" } };
  for (const [name, args] of Object.entries(calls)) {
    const out = tool(dir, name, args, HAND, BOSS);
    assert.equal(out.refused, true, name);
    assert.equal(out.text, `Cards on the PiCode board are controlled by ${BOSS}. You can read them (list, next) and write a note on one (comment). Ask it or the person to ${asks[name]}.`);
  }
  assert.equal(cardsNow(dir), before);
  // Several controllers are all named.
  assert.match(tool(dir, "move", { card: "001", to: "review" }, HAND, `${BOSS}, other-1, other-2`).text, new RegExp(`controlled by ${BOSS}, other-1 and other-2\\. .* Ask one of them or the person to move the card\\.$`));
  // The refusal comes first: an unknown card or a missing merge is not what the agent is told.
  assert.match(tool(dir, "move", { card: "999", to: "done" }, HAND, BOSS).text, /^Cards on the PiCode board are controlled by/);
  assert.equal(cardsNow(dir), before);
});

test("row: a holder off the list can neither renew nor release its card", () => {
  const dir = seeded(); // card 003 is held by a1, lease valid
  const before = cardsNow(dir);
  assert.match(tool(dir, "claim", { card: "003", lease_min: 120 }, "a1", BOSS).text, /^Cards on the PiCode board are controlled by .* put the card in Doing\.$/);
  assert.match(tool(dir, "release", { card: "003" }, "a1", BOSS).text, /return the card to Ready\.$/);
  assert.equal(cardsNow(dir), before);
});

test("row: an agent off the list cannot open a decision card; it notes instead", () => {
  const dir = seeded();
  const before = cardsNow(dir);
  assert.equal(tool(dir, "create", { title: "Ship on Friday?", labels: ["decision"] }, HAND, BOSS).refused, true);
  assert.equal(tool(dir, "move", { card: "001", to: "blocked" }, HAND, BOSS).refused, true);
  assert.equal(cardsNow(dir), before);
  assert.equal(tool(dir, "comment", { card: "001", text: "Needs a decision: ship on Friday?" }, HAND, BOSS).text, "Noted on 001.");
});

test("row: any agent reads and notes whatever the list says, and list and next say who controls", () => {
  const dir = seeded();
  const list = tool(dir, "list", { column: "ready" }, HAND, BOSS);
  assert.equal(list.refused, false);
  assert.equal(list.data.cards.length, 1);
  assert.deepEqual(list.data.control, { board: "PiCode", controllers: [BOSS], you: false });
  assert.match(list.text, new RegExp(`^001 \\[ready\\] first .*\\nCards on the PiCode board are controlled by ${BOSS}\\. You can read them \\(list, next\\) and write a note on one \\(comment\\)\\.$`));
  const next = tool(dir, "next", {}, HAND, BOSS);
  assert.equal(next.data.card.id, "001");
  assert.match(next.text, /controlled by/);
  assert.equal(tool(dir, "next", { labels: ["nope"] }, HAND, BOSS).text, `No ready card.\nCards on the PiCode board are controlled by ${BOSS}. You can read them (list, next) and write a note on one (comment).`);
  const note = tool(dir, "comment", { card: "003", text: "Halfway." }, HAND, BOSS);
  assert.equal(note.refused, false);
  const last = JSON.parse(stored(dir)).boards[WS].cards["003"].history.at(-1);
  assert.deepEqual([last.by, last.event], [HAND, "note: Halfway."]);
  // A controller's list carries no aside.
  assert.doesNotMatch(tool(dir, "list", {}, BOSS, BOSS).text, /controlled by/);
});

test("row: the person on the page creates, moves, notes and releases whatever the list says", async (t) => {
  const dir = seeded();
  const all = { [BOSS]: { name: "admin", cli: "claude-code", state: "idle", running: true }, a1: { name: "Kepler", cli: "codex", state: "working", running: true }, x: { name: "Elsewhere", cli: "pi", state: "idle", running: true } };
  setControllers(dir, `${BOSS}, gone-1`);
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", onSync: async () => {}, agents: async () => all }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = async (path, body) => (await fetch(url + path, { method: "POST", body: JSON.stringify(body) })).status;
  assert.equal(await post("/card", { title: "from the page" }), 200);
  assert.equal(await post("/move", { card: "001", to: "doing" }), 200);
  assert.equal(await post("/comment", { card: "001", text: "mine" }), 200);
  assert.equal(await post("/release", { card: "003" }), 200);
  const cards = JSON.parse(stored(dir)).boards[WS].cards;
  assert.deepEqual([cards["001"].column, cards["003"].column, cards["004"].title], ["doing", "ready", "from the page"]);
  // The page learns who controls, with the names it can show.
  const board = await (await fetch(url + "/board")).json();
  assert.deepEqual(board.settings[WS].controllers, [BOSS, "gone-1"]);
  // A controller is joined even when no card names it; a1 held 003 until the release above.
  assert.deepEqual(Object.keys(board.agents), [BOSS]);
});

test("row: the dispatch pass files and marks a ready card whatever the list says", async () => {
  for (const controllers of ["", BOSS]) {
    const dir = seeded();
    setControllers(dir, controllers);
    setSettings(dir, WS, { dispatch_template: "tpl-1" });
    const asked = [];
    const call = async (path, opts) => {
      if (path === "/api/ext/v1/workspaces") return { workspaces: [{ id: "real", extensionOn: false }, { id: WS, name: "PiCode", extensionOn: true }] };
      asked.push(opts.body);
      return { dispatch: { status: "launched", agentId: HAND } };
    };
    await dispatchPass({ dataDir: dir, call });
    assert.deepEqual(asked.map((b) => [b.card, b.workspaceId, b.template]), [["001", WS, "tpl-1"]]);
    const card = JSON.parse(stored(dir)).boards[WS].cards["001"];
    assert.equal(card.history.at(-1).event, `dispatch: launched ${HAND}`);
    assert.equal(card.column, "ready");
    // A second pass does not dispatch the card again.
    await dispatchPass({ dataDir: dir, call });
    assert.equal(asked.length, 1);
    // The agent it launched is an agent like any other: off the list it notes, on an open board it claims.
    assert.equal(tool(dir, "claim", { card: "001" }, HAND, controllers).refused, controllers !== "");
    assert.equal(tool(dir, "comment", { card: "001", text: "Started." }, HAND, controllers).refused, false);
  }
});

// One board per workspace (slice S5). One test per row of the table in
// docs/plans/board-extension.md, "S5: one board per workspace".
const OTHER = "ws-site";
const card = (id, title, more = {}) => ({ id, title, body: "", source: null, labels: [], priority: "medium", column: "backlog", assignee: null, blockedBy: [], updatedAt: NOW, history: [], ...more });
// Two workspaces with a board each: PiCode (the seed) and Site.
function two() {
  const store = seed();
  store.boards[OTHER] = { id: OTHER, name: "Site", workspace: OTHER, seq: 1, cards: { "001": card("001", "site card", { column: "ready" }) } };
  const dir = tmp(); save(dir, store); return dir;
}
// The store of an install from before 0.8.0: one board, "main", no workspace.
function old(cards = 3) {
  const store = seed();
  const b = store.boards[WS];
  delete store.boards[WS];
  store.boards.main = { id: "main", name: "main", seq: cards, cards: Object.fromEntries(Object.entries(b.cards).slice(0, cards)) };
  return store;
}
const ON1 = [{ id: WS, name: "PiCode" }];
const ON2 = [{ id: WS, name: "PiCode" }, { id: OTHER, name: "Site" }];

test("row: a call with no board lands on the board of its caller's workspace", () => {
  const dir = two();
  const mine = tool(dir, "list", {}, "a1", undefined, OTHER);
  assert.deepEqual(mine.data.cards.map((c) => c.title), ["site card"]);
  assert.equal(tool(dir, "next", {}, "a1", undefined, OTHER).data.card.title, "site card");
  assert.equal(tool(dir, "create", { title: "second" }, "a1", undefined, OTHER).text, "Created 002 in backlog.");
  assert.match(tool(dir, "claim", { card: "001" }, "a1", undefined, OTHER).text, /^Claimed 001/);
  const store = JSON.parse(stored(dir));
  assert.equal(store.boards[OTHER].cards["001"].column, "doing");
  // The other workspace's card 001 is untouched, and so is its count.
  assert.deepEqual([store.boards[WS].cards["001"].column, Object.keys(store.boards[WS].cards).length], ["ready", 3]);
});

test("row: a workspace with no board yet reads none, and its first card makes the board", () => {
  const dir = seeded();
  assert.equal(tool(dir, "list", {}, "a1", undefined, OTHER).text, "No cards.");
  assert.equal(tool(dir, "next", {}, "a1", undefined, OTHER).text, "No ready card.");
  assert.match(tool(dir, "claim", { card: "001" }, "a1", undefined, OTHER).text, /^Unknown card 001/);
  assert.equal(tool(dir, "create", { title: "first here" }, "a1", undefined, OTHER).text, "Created 001 in backlog.");
  const b = JSON.parse(stored(dir)).boards[OTHER];
  assert.deepEqual([b.id, b.workspace, Object.keys(b.cards)], [OTHER, OTHER, ["001"]]);
});

test("row: another workspace's board only when the call names it, by id or by name, and the controllers rule holds there", () => {
  const dir = two();
  assert.deepEqual(tool(dir, "list", { board: WS }, "a1", undefined, OTHER).data.cards.map((c) => c.id), ["001", "002", "003"]);
  assert.deepEqual(tool(dir, "list", { board: "picode" }, "a1", undefined, OTHER).data.cards.map((c) => c.id), ["001", "002", "003"]);
  assert.equal(tool(dir, "comment", { board: "PiCode", card: "001", text: "from the site" }, "a1", BOSS, OTHER).text, "Noted on 001.");
  const before = cardsNow(dir);
  assert.match(tool(dir, "move", { board: "PiCode", card: "001", to: "review" }, "a1", BOSS, OTHER).text, /^Cards on the PiCode board are controlled by/);
  assert.equal(cardsNow(dir), before);
  assert.equal(tool(dir, "move", { board: "PiCode", card: "001", to: "review" }, BOSS, BOSS, OTHER).text, "Moved 001 to review.");
  assert.equal(JSON.parse(stored(dir)).boards[OTHER].cards["001"].column, "ready");
});

test("row: a board nobody has, or a name two boards share, is refused with the boards there are", () => {
  const dir = two();
  const before = cardsNow(dir);
  for (const name of ["list", "next", "create", "claim", "move", "comment", "release"]) {
    const out = tool(dir, name, { board: "nope", card: "001", title: "x", to: "ready", text: "x" }, "a1");
    assert.deepEqual([out.refused, out.text], [true, "Unknown board nope. Boards: PiCode, Site."], name);
  }
  assert.equal(cardsNow(dir), before);
  const store = JSON.parse(stored(dir));
  store.boards[OTHER].name = "PiCode";
  assert.equal(findBoard(store, "picode"), null);
  assert.equal(findBoard(store, OTHER), OTHER);
});

test("row: an agent in no workspace must name the board", () => {
  const dir = two();
  const before = cardsNow(dir);
  for (const name of ["list", "next", "create", "claim", "move", "comment", "release"]) {
    const out = tool(dir, name, { card: "001", title: "x", to: "ready", text: "x" }, "a1", undefined, "");
    assert.deepEqual([out.refused, out.text], [true, "This agent is in no workspace, so say which board: pass board with a workspace's name. Boards: PiCode, Site."], name);
  }
  assert.equal(cardsNow(dir), before);
  assert.deepEqual(tool(dir, "list", { board: "Site" }, "a1", undefined, "").data.cards.map((c) => c.title), ["site card"]);
});

test("row: the old board goes to the workspace when only one has the Board on", () => {
  const store = old();
  store.sync = { github: { repo: "o/r" } };
  assert.equal(tidyBoards(store, ON1, NOW), true);
  assert.deepEqual(Object.keys(store.boards), [WS]);
  const b = store.boards[WS];
  assert.deepEqual([b.id, b.name, b.workspace, b.seq, Object.keys(b.cards)], [WS, "PiCode", WS, 3, ["001", "002", "003"]]);
  assert.deepEqual(store.adopted, { board: WS, name: "PiCode", cards: 3, at: NOW });
  assert.equal(store.sync.github.board, WS);
  // Nothing more to do the next time; a renamed workspace renames its board.
  assert.equal(tidyBoards(store, ON1, NOW), false);
  assert.equal(tidyBoards(store, [{ id: WS, name: "COGNIX" }], NOW), true);
  assert.equal(store.boards[WS].name, "COGNIX");
});

test("row: with several workspaces, none, or the host away, the old board waits for the person", () => {
  for (const on of [ON2, [], null]) {
    const store = old();
    assert.equal(tidyBoards(store, on, NOW), false);
    assert.deepEqual([Object.keys(store.boards), store.adopted], [["main"], undefined]);
  }
});

test("row: the person chooses the workspace of the old cards on the page; the page is told once", async (t) => {
  const dir = tmp(); save(dir, old());
  let on = ON2;
  const server = http.createServer(createHandler({ dataDir: dir, secret: "s", onSync: async () => {}, agents: async () => null, workspaces: async () => on }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = async (path, body, secret = "s") => { const r = await fetch(url + path, { method: "POST", headers: { "x-picode-proxy-secret": secret }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  let board = await (await fetch(url + "/board")).json();
  assert.deepEqual([board.workspaces, board.adopted, Object.keys(board.boards)], [ON2, null, ["main"]]);
  assert.equal((await post("/adopt", { workspace: WS }, "wrong"))[0], 403);
  assert.deepEqual(await post("/adopt", { workspace: "ws-off" }), [400, { error: "Choose a workspace the Board is on in." }]);
  assert.deepEqual(await post("/adopt", { workspace: WS }), [200, { ok: true, board: WS }]);
  board = await (await fetch(url + "/board")).json();
  assert.deepEqual([Object.keys(board.boards), board.adopted.name, board.adopted.cards, board.boards[WS].workspace], [[WS], "PiCode", 3, WS]);
  assert.deepEqual(await post("/adopt", { workspace: OTHER }), [400, { error: "These cards already belong to a workspace." }]);
  // The first card on a workspace with no board makes it, from the page too.
  assert.equal((await post("/card", { board: OTHER, title: "site, from the page" }))[0], 200);
  assert.equal((await post("/card", { board: "ws-off", title: "nowhere" }))[1].error, "Unknown board ws-off. Boards: PiCode, Site.");
  const store = JSON.parse(stored(dir));
  assert.deepEqual([store.boards[OTHER].name, store.boards[OTHER].workspace, Object.keys(store.boards[OTHER].cards)], ["Site", OTHER, ["001"]]);
  on = null; // the host away: the page keeps what it has
  assert.equal((await (await fetch(url + "/board")).json()).workspaces, null);
});

test("row: a workspace that already has cards takes the old board; the larger set keeps its numbers", () => {
  // The old board is larger: its cards keep their numbers, the workspace's own go after.
  const a = old();
  a.boards[WS] = { id: WS, name: "PiCode", workspace: WS, seq: 2, cards: { "001": card("001", "made meanwhile"), "002": card("002", "waits for the first", { blockedBy: ["001"] }) } };
  adopt(a, "main", ON1[0], NOW);
  const b = a.boards[WS];
  assert.deepEqual(Object.values(b.cards).map((c) => [c.id, c.title]), [["001", "first"], ["002", "second"], ["003", "third"], ["004", "made meanwhile"], ["005", "waits for the first"]]);
  assert.deepEqual([b.seq, b.cards["005"].blockedBy, b.cards["004"].history.at(-1).event, b.cards["002"].blockedBy], [5, ["004"], "renumbered from 001", ["001"]]);
  // The workspace's own set is larger: it keeps its numbers, the old cards go after.
  const c = old(1);
  c.boards[WS] = { id: WS, name: "PiCode", workspace: WS, seq: 2, cards: { "001": card("001", "mine"), "002": card("002", "mine too") } };
  adopt(c, "main", ON1[0], NOW);
  assert.deepEqual(Object.values(c.boards[WS].cards).map((x) => [x.id, x.title]), [["001", "mine"], ["002", "mine too"], ["003", "first"]]);
  assert.deepEqual([c.adopted.cards, Object.keys(c.boards)], [1, [WS]]);
  assert.throws(() => adopt(c, WS, ON1[0], NOW), /already belong to a workspace/);
});

test("row: a ready card's agent starts in the card's own workspace, and only where the Board is on", async () => {
  const dir = two();
  const store = JSON.parse(stored(dir));
  store.boards.main = { id: "main", name: "main", seq: 1, cards: { "001": card("001", "belongs nowhere yet", { column: "ready" }) } };
  store.boards["ws-off"] = { id: "ws-off", name: "Off", workspace: "ws-off", seq: 1, cards: { "001": card("001", "its workspace is off", { column: "ready" }) } };
  save(dir, store);
  const asked = [];
  const call = async (path, opts) => {
    if (path === "/api/ext/v1/workspaces") return { workspaces: [{ id: WS, name: "PiCode", extensionOn: true }, { id: OTHER, name: "Site", extensionOn: true }, { id: "ws-off", name: "Off", extensionOn: false }] };
    asked.push(opts.body);
    return { dispatch: { status: "filed" }, inbox: "req-" + asked.length };
  };
  for (const k of [WS, OTHER, "main", "ws-off"]) setSettings(dir, k, { dispatch_template: "tpl-1" });
  await dispatchPass({ dataDir: dir, call });
  assert.deepEqual(asked.map((b) => [b.board, b.card, b.workspaceId]), [[WS, "001", WS], [OTHER, "001", OTHER]]);
  const after = JSON.parse(stored(dir));
  assert.deepEqual(after.boards[OTHER].cards["001"].history.at(-1), { at: after.boards[OTHER].cards["001"].history.at(-1).at, by: "board", kind: "dispatch", event: "dispatch: filed for approval", inbox: "req-2" });
  assert.deepEqual([after.boards.main.cards["001"].history, after.boards["ws-off"].cards["001"].history], [[], []]);
});

// Per-board settings (0.9.0, card 028). One test per row of the tables in
// docs/plans/board-extension.md, "S6: each board keeps its own settings".

// What a 0.8.0 install had saved, as the host hands it back (retired).
// auto_dispatch stays the install's: the host never hands it back as retired.
const OLD_VALUES = { controllers: `${BOSS}`, wip_limit: 3, dispatch_template: "tpl-1", github_repo: "o/r" };
const unmoved = (store) => { delete store.settingsMoved; return store; };
const shared = (b) => { const { github_repo, ...rest } = boardSettings(b); return rest; };

test("migration row: one workspace with the Board on takes every value, the repository and its sync", () => {
  const store = unmoved(seed({ sync: { github: { repo: "o/r", board: WS, since: "2026-11-01T00:00:00.000Z", lastOk: NOW, issues: 5, mirrored: 2 } } }));
  assert.equal(moveSettings(store, OLD_VALUES, ON1, NOW), true);
  assert.deepEqual(boardSettings(store.boards[WS]), { github_repo: "o/r", controllers: [BOSS], wip_limit: 3, dispatch_template: "tpl-1" });
  assert.deepEqual(store.boards[WS].sync, { repo: "o/r", since: "2026-11-01T00:00:00.000Z", lastOk: NOW, issues: 5, mirrored: 2 });
  assert.deepEqual(store.settingsMoved, { at: NOW, from: "install", copied: ["controllers", "wip_limit", "dispatch_template", "github_repo"], repoBoard: WS });
  assert.equal(store.sync.github, undefined);
});

test("migration row: several workspaces each take the shared values; the repository goes to the board its issues went to", () => {
  const store = unmoved(JSON.parse(stored(two())));
  store.sync = { github: { repo: "o/r", board: OTHER } };
  moveSettings(store, OLD_VALUES, ON2, NOW);
  assert.deepEqual([shared(store.boards[WS]), shared(store.boards[OTHER])], [shared({ settings: OLD_VALUES }), shared({ settings: OLD_VALUES })]);
  assert.deepEqual([boardSettings(store.boards[WS]).github_repo, boardSettings(store.boards[OTHER]).github_repo], ["", "o/r"]);
  // Nothing recorded: the board holding the repository's cards takes it (the seed's 001 is github:o/r#1).
  const by = unmoved(JSON.parse(stored(two())));
  moveSettings(by, OLD_VALUES, ON2, NOW);
  assert.deepEqual([boardSettings(by.boards[WS]).github_repo, boardSettings(by.boards[OTHER]).github_repo], ["o/r", ""]);
});

test("migration row: with no board to point at, the repository waits for the person, who gives it to one board", async (t) => {
  const store = unmoved(JSON.parse(stored(two())));
  store.boards[WS].cards["001"].source = null;
  moveSettings(store, OLD_VALUES, ON2, NOW);
  assert.equal(store.settingsMoved.repo, "o/r");
  assert.deepEqual(Object.values(store.boards).map((b) => boardSettings(b).github_repo), ["", ""]);
  const dir = tmp(); save(dir, store);
  let synced = 0;
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", onSync: async () => { synced += 1; }, agents: async () => null, workspaces: async () => ON2 }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = async (path, body) => { const r = await fetch(url + path, { method: "POST", body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  assert.deepEqual(await post("/sync-board", { workspace: "ws-off" }), [400, { error: "Choose a workspace the Board is on in." }]);
  assert.deepEqual(await post("/sync-board", { workspace: OTHER }), [200, { ok: true, board: OTHER, repo: "o/r" }]);
  const after = load(dir);
  assert.deepEqual([boardSettings(after.boards[OTHER]).github_repo, after.settingsMoved.repo, after.settingsMoved.repoBoard, synced], ["o/r", undefined, OTHER, 1]);
  assert.deepEqual(await post("/sync-board", { workspace: WS }), [400, { error: "No repository is waiting for a board." }]);
});

test("migration row: the old board from before 0.8.0 takes the values, and gives them to its workspace", () => {
  const store = unmoved(old());
  store.sync = { github: { repo: "o/r" } };
  moveSettings(store, OLD_VALUES, ON2, NOW); // several workspaces: the old board waits for the person
  assert.deepEqual(boardSettings(store.boards.main), boardSettings({ settings: OLD_VALUES }));
  assert.equal(boardSettings(store.boards[WS]).github_repo, "");
  adopt(store, "main", ON2[0], NOW);
  assert.deepEqual(boardSettings(store.boards[WS]), boardSettings({ settings: OLD_VALUES }));
  assert.equal(store.settingsMoved.repoBoard, WS);
});

test("migration row: with the host away it waits, and the tools that control cards say so until it is done", () => {
  const store = unmoved(seed());
  assert.equal(moveSettings(store, OLD_VALUES, null, NOW), false);
  assert.deepEqual([store.settingsMoved, store.boards[WS].settings], [undefined, undefined]);
  const dir = tmp(); save(dir, store);
  const before = cardsNow(dir);
  for (const [name, args] of Object.entries({ create: { title: "x" }, claim: { card: "001" }, move: { card: "001", to: "review" }, release: { card: "003" } })) {
    const out = tool(dir, name, args, BOSS);
    assert.deepEqual([out.refused, out.text], [true, "Board is moving its settings to each workspace's board. Try again in a minute; list, next and comment work meanwhile."], name);
  }
  assert.equal(cardsNow(dir), before);
  assert.equal(tool(dir, "list", {}, HAND).refused, false);
  assert.equal(tool(dir, "comment", { card: "001", text: "still here" }, HAND).refused, false);
});

test("migration row: it runs once; later values and the person's own changes are never overwritten", () => {
  const store = unmoved(seed());
  moveSettings(store, OLD_VALUES, ON1, NOW);
  saveSettings(store, WS, { wip_limit: 5 });
  assert.equal(moveSettings(store, { ...OLD_VALUES, wip_limit: 9 }, ON1, NOW), false);
  assert.equal(boardSettings(store.boards[WS]).wip_limit, 5);
});

test("migration row: a fresh install, or one with nothing saved, gets the defaults and a board for each workspace", () => {
  const store = { boards: {} };
  assert.equal(moveSettings(store, {}, ON2, NOW), true);
  assert.deepEqual(Object.keys(store.boards), [WS, OTHER]);
  assert.deepEqual(boardSettings(store.boards[OTHER]), { github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" });
  assert.deepEqual(store.settingsMoved, { at: NOW, from: "install", copied: [] });
});

test("migration row: a host that cannot hand the old values back makes the move wait", () => {
  assert.equal(settingsToMove({ values: {}, secrets: {} }), null);
  assert.deepEqual(settingsToMove({ values: { github_api: "" }, secrets: {}, retired: { controllers: BOSS, wip_limit: 3, stray: 1 } }), { controllers: BOSS, wip_limit: 3 });
  assert.deepEqual(settingsToMove({ values: {}, retired: {} }), {});
});

// Per-board control: who may move cards on which board.
function boardsWithLists() {
  const dir = two();
  setSettings(dir, WS, { controllers: [BOSS] });
  return dir;
}

test("control row: each board holds its own list; an open board lets every agent", () => {
  const dir = boardsWithLists();
  // HAND on the Site board (no list): allowed.
  assert.match(tool(dir, "claim", { card: "001" }, HAND, undefined, OTHER).text, /^Claimed 001/);
  // HAND on the PiCode board: refused, naming that board and its controllers.
  const out = tool(dir, "move", { card: "001", to: "review" }, HAND, undefined, WS);
  assert.deepEqual([out.refused, out.text], [true, `Cards on the PiCode board are controlled by ${BOSS}. You can read them (list, next) and write a note on one (comment). Ask it or the person to move the card.`]);
  // BOSS on the PiCode board: allowed.
  assert.equal(tool(dir, "move", { card: "001", to: "review" }, BOSS, undefined, WS).text, "Moved 001 to review.");
});

test("control row: an agent reaching another workspace's board is held to that board's list, not its own", () => {
  const dir = boardsWithLists();
  const before = cardsNow(dir);
  const out = tool(dir, "move", { board: "PiCode", card: "001", to: "review" }, HAND, undefined, OTHER);
  assert.match(out.text, new RegExp(`^Cards on the PiCode board are controlled by ${BOSS}\\.`));
  assert.equal(cardsNow(dir), before);
  // The other way round: BOSS controls PiCode only by its list, and the Site board is open to it as to everyone.
  setSettings(dir, OTHER, { controllers: [HAND] });
  assert.match(tool(dir, "create", { board: "Site", title: "x" }, BOSS, undefined, WS).text, /^Cards on the Site board are controlled by worker-/);
  assert.equal(tool(dir, "list", { board: "Site" }, BOSS, undefined, WS).data.control.board, "Site");
});

test("control row: each board counts its own agents at once", () => {
  const dir = two();
  setSettings(dir, WS, { wip_limit: 1 }); // 003 already in Doing
  assert.match(tool(dir, "claim", { card: "001" }, HAND).text, /at its limit of 1/);
  setSettings(dir, OTHER, { wip_limit: 1 });
  assert.match(tool(dir, "claim", { card: "001" }, HAND, undefined, OTHER).text, /^Claimed 001/);
});

test("control row: a board made after the move reads the defaults: every agent, two at once", () => {
  const dir = seeded();
  assert.equal(tool(dir, "create", { title: "first" }, HAND, undefined, OTHER).text, "Created 001 in backlog.");
  assert.deepEqual(boardSettings(load(dir).boards[OTHER]), { github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" });
});

test("settings row: the person saves a board's settings on the page; a bad value is refused with what to fix", async (t) => {
  const dir = two();
  let synced = 0;
  const server = http.createServer(createHandler({ dataDir: dir, secret: "s", onSync: async () => { synced += 1; }, agents: async () => null, workspaces: async () => ON2 }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = async (body, secret = "s") => { const r = await fetch(url + "/settings", { method: "POST", headers: { "x-picode-proxy-secret": secret }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  assert.equal((await post({ workspace: WS, settings: {} }, "wrong"))[0], 403);
  assert.deepEqual(await post({ workspace: "ws-off", settings: {} }), [400, { error: "Choose a workspace the Board is on in." }]);
  const [code, out] = await post({ workspace: WS, settings: { github_repo: "https://github.com/o/r.git", controllers: `${BOSS}, ${BOSS}`, wip_limit: 4, dispatch_template: "tpl-9", auto_dispatch: true } });
  // auto_dispatch is not a board's: the host reads the install's.
  assert.deepEqual([code, out.settings], [200, { github_repo: "o/r", controllers: [BOSS], wip_limit: 4, dispatch_template: "tpl-9" }]);
  assert.equal(synced, 1);
  assert.deepEqual(await post({ workspace: WS, settings: { github_repo: "not a repo" } }), [400, { error: "That isn't a repository, so nothing was saved. Write it as owner/repo, like cognix/picode." }]);
  assert.deepEqual(await post({ workspace: WS, settings: { wip_limit: 0 } }), [400, { error: "Agents working at once is a whole number from 1 to 20." }]);
  assert.deepEqual(await post({ workspace: OTHER, settings: { github_repo: "o/r" } }), [400, { error: "PiCode's board already syncs o/r. A repository's issues go to one board." }]);
  // Each board reads its own.
  const board = await (await fetch(url + "/board")).json();
  assert.deepEqual([board.settings[WS].wip_limit, board.settings[OTHER].wip_limit, board.github[WS].repo, board.github[OTHER].state], [4, 2, "o/r", "off"]);
  // A new repository starts its own sync.
  const s = load(dir); s.boards[WS].sync = { repo: "o/r", lastOk: NOW }; save(dir, s);
  await post({ workspace: WS, settings: { github_repo: "o/other" } });
  assert.equal(load(dir).boards[WS].sync, undefined);
});

test("settings row: dispatch is per board: its own template, none without one; whether it asks is the install's", async () => {
  const dir = two();
  setSettings(dir, OTHER, { dispatch_template: "tpl-site" });
  const asked = [];
  const call = async (path, opts) => {
    if (path === "/api/ext/v1/workspaces") return { workspaces: [{ id: WS, name: "PiCode", extensionOn: true }, { id: OTHER, name: "Site", extensionOn: true }] };
    asked.push(opts.body);
    return { dispatch: { status: "launched", agentId: HAND } };
  };
  await dispatchPass({ dataDir: dir, call });
  assert.deepEqual(asked.map((b) => [b.board, b.template, "auto" in b]), [[OTHER, "tpl-site", false]]);
});

test("settings row: each board mirrors its own repository's notes only", () => {
  const store = seed();
  store.boards[OTHER] = { id: OTHER, name: "Site", workspace: OTHER, seq: 1, cards: { "001": card("001", "site issue", { source: "github:s/x#4", history: [{ at: NOW, by: "a1", event: "note: on site" }] }) } };
  store.boards[WS].cards["001"].history = [{ at: NOW, by: "a1", event: "note: on picode" }];
  assert.deepEqual(mirrorableNotes(store, NOW, 20, WS, "o/r").map((n) => n.ev.event), ["note: on picode"]);
  assert.deepEqual(mirrorableNotes(store, NOW, 20, OTHER, "s/x").map((n) => n.ev.event), ["note: on site"]);
  assert.deepEqual(mirrorableNotes(store, NOW, 20, OTHER, "o/r"), []);
});

test("cleanSettings keeps what the person did not send and caps the limit", () => {
  assert.deepEqual(cleanSettings({ dispatch_template: " tpl " }, { wip_limit: 3, controllers: ["x"] }), { github_repo: "", controllers: ["x"], wip_limit: 3, dispatch_template: "tpl" });
  assert.throws(() => cleanSettings({ wip_limit: 21 }), /1 to 20/);
  assert.throws(() => cleanSettings(null), /Send the board's settings/);
  assert.equal(boardSettings({ settings: { wip_limit: 99 } }).wip_limit, 20);
});

// Closing cards without weakening the merge rule (0.24.0, card 414).
// Decision table (repository board):
//   decision | branch link | artifact link | reason            | outcome
//   no       | yes         | no / yes      | merge <rev>       | Done (not closed)
//   no       | yes         | no / yes      | done: / closed:   | refused (names merge <revision> only)
//   no       | no          | yes           | merge <rev>       | Done (not closed)
//   no       | no          | yes           | done: <outcome>   | Done (not closed)
//   no       | no          | yes           | closed: <why>     | Closed in done (card.closed set)
//   no       | no          | yes           | empty / other     | refused (names merge, done:, closed:)
//   no       | no          | no            | merge <rev>       | Done (not closed)
//   no       | no          | no            | closed: <why>     | Closed in done (card.closed set)
//   no       | no          | no            | done: / empty     | refused (names merge and closed:, not done:)
//   yes      | no          | no / yes      | decided: <answer> | Done (not closed)
//   yes      | no          | no / yes      | closed: <why>     | Closed in done (card.closed set)
//   yes      | yes         | no / yes      | closed: <why>     | refused (names decided: <answer>)
test("decision table: closing repository cards with branch links, artifact links, done: and closed:", () => {
  const ART = { title: "Audit report", archived: false };
  const rows = [
    // Branch link present (with or without artifact): only merge <rev> closes it (probe a).
    { branch: true, artifact: false, reason: "merge a1b2c3d", ok: "done" },
    { branch: true, artifact: false, reason: "done: wrote doc", err: { message: /^Done needs an observed merge: pass reason as in merge <revision>\.$/ } },
    { branch: true, artifact: false, reason: "closed: abandoned", err: { message: /^Done needs an observed merge: pass reason as in merge <revision>\.$/ } },
    { branch: true, artifact: true, reason: "merge a1b2c3d", ok: "done" },
    { branch: true, artifact: true, reason: "done: published report", err: { message: /^Done needs an observed merge: pass reason as in merge <revision>\.$/ } },
    { branch: true, artifact: true, reason: "closed: abandoned", err: { message: /^Done needs an observed merge: pass reason as in merge <revision>\.$/ } },
    // No branch link, at least one artifact link: merge, done:, or closed:.
    { branch: false, artifact: true, reason: "done: published audit", ok: "done" },
    { branch: false, artifact: true, reason: "Done: Case insensitive", ok: "done" },
    { branch: false, artifact: true, reason: "closed: superseded by 415", ok: "closed", why: "superseded by 415" },
    { branch: false, artifact: true, reason: "merge a1b2c3d", ok: "done" },
    { branch: false, artifact: true, reason: "", err: { message: /merge <revision>.*done: <outcome>.*closed: <why>/ } },
    { branch: false, artifact: true, reason: "done:   ", err: { message: /merge <revision>.*done: <outcome>.*closed: <why>/ } },
    // No branch link, no artifact link (url link does not count as artifact): merge or closed: only.
    { branch: false, artifact: false, url: true, reason: "done: linked a url", err: { message: /^Done needs an observed merge or a close reason: pass reason as in merge <revision> or closed: <why>\.$/ } },
    { branch: false, artifact: false, reason: "closed: split into 415 and 416", ok: "closed", why: "split into 415 and 416" },
    { branch: false, artifact: false, reason: "CLOSED: Discarded", ok: "closed", why: "Discarded" },
    { branch: false, artifact: false, reason: "closed:   ", err: /merge <revision> or closed: <why>/ },
    { branch: false, artifact: false, reason: "merge a1b2c3d", ok: "done" },
    // Decision cards: keep decided:, allow closed: only when no branch link.
    { decision: true, branch: false, artifact: false, reason: "decided: keep rule", ok: "done" },
    { decision: true, branch: false, artifact: false, reason: "closed: question moot", ok: "closed", why: "question moot" },
    { decision: true, branch: false, artifact: true, reason: "done: report", err: /decided: <answer>.*closed: <why>/ },
    { decision: true, branch: true, artifact: false, reason: "decided: ship it", ok: "done" },
    { decision: true, branch: true, artifact: false, reason: "closed: abandoned", err: /decided: <answer>/ },
  ];
  for (const r of rows) {
    const s = seed();
    const { card: c } = ops.create(s, { board: WS, title: "case", labels: r.decision ? ["decision"] : [] }, who);
    if (r.branch) ops.link(s, { board: WS, card: c.id, kind: "branch", ref: "feat/code" }, who);
    if (r.artifact) ops.link(s, { board: WS, card: c.id, kind: "artifact", ref: "art-1" }, who, ART);
    if (r.url) ops.link(s, { board: WS, card: c.id, kind: "url", ref: "https://example.com/doc" }, who);
    const label = JSON.stringify(r);
    const run = () => ops.move(s, { board: WS, card: c.id, to: "done", reason: r.reason }, who);
    if (r.err) {
      assert.throws(run, r.err, label);
      assert.equal(c.column, "backlog", label);
      assert.equal(c.closed, undefined, label);
    } else {
      run();
      assert.equal(c.column, "done", label);
      assert.equal(c.history.at(-1).event, `moved to done: ${r.reason}`, label);
      assert.equal(c.history.at(-1).reason, r.reason, label);
      if (r.ok === "closed") {
        assert.deepEqual(c.closed, { reason: r.why, by: who.agent, at: NOW }, label);
      } else {
        assert.equal(c.closed, undefined, label);
      }
    }
  }
});

test("done: and closed: obey board controllers; the person on the page is never restricted (probe b)", async (t) => {
  const { url, dir } = await withServer(t, "");
  const s = seed();
  s.boards[WS].settings = { github_repo: "", controllers: [BOSS], wip_limit: 2, dispatch_template: "" };
  ops.link(s, { board: WS, card: "001", kind: "artifact", ref: "art-1" }, { agent: HAND, now: NOW }, { title: "Spec", archived: false });
  save(dir, s);
  const before = cardsNow(dir);
  // Non-controller agent is refused both closed: and done:, store untouched.
  for (const [cardId, reason] of [["001", "done: spec approved"], ["001", "closed: abandoned"], ["002", "closed: duplicate"]]) {
    const out = tool(dir, "move", { card: cardId, to: "done", reason }, HAND);
    assert.equal(out.refused, true, reason);
    assert.match(out.text, new RegExp(`^Cards on the PiCode board are controlled by ${BOSS}\\.`));
  }
  assert.equal(cardsNow(dir), before);
  // Controller succeeds with done: (artifact-linked) and closed: (branchless).
  assert.equal(tool(dir, "move", { card: "001", to: "done", reason: "done: spec approved" }, BOSS).refused, false);
  assert.equal(load(dir).boards[WS].cards["001"].closed, undefined);
  assert.equal(tool(dir, "move", { card: "002", to: "done", reason: "closed: duplicate of 001" }, BOSS).refused, false);
  assert.deepEqual(load(dir).boards[WS].cards["002"].closed.reason, "duplicate of 001");
  // Person via the page can close with closed: and done: regardless of controllers.
  const r = await fetch(new URL("/move", url), { method: "POST", body: JSON.stringify({ board: WS, card: "003", to: "done", reason: "closed: superseded" }) });
  assert.equal(r.status, 200);
  assert.deepEqual(load(dir).boards[WS].cards["003"].closed, { reason: "superseded", by: "owner (page)", at: load(dir).boards[WS].cards["003"].closed.at });
});

test("closed state persists in SQLite, distinguishes list output from done, and clears when moved out of done", () => {
  const dir = seeded();
  const out = tool(dir, "move", { card: "002", to: "done", reason: "closed: split\ninto two" }, BOSS);
  assert.equal(out.refused, false, out.text);
  assert.equal(out.data.card.column, "done");
  assert.equal(out.data.card.closed.reason, "split\ninto two");
  assert.equal(tool(dir, "move", { card: "001", to: "done", reason: "merge a1b2c3d" }, BOSS).refused, false);

  // list marks closed cards as [closed], never [done], and flattens newlines.
  const listed = tool(dir, "list", { column: "done" }, BOSS);
  const lines = listed.text.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^001 \[done\] first /);
  assert.match(lines[1], /^002 \[closed\] second \(.*; closed: split into two\)$/);
  assert.equal(listed.data.cards[0].closed, undefined);
  assert.equal(listed.data.cards[1].closed.reason, "split\ninto two");

  // Moving back out of done (via move or release) clears card.closed.
  assert.equal(tool(dir, "move", { card: "002", to: "ready" }, BOSS).refused, false);
  assert.equal(load(dir).boards[WS].cards["002"].closed, undefined);
  assert.equal(tool(dir, "list", { column: "ready" }, BOSS).data.cards[0].closed, undefined);

  assert.equal(tool(dir, "move", { card: "002", to: "done", reason: "closed: dropped again" }, BOSS).refused, false);
  assert.equal(load(dir).boards[WS].cards["002"].closed.reason, "dropped again");
  assert.equal(tool(dir, "release", { card: "002" }, BOSS).refused, false);
  assert.equal(load(dir).boards[WS].cards["002"].closed, undefined);

  // Closing again and later landing a merge clears closed state.
  assert.equal(tool(dir, "move", { card: "002", to: "done", reason: "closed: temp" }, BOSS).refused, false);
  assert.equal(tool(dir, "move", { card: "002", to: "done", reason: "merge f00ba47" }, BOSS).refused, false);
  assert.equal(load(dir).boards[WS].cards["002"].closed, undefined);
});

test("a branch linked after closed: is refused until reopened, and a move racing a link stays consistent (probe d)", async (t) => {
  const dir = seeded();
  assert.equal(tool(dir, "move", { card: "001", to: "done", reason: "closed: abandoned" }, BOSS).refused, false);
  const before = cardsNow(dir);
  // Direct branch link on a closed card is refused.
  const bad = runTool(load(dir), { protocol: "picode-tools/1", capability: "board", tool: "link",
    arguments: { card: "001", kind: "branch", ref: "feat/late" }, context: { agent: HAND, workspace: WS } }, NOW);
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /001 is closed; move it out of Done before linking a branch/);
  assert.equal(cardsNow(dir), before);

  // Reopening clears closed, permits the branch link, and then forbids closed:/done:.
  assert.equal(tool(dir, "move", { card: "001", to: "doing" }, BOSS).refused, false);
  const s = load(dir);
  ops.link(s, { board: WS, card: "001", kind: "branch", ref: "feat/late" }, { agent: HAND, now: NOW });
  save(dir, s);
  assert.equal(tool(dir, "move", { card: "001", to: "done", reason: "closed: abandoned" }, BOSS).refused, true);

  // HTTP race 1: /tool link (kind: agent with a live branch, paused on async stream lookup) racing POST /move (closed:).
  let releaseStream;
  const gate = new Promise((r) => { releaseStream = r; });
  const server = http.createServer(createHandler({
    dataDir: dir, secret: "", toolKey: "k", onSync: async () => {},
    agentFind: async () => ({ id: HAND, name: "Worker", running: true, workspaceId: WS }),
    streams: async () => { await gate; return [{ workspaceId: WS, agentId: HAND, branch: "feat/raced", running: true }]; },
  }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Start the agent link on card 002; while it awaits streams(), close card 002 via POST /move.
  const linking = fetch(base + "/tool", { method: "POST", headers: { "x-board-tool-key": "k" },
    body: JSON.stringify({ protocol: "picode-tools/1", capability: "board", tool: "link",
      arguments: { card: "002", kind: "agent", ref: "Worker" }, context: { agent: BOSS, workspace: WS } }) }).then((r) => r.json());
  const moved = await fetch(base + "/move", { method: "POST",
    body: JSON.stringify({ board: WS, card: "002", to: "done", reason: "closed: abandoned in race" }) });
  assert.equal(moved.status, 200);
  releaseStream();
  await linking;
  const c2 = load(dir).boards[WS].cards["002"];
  assert.equal(c2.column, "done");
  assert.ok(c2.closed, "card 002 remains closed");
  assert.equal((c2.links ?? []).some((l) => l.kind === "branch"), false, "raced agent link never attaches a branch to a closed card");

  // HTTP race 2: concurrent POST /link (branch) and POST /move (closed:) on card 003.
  const [rMove, rLink] = await Promise.all([
    fetch(base + "/move", { method: "POST", body: JSON.stringify({ board: WS, card: "003", to: "done", reason: "closed: raced" }) }),
    fetch(base + "/link", { method: "POST", body: JSON.stringify({ board: WS, card: "003", kind: "branch", ref: "feat/race-3" }) }),
  ]);
  assert.deepEqual([rMove.status, rLink.status].sort(), [200, 400]);
  const c3 = load(dir).boards[WS].cards["003"];
  const c3HasBranch = (c3.links ?? []).some((l) => l.kind === "branch");
  assert.equal(Boolean(c3.closed && c3HasBranch), false, "card never ends up both closed and branch-linked");
});

test("repository card closed via done: (artifact outcome) refuses branch attachment and raced agent-branch links until reopened", async (t) => {
  const dir = seeded();
  const s = load(dir);
  ops.link(s, { board: WS, card: "001", kind: "artifact", ref: "art-1" }, { agent: HAND, now: NOW }, { title: "Audit", archived: false });
  ops.link(s, { board: WS, card: "002", kind: "artifact", ref: "art-2" }, { agent: HAND, now: NOW }, { title: "Spec", archived: false });
  save(dir, s);

  // Direct branch link after done: outcome is refused until reopened.
  assert.equal(tool(dir, "move", { card: "001", to: "done", reason: "done: audit published" }, BOSS).refused, false);
  const late = runTool(load(dir), { protocol: "picode-tools/1", capability: "board", tool: "link",
    arguments: { card: "001", kind: "branch", ref: "feat/unmerged" }, context: { agent: HAND, workspace: WS } }, NOW);
  assert.equal(late.result.isError, true);
  assert.match(late.result.content[0].text, /001 was closed without a merge; move it out of Done before linking a branch/);
  assert.equal((load(dir).boards[WS].cards["001"].links ?? []).some((l) => l.kind === "branch"), false);

  // Reopening permits linking a branch, and then forbids done: again.
  assert.equal(tool(dir, "move", { card: "001", to: "doing" }, BOSS).refused, false);
  const sOpen = load(dir);
  ops.link(sOpen, { board: WS, card: "001", kind: "branch", ref: "feat/unmerged" }, { agent: HAND, now: NOW });
  save(dir, sOpen);
  assert.equal(tool(dir, "move", { card: "001", to: "done", reason: "done: audit published" }, BOSS).refused, true);

  // Concurrent /tool agent link paused on streams() while POST /move commits done: on card 002.
  let started, releaseStream;
  const onStreams = new Promise((r) => { started = r; });
  const gate = new Promise((r) => { releaseStream = r; });
  const server = http.createServer(createHandler({
    dataDir: dir, secret: "", toolKey: "k", onSync: async () => {},
    agentFind: async () => ({ id: HAND, name: "Worker", running: true, workspaceId: WS }),
    streams: async () => { started(); await gate; return [{ workspaceId: WS, agentId: HAND, branch: "feat/raced-done", running: true }]; },
  }));
  t.after(() => { releaseStream?.(); server.close(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const linking = fetch(base + "/tool", { method: "POST", headers: { "x-board-tool-key": "k" },
    body: JSON.stringify({ protocol: "picode-tools/1", capability: "board", tool: "link",
      arguments: { card: "002", kind: "agent", ref: "Worker" }, context: { agent: BOSS, workspace: WS } }) }).then((r) => r.json());
  await onStreams;
  const moved = await fetch(base + "/move", { method: "POST",
    body: JSON.stringify({ board: WS, card: "002", to: "done", reason: "done: spec published" }) });
  assert.equal(moved.status, 200);
  releaseStream();
  await linking;
  const c2 = load(dir).boards[WS].cards["002"];
  assert.equal(c2.column, "done");
  assert.equal((c2.links ?? []).some((l) => l.kind === "branch"), false, "raced agent link never attaches an unmerged branch to a done: card");
});

test("claiming an unleased closed card transitions it to Doing and clears closed; in-place renewal does not", () => {
  const dir = seeded();
  // Card 001 is unleased: close it, then claim it -> moves to doing and clears closed.
  assert.equal(tool(dir, "move", { card: "001", to: "done", reason: "closed: duplicate" }, BOSS).refused, false);
  assert.ok(load(dir).boards[WS].cards["001"].closed);
  const claimed = tool(dir, "claim", { card: "001" }, BOSS);
  assert.equal(claimed.refused, false, claimed.text);
  const c1 = load(dir).boards[WS].cards["001"];
  assert.equal(c1.column, "doing");
  assert.equal(c1.closed, undefined);
  assert.match(tool(dir, "list", { column: "doing" }, BOSS).text, /001 \[doing\] first/);
  // Branch linking now works on the reopened Doing card.
  const s = load(dir);
  ops.link(s, { board: WS, card: "001", kind: "branch", ref: "feat/reclaimed" }, { agent: BOSS, now: NOW });
  save(dir, s);
  assert.equal(load(dir).boards[WS].cards["001"].links[0].ref, "feat/reclaimed");

  // In-place lease renewal on a card already held by a1 that was closed while lease remained active keeps column=done and closed intact.
  assert.equal(tool(dir, "move", { card: "003", to: "done", reason: "closed: paused" }, "a1").refused, false);
  assert.equal(tool(dir, "claim", { card: "003", lease_min: 30 }, "a1").refused, false);
  const c3 = load(dir).boards[WS].cards["003"];
  assert.equal(c3.column, "done");
  assert.equal(c3.closed?.reason, "paused");
});

test("doneWithoutMerge keys on the recorded closure reason, not current labels (edit or GitHub label sync)", () => {
  const dir = seeded();
  const s = load(dir);
  ops.link(s, { board: WS, card: "002", kind: "artifact", ref: "art-1" }, { agent: HAND, now: NOW }, { title: "Report", archived: false });
  ops.move(s, { board: WS, card: "002", to: "done", reason: "done: report published" }, { agent: BOSS, now: NOW });
  // Temporarily adding the decision label cannot allow attaching a branch to a done: artifact closure.
  ops.edit(s, { board: WS, card: "002", labels: ["decision"] }, { agent: BOSS, now: NOW });
  assert.throws(() => ops.link(s, { board: WS, card: "002", kind: "branch", ref: "feat/sneak" }, { agent: HAND, now: NOW }),
    /002 was closed without a merge; move it out of Done before linking a branch/);
  ops.edit(s, { board: WS, card: "002", labels: [] }, { agent: BOSS, now: NOW });
  assert.equal((s.boards[WS].cards["002"].links ?? []).some((l) => l.kind === "branch"), false);

  // Actual decision card closed with decided: <answer> still permits branch links even if decision label is later removed.
  const { card: dec } = ops.create(s, { board: WS, title: "Question?", labels: ["decision"] }, { agent: BOSS, now: NOW });
  ops.move(s, { board: WS, card: dec.id, to: "done", reason: "decided: option A" }, { agent: BOSS, now: NOW });
  ops.edit(s, { board: WS, card: dec.id, labels: [] }, { agent: BOSS, now: NOW });
  ops.link(s, { board: WS, card: dec.id, kind: "branch", ref: "feat/decided" }, { agent: HAND, now: NOW });
  assert.equal(dec.links.some((l) => l.kind === "branch"), true);
  save(dir, s);
});

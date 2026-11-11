// Board rules and page endpoints: node --test examples/extensions/board/rules.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ops, load, save, parseControllers, mayControl, COLUMNS } from "./rules.mjs";
import { createHandler, agentsOnCards, githubView, dispatchWorkspace, dispatchPass } from "./process.mjs";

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

test("the holder claiming again renews the lease; another agent is still refused", () => {
  const store = seed();
  const card = store.boards.main.cards["003"];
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
  const card = store.boards.main.cards["003"];
  card.assignee.leaseUntil = new Date(Date.now() - 60000).toISOString();
  const again = ops.claim(store, { card: "003" }, { ...who, agent: "a1" });
  assert.equal(again.history.at(-1).event, "claimed for 45m");
  assert.equal(again.column, "doing");
});

test("a decision card closes with its answer, any other card still needs the merge", () => {
  const store = seed();
  store.boards.main.cards["001"].labels = ["decision"];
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

test("GET /board joins only the agents the cards name, and says null when the host has none", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "board-test-"));
  const all = { a1: { name: "Kepler", cli: "claude-code", state: "working", running: true }, other: { name: "Elsewhere", cli: "codex", state: "idle", running: true } };
  let answer = all;
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", onSync: async () => {}, agents: async () => answer }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/board";
  save(dir, seed());
  const body = await (await fetch(url)).json();
  assert.deepEqual(body.agents, { a1: all.a1 });
  assert.equal(body.github.state, "off");
  answer = null;
  assert.equal((await (await fetch(url)).json()).agents, null);
});

test("agentsOnCards keeps the holder and the history's authors", () => {
  const store = seed();
  store.boards.main.cards["001"].history = [{ at: NOW, by: "writer", event: "note: x" }, { at: NOW, by: "owner (page)", event: "created" }];
  const all = { a1: { name: "A" }, writer: { name: "W" }, unused: { name: "U" } };
  assert.deepEqual(Object.keys(agentsOnCards(store, all)).sort(), ["a1", "writer"]);
  assert.equal(agentsOnCards(store, null), null);
});

test("githubView says off, ok or stopped with the reason", () => {
  const store = seed();
  const idle = { providers: [], lastError: null, lastOk: null };
  assert.deepEqual(githubView(store, idle), { state: "off" });
  const settings = githubView(store, { ...idle, lastError: "settings: GET /api/ext/v1/settings answered 500" });
  assert.equal(settings.state, "stopped");
  assert.equal(settings.why, "settings");
  assert.equal(settings.repo, "o/r", "the repository comes from a synced card when the settings are unreadable");
  assert.equal(githubView(store, { ...idle, lastError: "github: Bad credentials", lastErrorCode: "auth" }).why, "token");
  assert.equal(githubView(store, { ...idle, lastError: "github: 502", lastErrorCode: "http" }).why, "github");
  store.sync = { github: { repo: "o/r", lastOk: NOW, issues: 7 } };
  assert.deepEqual(githubView(store, { providers: [{ id: "github:o/r" }], lastError: null, lastOk: NOW }), { state: "ok", repo: "o/r", lastOk: NOW, issues: 7 });
});

test("dispatch goes only to a workspace the Board is on in", () => {
  assert.equal(dispatchWorkspace([{ id: "real", extensionOn: false }, { id: "smoke", extensionOn: true }]), "smoke");
  assert.equal(dispatchWorkspace([{ id: "real", extensionOn: false }]), null);
  assert.equal(dispatchWorkspace(undefined), null);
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
  assert.equal(s.id, "board");
  assert.equal((await fetch(new URL("/nope", url))).status, 404);
});

test("load repairs a corrupt store file", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-test-"));
  writeFileSync(join(dir, "boards.json"), "{not json");
  assert.deepEqual(load(dir), { boards: {} });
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
const EXECUTE = fileURLToPath(new URL("./execute.mjs", import.meta.url));
const BOSS = "admin-7be757ca9efe5c94", HAND = "worker-0a1b2c3d4e5f6a7b";

// One real tool call: the request the host writes on the executor's stdin.
function tool(dir, name, args, agent, controllers) {
  const req = { protocol: "picode-tools/1", capability: "board", tool: name, arguments: args, context: { dataDir: dir, agent }, settings: controllers === undefined ? {} : { controllers } };
  const run = spawnSync(process.execPath, [EXECUTE], { input: JSON.stringify(req), encoding: "utf8" });
  const out = JSON.parse(run.stdout);
  return { text: out.content[0].text, refused: !!out.isError, data: out.structuredContent };
}
const seeded = () => { const dir = mkdtempSync(join(tmpdir(), "board-test-")); save(dir, seed()); return dir; };
const stored = (dir) => readFileSync(join(dir, "boards.json"), "utf8");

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
  assert.deepEqual(tool(dir, "list", {}, BOSS, BOSS).data.control, { controllers: [BOSS], you: true });
});

test("row: an agent off the list is refused create, claim, move and release, and the store is untouched", () => {
  const dir = seeded();
  const before = stored(dir);
  const asks = { create: "create the card", claim: "put the card in Doing", move: "move the card", release: "return the card to Ready" };
  const calls = { create: { title: "new" }, claim: { card: "001" }, move: { card: "001", to: "review" }, release: { card: "003" } };
  for (const [name, args] of Object.entries(calls)) {
    const out = tool(dir, name, args, HAND, BOSS);
    assert.equal(out.refused, true, name);
    assert.equal(out.text, `Cards on this board are controlled by ${BOSS}. You can read them (list, next) and write a note on one (comment). Ask it or the person to ${asks[name]}.`);
  }
  assert.equal(stored(dir), before);
  // Several controllers are all named.
  assert.match(tool(dir, "move", { card: "001", to: "review" }, HAND, `${BOSS}, other-1, other-2`).text, new RegExp(`controlled by ${BOSS}, other-1 and other-2\\. .* Ask one of them or the person to move the card\\.$`));
  // The refusal comes first: an unknown card or a missing merge is not what the agent is told.
  assert.match(tool(dir, "move", { card: "999", to: "done" }, HAND, BOSS).text, /^Cards on this board are controlled by/);
  assert.equal(stored(dir), before);
});

test("row: a holder off the list can neither renew nor release its card", () => {
  const dir = seeded(); // card 003 is held by a1, lease valid
  const before = stored(dir);
  assert.match(tool(dir, "claim", { card: "003", lease_min: 120 }, "a1", BOSS).text, /^Cards on this board are controlled by .* put the card in Doing\.$/);
  assert.match(tool(dir, "release", { card: "003" }, "a1", BOSS).text, /return the card to Ready\.$/);
  assert.equal(stored(dir), before);
});

test("row: an agent off the list cannot open a decision card; it notes instead", () => {
  const dir = seeded();
  const before = stored(dir);
  assert.equal(tool(dir, "create", { title: "Ship on Friday?", labels: ["decision"] }, HAND, BOSS).refused, true);
  assert.equal(tool(dir, "move", { card: "001", to: "blocked" }, HAND, BOSS).refused, true);
  assert.equal(stored(dir), before);
  assert.equal(tool(dir, "comment", { card: "001", text: "Needs a decision: ship on Friday?" }, HAND, BOSS).text, "Noted on 001.");
});

test("row: any agent reads and notes whatever the list says, and list and next say who controls", () => {
  const dir = seeded();
  const list = tool(dir, "list", { column: "ready" }, HAND, BOSS);
  assert.equal(list.refused, false);
  assert.equal(list.data.cards.length, 1);
  assert.deepEqual(list.data.control, { controllers: [BOSS], you: false });
  assert.match(list.text, new RegExp(`^001 \\[ready\\] first .*\\nCards on this board are controlled by ${BOSS}\\. You can read them \\(list, next\\) and write a note on one \\(comment\\)\\.$`));
  const next = tool(dir, "next", {}, HAND, BOSS);
  assert.equal(next.data.card.id, "001");
  assert.match(next.text, /controlled by/);
  assert.equal(tool(dir, "next", { labels: ["nope"] }, HAND, BOSS).text, `No ready card.\nCards on this board are controlled by ${BOSS}. You can read them (list, next) and write a note on one (comment).`);
  const note = tool(dir, "comment", { card: "003", text: "Halfway." }, HAND, BOSS);
  assert.equal(note.refused, false);
  const last = JSON.parse(stored(dir)).boards.main.cards["003"].history.at(-1);
  assert.deepEqual([last.by, last.event], [HAND, "note: Halfway."]);
  // A controller's list carries no aside.
  assert.doesNotMatch(tool(dir, "list", {}, BOSS, BOSS).text, /controlled by/);
});

test("row: the person on the page creates, moves, notes and releases whatever the list says", async (t) => {
  const dir = seeded();
  const all = { [BOSS]: { name: "admin", cli: "claude-code", state: "idle", running: true }, a1: { name: "Kepler", cli: "codex", state: "working", running: true }, x: { name: "Elsewhere", cli: "pi", state: "idle", running: true } };
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", onSync: async () => {}, agents: async () => all, controllers: () => [BOSS, "gone-1"] }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = async (path, body) => (await fetch(url + path, { method: "POST", body: JSON.stringify(body) })).status;
  assert.equal(await post("/card", { title: "from the page" }), 200);
  assert.equal(await post("/move", { card: "001", to: "doing" }), 200);
  assert.equal(await post("/comment", { card: "001", text: "mine" }), 200);
  assert.equal(await post("/release", { card: "003" }), 200);
  const cards = JSON.parse(stored(dir)).boards.main.cards;
  assert.deepEqual([cards["001"].column, cards["003"].column, cards["004"].title], ["doing", "ready", "from the page"]);
  // The page learns who controls, with the names it can show.
  const board = await (await fetch(url + "/board")).json();
  assert.deepEqual(board.controllers, [BOSS, "gone-1"]);
  // A controller is joined even when no card names it; a1 held 003 until the release above.
  assert.deepEqual(Object.keys(board.agents), [BOSS]);
});

test("row: the dispatch pass files and marks a ready card whatever the list says", async () => {
  for (const controllers of ["", BOSS]) {
    const dir = seeded();
    const asked = [];
    const call = async (path, opts) => {
      if (path === "/api/ext/v1/workspaces") return { workspaces: [{ id: "real", extensionOn: false }, { id: "smoke", extensionOn: true }] };
      asked.push(opts.body);
      return { dispatch: { status: "launched", agentId: HAND } };
    };
    await dispatchPass({ dataDir: dir, call, settings: async () => ({ values: { dispatch_template: "tpl-1", controllers } }) });
    assert.deepEqual(asked.map((b) => [b.card, b.workspaceId, b.template]), [["001", "smoke", "tpl-1"]]);
    const card = JSON.parse(stored(dir)).boards.main.cards["001"];
    assert.equal(card.history.at(-1).event, `dispatch: launched ${HAND}`);
    assert.equal(card.column, "ready");
    // A second pass does not dispatch the card again.
    await dispatchPass({ dataDir: dir, call, settings: async () => ({ values: { dispatch_template: "tpl-1", controllers } }) });
    assert.equal(asked.length, 1);
    // The agent it launched is an agent like any other: off the list it notes, on an open board it claims.
    assert.equal(tool(dir, "claim", { card: "001" }, HAND, controllers).refused, controllers !== "");
    assert.equal(tool(dir, "comment", { card: "001", text: "Started." }, HAND, controllers).refused, false);
  }
});

// Links that follow the work (0.15.0, board card 151 item 1). One test per
// row of the table:
//
//   card                                   host answers                      outcome
//   link agent, by id                      agent exists                      linked, keeps id, title is its name
//   link agent, by exact name              one agent of that name            linked by id
//   link agent, by a name two agents bear  —                                 refused, names both, untouched
//   link agent                             unknown                           refused, untouched
//   link agent (process)                   host away                         refused "could not check", untouched
//   remove an agent link                   —                                 removed by id, no host read
//   Doing, branch link                     seen open, then merged            Done, "merge R" (watch starts in Doing)
//   Blocked, agent link only               seen open, then merged            Done through the agent's own branch
//   Doing, holder only (no link)           —                                 not asked
//   Review, agent link and a holder        —                                 the linked agent is asked, not the holder
//   branch link and agent link             —                                 the branch is asked
//   Ready or Backlog, branch link          —                                 not asked
//   page: the agents the board names       —                                 a linked agent's state is handed to the page
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { load, save } from "./rules.mjs";
import { closeAll } from "./store.mjs";
import { runTool, agentToRead } from "./tools.mjs";
import { createHandler, mergeTick, findAgent, agentsOnCards } from "./process.mjs";

const made = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "board-follow-")); made.push(dir); return dir; };
after(() => { closeAll(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const NOW = "2026-11-29T12:00:00.000Z";
const WS = "ws-picode";
const HAND = "worker-1", LINKED = "worker-2";
const TIP = "a".repeat(40), MERGE = "b".repeat(40);

function seeded(cards) {
  const dir = tmp();
  const card = (id, extra) => ({ id, title: `card ${id}`, body: "", source: null, labels: [], priority: "medium", column: "doing", assignee: null, blockedBy: [], updatedAt: NOW, history: [], ...extra });
  save(dir, {
    boards: { [WS]: { id: WS, name: "PiCode", workspace: WS, seq: 9, settings: { github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" }, cards: Object.fromEntries(Object.entries(cards ?? { "001": {} }).map(([id, extra]) => [id, card(id, extra)])) } },
    settingsMoved: { at: NOW, from: "install", copied: [] },
  });
  return dir;
}
const cardOf = (dir, id = "001") => load(dir).boards[WS].cards[id];
const snap = (dir) => JSON.stringify(load(dir));
const AGENTS = [{ id: LINKED, name: "Builder" }, { id: HAND, name: "Twin" }, { id: "worker-3", name: "Twin" }];
function link(dir, args, found) {
  const store = load(dir);
  const req = { protocol: "picode-tools/1", capability: "board", tool: "link", arguments: { card: "001", ...args }, context: { dataDir: dir, agent: HAND, workspace: WS } };
  const { result, write } = runTool(store, req, undefined, found);
  if (write) save(dir, store);
  return { text: result.content[0].text, refused: !!result.isError };
}
const L = (kind, ref) => ({ kind, ref, title: ref, by: HAND, at: NOW });
const open = { branch: "feat", target: "main", exists: true, tip: TIP, merged: false, revision: "" };
const landed = { ...open, merged: true, revision: MERGE };
function host(a) { const asked = []; return { asked, read: async (q) => { asked.push(q); return a; } }; }
const tick = (dir, read) => mergeTick(dir, read, () => NOW);

test("row: an agent is linked by id or by exact name; the link keeps the id and the agent's name", () => {
  const dir = seeded();
  assert.equal(agentToRead({ tool: "link", arguments: { kind: "agent", ref: " Builder " } }), "Builder");
  assert.equal(agentToRead({ tool: "link", arguments: { kind: "agent", ref: "x", remove: true } }), "");
  assert.equal(link(dir, { kind: "agent", ref: "Builder" }, findAgent(AGENTS, "Builder")).refused, false);
  assert.deepEqual(cardOf(dir).links.map(({ kind, ref, title }) => ({ kind, ref, title })), [{ kind: "agent", ref: LINKED, title: "Builder" }]);
  // By id: the same link again, one entry.
  assert.equal(link(dir, { kind: "agent", ref: LINKED }, findAgent(AGENTS, LINKED)).refused, false);
  assert.equal(cardOf(dir).links.length, 1);
  assert.equal(cardOf(dir).history.at(-1).kind, "link");
});

test("rows: a name two agents bear, an unknown agent: refused, nothing changes", () => {
  const dir = seeded();
  const before = snap(dir);
  const twin = link(dir, { kind: "agent", ref: "Twin" }, findAgent(AGENTS, "Twin"));
  assert.deepEqual([twin.refused, /More than one agent is named Twin: Twin \(worker-1\), Twin \(worker-3\)/.test(twin.text)], [true, true]);
  const none = link(dir, { kind: "agent", ref: "Ghost" }, findAgent(AGENTS, "Ghost"));
  assert.deepEqual([none.refused, /no agent Ghost/.test(none.text)], [true, true]);
  assert.equal(link(dir, { kind: "agent", ref: "" }, findAgent(AGENTS, "")).refused, true);
  assert.equal(snap(dir), before);
});

test("row: the process asks the host first and refuses when it is away; remove asks nothing", async (t) => {
  const dir = seeded({ "001": { links: [L("agent", LINKED)] } });
  const asked = [];
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", toolKey: "k", onSync: async () => {}, agentFind: async (ref) => { asked.push(ref); if (ref === "away") throw new Error("down"); return findAgent(AGENTS, ref); } }));
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const call = (args) => fetch(`http://127.0.0.1:${server.address().port}/tool`, { method: "POST", headers: { "x-board-tool-key": "k" }, body: JSON.stringify({ protocol: "picode-tools/1", capability: "board", tool: "link", arguments: { card: "001", ...args }, context: { agent: HAND, workspace: WS } }) }).then((r) => r.json());
  const before = snap(dir);
  const away = await call({ kind: "agent", ref: "away" });
  assert.deepEqual([away.isError, /could not check agent away/.test(away.content[0].text)], [true, true]);
  assert.equal(snap(dir), before);
  assert.equal((await call({ kind: "agent", ref: "worker-3" })).isError, undefined);
  assert.equal((await call({ kind: "agent", ref: LINKED, remove: true })).content[0].text, "Removed the link from 001; it has 1 link.");
  assert.deepEqual(asked, ["away", "worker-3"]);
});

test("row: the page links an agent by name through POST /link (Link an agent, 0.16.0)", async (t) => {
  const dir = seeded();
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", toolKey: "k", onSync: async () => {}, agentFind: async (ref) => findAgent(AGENTS, ref) }));
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/link`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ board: WS, card: "001", kind: "agent", ...body }) });
  assert.equal((await post({ ref: "Builder" })).status, 200);
  const l = cardOf(dir).links.at(-1);
  assert.deepEqual([l.kind, l.ref, l.by], ["agent", LINKED, "owner (page)"]);
  const twin = await post({ ref: "Twin" });
  assert.equal(twin.status, 400);
  assert.match((await twin.json()).error, /Twin/);
});

test("row: a card in Doing with a branch link is watched, and moves to Done when it lands", async () => {
  const dir = seeded({ "001": { links: [L("branch", "feat")] } });
  const h = host(open);
  assert.deepEqual(await tick(dir, h.read), { asked: 1, moved: 0 });
  assert.equal(h.asked[0].branch, "feat");
  assert.deepEqual(await tick(dir, host(landed).read), { asked: 1, moved: 1 });
  const c = cardOf(dir);
  assert.deepEqual([c.column, c.history.at(-1).reason, c.history.at(-1).by], ["done", `merge ${MERGE}`, "board"]);
});

test("row: a Blocked card linked only to an agent is asked through that agent and moves when it lands", async () => {
  const dir = seeded({ "001": { column: "blocked", links: [L("agent", LINKED)] } });
  const h = host(open);
  await tick(dir, h.read);
  assert.deepEqual([h.asked[0].agentId, h.asked[0].branch], [LINKED, undefined]);
  await tick(dir, host(landed).read);
  assert.equal(cardOf(dir).column, "done");
});

test("rows: who is asked: no link and a holder in Doing nothing; in Review the link before the holder; the branch before the agent", async () => {
  const held = { assignee: { agent: HAND, since: NOW, leaseUntil: NOW } };
  const dir = seeded({ "001": held, "002": { ...held, column: "review", links: [L("agent", LINKED)] }, "003": { column: "review", links: [L("agent", LINKED), L("branch", "feat")] } });
  const h = host(open);
  assert.deepEqual(await tick(dir, h.read), { asked: 2, moved: 0 });
  assert.deepEqual(h.asked.map((q) => q.agentId ?? q.branch).sort(), ["feat", LINKED]);
});

test("row: Ready and Backlog cards with a branch link are not asked", async () => {
  const dir = seeded({ "001": { column: "ready", links: [L("branch", "feat")] }, "002": { column: "backlog", links: [L("agent", LINKED)] } });
  const h = host(landed);
  assert.deepEqual(await tick(dir, h.read), { asked: 0, moved: 0 });
});

test("row: a branch already merged when first seen is never moved (an old branch linked to a Doing card)", async () => {
  const dir = seeded({ "001": { links: [L("branch", "feat")] } });
  assert.deepEqual(await tick(dir, host(landed).read), { asked: 1, moved: 0 });
  assert.equal(cardOf(dir).column, "doing");
});

test("row: the page is handed a linked agent's state, and only the agents the cards name", () => {
  const store = load(seeded({ "001": { links: [L("agent", LINKED)] } }));
  const all = { [LINKED]: { name: "Builder", cli: "claude", state: "working", running: true }, other: { name: "Other", cli: "claude", state: "", running: false } };
  assert.deepEqual(Object.keys(agentsOnCards(store, all)), [LINKED]);
});

test("row: a holder-only watch in Review is dropped when the card goes back to Doing, so a return does not count old evidence", async () => {
  const dir = seeded({ "001": { column: "review", assignee: { agent: HAND, since: NOW, leaseUntil: NOW } } });
  await tick(dir, host(open).read);
  const s = load(dir); s.boards[WS].cards["001"].column = "doing"; save(dir, s);
  await tick(dir, host(landed).read);
  assert.equal(cardOf(dir).mergeWatch, undefined);
  const s2 = load(dir); s2.boards[WS].cards["001"].column = "review"; save(dir, s2);
  assert.deepEqual(await tick(dir, host(landed).read), { asked: 1, moved: 0 });
  assert.equal(cardOf(dir).column, "review");
});

test("row: on a board with controllers, an outside agent's link does not watch a Doing card", async () => {
  const dir = seeded({ "001": { links: [L("branch", "feat")] } });
  const s = load(dir); s.boards[WS].settings.controllers = ["admin-1"]; save(dir, s);
  assert.deepEqual(await tick(dir, host(open).read), { asked: 0, moved: 0 });
  const s2 = load(dir); s2.boards[WS].cards["001"].links[0].by = "admin-1"; save(dir, s2);
  assert.deepEqual(await tick(dir, host(open).read), { asked: 1, moved: 0 });
});

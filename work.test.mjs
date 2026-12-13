// The work door (apiVersion 28). One test per row of the table at the top
// of work.mjs, plus the cursor and the failure rows:
//
//   event / card                                        outcome
//   merge.landed, card follows the branch (Doing/Review) Done, "merge R", by board, merge linked
//   merge.landed, revision empty (host could not say)    "merge <tip>"
//   merge.landed, card already Done                      untouched
//   merge.landed, another workspace / another branch     untouched
//   merge.landed, a link an outside agent added (Doing,
//     board with controllers)                            untouched
//   agent.started, Ready card linking the agent / branch Doing, by board
//   agent.started, Review or Blocked card                untouched
//   agent.answered, card follows                         one note, once per agent and tip
//   agent.answered, card Done                            untouched
//   workTick: first read                                 takes the cursor, applies nothing
//   workTick: events                                     applied, cursor advances
//   workTick: reset                                       cursor replaced, nothing applied
//   workTick: host fails                                  throws, cursor stays
//   workTick: store not moved (pre-0.9)                  nothing applied, cursor stays
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load, save, LINKS_MAX, ops } from "./rules.mjs";
import { closeAll } from "./store.mjs";
import { applyWork, reconcileWorkRefs, workTick, readCursor, writeCursor } from "./work.mjs";

import { pruneIgnored, unlinkedWork } from "./intake.mjs";
import { nudgeUnlinked, rememberNudgeStarts } from "./nudge.mjs";

const made = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "board-work-")); made.push(dir); return dir; };
after(() => { closeAll(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const NOW = "2026-12-01T12:00:00.000Z";
const WS = "ws-picode";
const TIP = "a".repeat(40), MERGE = "b".repeat(40);
const L = (kind, ref, by = "board") => ({ kind, ref, title: ref, by, at: NOW });

function seeded(cards, { controllers = [], moved = true } = {}) {
  const dir = tmp();
  const card = (id, extra) => ({ id, title: `card ${id}`, body: "", source: null, labels: [], priority: "medium", column: "doing", assignee: null, blockedBy: [], updatedAt: NOW, history: [], links: [L("branch", "feat")], ...extra });
  save(dir, {
    boards: {
      [WS]: { id: WS, name: "PiCode", workspace: WS, seq: 9, settings: { github_repo: "", controllers, wip_limit: 2, dispatch_template: "" }, cards: Object.fromEntries(Object.entries(cards).map(([id, extra]) => [id, card(id, extra)])) },
      "ws-other": { id: "ws-other", name: "Other", workspace: "ws-other", seq: 1, settings: { github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" }, cards: { "001": card("001", {}) } },
    },
    ...(moved ? { settingsMoved: { at: NOW, from: "install", copied: [] } } : {}),
  });
  return dir;
}
const cardOf = (dir, id = "001", ws = WS) => load(dir).boards[ws].cards[id];
const apply = (dir, ev) => { const store = load(dir); const n = applyWork(store, ev, NOW); save(dir, store); return n; };
const landedEv = (extra) => ({ type: "merge.landed", workspaceIds: [WS], branch: "feat", tip: TIP, revision: MERGE, method: "squash", ...extra });
const agentEv = (type, extra) => ({ type, agentId: "worker-1", workspaceId: WS, branch: "feat", tip: TIP, ...extra });

test("merge.landed moves the card that follows the branch to Done with the merge", () => {
  const dir = seeded({ "001": {}, "002": { column: "review" }, "003": { column: "blocked" }, "004": { column: "ready" } });
  assert.equal(apply(dir, landedEv()), 4);
  for (const id of ["001", "002", "003", "004"]) {
    const c = cardOf(dir, id);
    assert.equal(c.column, "done");
    const h = c.history.at(-1);
    assert.deepEqual([h.by, h.kind, h.reason, h.observed, h.branch], ["board", "moved", `merge ${MERGE}`, true, "feat"]);
    assert.ok(c.links.some((l) => l.kind === "merge" && l.ref === MERGE));
  }
  // The same workspace name on another board is untouched.
  assert.equal(cardOf(dir, "001", "ws-other").column, "doing");
});

test("merge.landed leaves linked Backlog cards alone", () => {
  const dir = seeded({ "001": { column: "backlog" } });
  assert.equal(apply(dir, landedEv()), 0);
  assert.equal(cardOf(dir, "001").column, "backlog");
});

test("merge.landed without a revision uses the tip; a revision that is no commit moves nothing", () => {
  const dir = seeded({ "001": {} });
  assert.equal(apply(dir, landedEv({ revision: "" })), 1);
  assert.equal(cardOf(dir).history.at(-1).reason, `merge ${TIP}`);
  const dir2 = seeded({ "001": {} });
  assert.equal(apply(dir2, landedEv({ revision: "not-a-commit; rm", tip: "" })), 0);
  assert.equal(cardOf(dir2).column, "doing");
});

test("merge.landed leaves a Done card, another branch and an untrusted link alone", () => {
  const dir = seeded({ "001": { column: "done" }, "002": { links: [L("branch", "other")] }, "003": { links: [L("branch", "feat", "stranger")] } }, { controllers: ["lead"] });
  assert.equal(apply(dir, landedEv()), 0);
  assert.equal(cardOf(dir, "001").history.length, 0);
  assert.equal(cardOf(dir, "002").column, "doing");
  assert.equal(cardOf(dir, "003").column, "doing");
  assert.equal(apply(dir, landedEv({ workspaceIds: ["ws-else"] })), 0);
});

test("agent.started moves a Ready or Backlog card that names the agent or its branch to Doing", () => {
  const dir = seeded({
    "001": { column: "ready", links: [L("agent", "worker-1")] },
    "002": { column: "backlog" },
    "003": { column: "review" },
    "004": { column: "blocked" },
    "005": { column: "ready", links: [L("agent", "worker-9")] },
    "006": { column: "ready", labels: ["decision"] },
  });
  assert.equal(apply(dir, agentEv("agent.started")), 2);
  assert.equal(cardOf(dir, "006").column, "ready");
  assert.equal(cardOf(dir, "001").column, "doing");
  assert.equal(cardOf(dir, "002").column, "doing");
  assert.equal(cardOf(dir, "001").history.at(-1).by, "board");
  for (const id of ["003", "004", "005"]) assert.equal(cardOf(dir, id).history.length, 0);
  assert.notEqual(cardOf(dir, "003").column, "doing");
});

test("agent.answered leaves one note per agent and tip, never on a Done card", () => {
  const dir = seeded({ "001": { links: [L("agent", "worker-1")] }, "002": { column: "done" } });
  assert.equal(apply(dir, agentEv("agent.answered")), 1);
  assert.equal(apply(dir, agentEv("agent.answered")), 0);
  const notes = cardOf(dir).history.filter((h) => h.kind === "note");
  assert.equal(notes.length, 1);
  assert.match(notes[0].event, /^note: the agent answered on feat at aaaaaaaaaaaa$/);
  assert.equal(apply(dir, agentEv("agent.answered", { tip: MERGE })), 1);
  assert.equal(apply(dir, agentEv("agent.answered", { tip: "" })), 1);
  assert.equal(apply(dir, agentEv("agent.answered", { tip: "" })), 0, "no tip: one note ever, not one per turn");
  assert.equal(cardOf(dir, "002").history.length, 0);
});

test("agent.stopped and unknown events change nothing", () => {
  const dir = seeded({ "001": {} });
  assert.equal(apply(dir, agentEv("agent.stopped")), 0);
  assert.equal(apply(dir, { type: "nothing" }), 0);
});

test("workTick: the first read takes the cursor and applies nothing", async () => {
  const dir = seeded({ "001": {} });
  const asked = [];
  const r = await workTick(dir, async (p) => { asked.push(p); return { events: [landedEv()], cursor: 40 }; }, () => NOW);
  assert.deepEqual(r, { events: 0, changed: 0 });
  assert.deepEqual(asked, ["/api/ext/v1/work"]);
  assert.equal(readCursor(dir), 40);
  assert.equal(cardOf(dir).column, "doing");
});

test("workTick: events are applied and the cursor advances; a reset only replaces it", async () => {
  const dir = seeded({ "001": {} });
  writeCursor(dir, 40);
  const asked = [];
  const r = await workTick(dir, async (p) => { asked.push(p); return { events: [landedEv()], cursor: 44 }; }, () => NOW);
  assert.deepEqual(r, { events: 1, changed: 1 });
  assert.deepEqual(asked, ["/api/ext/v1/work?since=40&wait=25"]);
  assert.equal(readCursor(dir), 44);
  assert.equal(cardOf(dir).column, "done");
  const dir2 = seeded({ "001": {} });
  writeCursor(dir2, 900);
  await workTick(dir2, async () => ({ events: [landedEv()], cursor: 12, reset: true }), () => NOW);
  assert.equal(readCursor(dir2), 12);
  assert.equal(cardOf(dir2).column, "doing");
});

test("workTick applies consecutive main revisions and closes a card when both branches land", async () => {
  const dir = seeded({
    "001": {},
    "002": { links: [L("branch", "feat"), L("branch", "feat/two")] },
  });
  const secondTip = "c".repeat(40);
  const events = [
    landedEv({ target: "main", method: "merge" }),
    landedEv({ branch: "feat/two", target: "main", tip: secondTip, revision: secondTip, method: "fast-forward" }),
  ];
  writeCursor(dir, 1);
  await workTick(dir, async () => ({ events, cursor: 3 }), () => NOW);
  for (const [id, revision] of [["001", MERGE], ["002", secondTip]]) {
    const card = cardOf(dir, id);
    assert.equal(card.column, "done");
    assert.equal(card.history.length, 1);
    assert.ok(card.links.some((l) => l.kind === "merge" && l.ref === revision));
  }
  assert.equal(readCursor(dir), 3);
});

test("workTick: a second pass while one runs does nothing", async () => {
  const dir = seeded({ "001": {} });
  writeCursor(dir, 1);
  let release; const slow = new Promise((r) => { release = r; });
  let calls = 0;
  const first = workTick(dir, async () => { calls++; await slow; return { events: [landedEv()], cursor: 2 }; }, () => NOW);
  const second = await workTick(dir, async () => { calls++; return { events: [], cursor: 2 }; }, () => NOW);
  assert.deepEqual(second, { events: 0, changed: 0 });
  release();
  assert.deepEqual(await first, { events: 1, changed: 1 });
  assert.equal(calls, 1);
});

test("workTick: a host that fails leaves the cursor and the cards; a store not moved applies nothing", async () => {
  const dir = seeded({ "001": {} });
  writeCursor(dir, 5);
  await assert.rejects(workTick(dir, async () => { throw new Error("away"); }, () => NOW), /away/);
  // A failed pass does not wedge the next one.
  assert.equal(readCursor(dir), 5);
  const dir2 = seeded({ "001": {} }, { moved: false });
  writeCursor(dir2, 5);
  let asked = 0;
  const r = await workTick(dir2, async () => { asked++; return { events: [landedEv()], cursor: 6 }; }, () => NOW);
  assert.equal(r.changed, 0);
  assert.equal(asked, 0, "nothing is read while settings are not moved");
  assert.equal(readCursor(dir2), 5, "the cursor waits, the events are read again");
  assert.equal(cardOf(dir2).column, "doing");
});

test("workTick refreshes streams after reading lands and retries an unavailable snapshot", async () => {
  const dir = seeded({ "001": { column: "doing", links: [L("branch", "feat/one"), L("branch", "feat/two")],
    landedBranches: [{ branch: "feat/one", tip: "a".repeat(40), revision: "b".repeat(40) }] } });
  writeCursor(dir, 1);
  const ev = { ...landedEv(), branch: "feat/two" };
  const calls = [];
  const call = async () => { calls.push("feed"); return { events: [ev], cursor: 2 }; };
  await assert.rejects(workTick(dir, call, () => NOW, async () => null), /refresh work streams/);
  assert.equal(readCursor(dir), 1);
  await workTick(dir, call, () => NOW, async () => {
    calls.push("streams");
    return [{ workspaceId: WS, branch: "feat/one", ahead: 1, tip: "f".repeat(40) }];
  });
  assert.deepEqual(calls, ["feed", "feed", "streams"]);
  assert.equal(readCursor(dir), 2);
  const card = load(dir).boards[WS].cards["001"];
  assert.equal(card.column, "doing");
  assert.deepEqual(card.landedBranches.map((row) => row.branch), ["feat/two"]);
});

test("hosts without streams still deliver single-branch merges and defer multi-branch closure", async () => {
  const dir = seeded({
    "001": {},
    "002": { links: [L("branch", "feat"), L("branch", "feat/two")],
      landedBranches: [{ branch: "feat/two", tip: TIP, revision: MERGE }] },
  });
  writeCursor(dir, 1);
  await workTick(dir, async () => ({ events: [landedEv()], cursor: 2 }), () => NOW, async () => undefined);
  assert.equal(cardOf(dir, "001").column, "done");
  assert.equal(cardOf(dir, "002").column, "doing");
  assert.equal(readCursor(dir), 2);
});

const refCases = [
  { name: "controller starts work on Backlog", column: "backlog", links: 2, after: "doing" },
  { name: "controller starts work on Ready", column: "ready", links: 2, after: "doing" },
  { name: "controller's agent has no branch", event: { branch: "" }, links: 1, after: "doing" },
  { name: "person-created agent", event: { creator: undefined }, links: 2, after: "doing" },
  { name: "board has no controllers", controllers: [], event: { creator: "worker" }, links: 2, after: "doing" },
  { name: "creator is outside the controller list", event: { creator: "worker" }, links: 0, unlinked: true },
  { name: "controller rule checks creator rather than the child", controllers: ["worker-1"], links: 0, unlinked: true },
  { name: "agent has no ref", event: { ref: undefined }, links: 0, unlinked: true },
  { name: "ref names an unknown card", event: { ref: "002" }, links: 0, unlinked: true },
  { name: "ref names a card on another board", event: { workspaceId: "ws-missing" }, links: 0, unlinked: true },
  { name: "branch-only stream cannot link itself", event: { agentId: undefined }, links: 0, unlinked: true },
  ...["doing", "review", "blocked", "done"].map((column) => ({ name: column, column, links: 2 })),
  { name: "decision card", labels: ["decision"], links: 2 },
];

for (const source of ["event", "snapshot"]) {
  for (const { name, column = "ready", labels = [], controllers = ["lead"], event, links, after = column, unlinked } of refCases) {
    test(`ref ${source}: ${name}`, () => {
      const dir = seeded({ "001": { column, labels, links: [] } }, { controllers });
      const store = load(dir);
      // This other workspace has an identical card id and independent settings.
      store.boards["ws-other"].cards["001"].links = [];
      const row = agentEv("agent.started", { creator: "lead", ref: "001", running: true, ...event });
      const apply = () => source === "event" ? applyWork(store, row, NOW) : reconcileWorkRefs(store, [row], NOW);
      const card = store.boards[WS].cards["001"];
      assert.equal(!!apply(), links > 0);
      assert.equal(card.column, after);
      assert.deepEqual(card.links.map(({ kind, ref, by }) => [kind, ref, by]),
        [["agent", row.agentId, "board"], ["branch", row.branch, "board"]].slice(0, links));
      assert.deepEqual(store.boards["ws-other"].cards["001"].links, []);
      if (unlinked !== undefined) assert.equal(unlinkedWork(store, [row], row.workspaceId).length > 0, unlinked);
      const before = JSON.stringify(card);
      assert.equal(!!apply(), false);
      assert.equal(JSON.stringify(card), before);
    });
  }
}

test("snapshot waits for settings migration before checking controller authority", () => {
  const dir = seeded({ "001": { column: "ready", links: [] } }, { moved: false });
  const store = load(dir);
  assert.equal(reconcileWorkRefs(store, [agentEv("agent.started", { ref: "001" })], NOW), false);
  assert.deepEqual(store.boards[WS].cards["001"].links, []);
});

test("workTick saves a ref start and links a branch discovered later by the snapshot", async () => {
  const dir = seeded({ "001": { column: "backlog", links: [] } }, { controllers: ["lead"] });
  writeCursor(dir, 1);
  const row = agentEv("agent.started", { creator: "lead", agentName: "Worker", ref: "001", branch: "" });
  assert.deepEqual(await workTick(dir, async () => ({ events: [row], cursor: 2 }), () => NOW), { events: 1, changed: 1 });
  assert.equal(readCursor(dir), 2);
  assert.equal(cardOf(dir).column, "doing");
  assert.equal(cardOf(dir).links[0].title, "Worker");
  const store = load(dir);
  assert.equal(reconcileWorkRefs(store, [{ ...row, running: true, branch: "feature/edição" }], NOW), true);
  save(dir, store);
  assert.deepEqual(cardOf(dir).links.map((link) => link.ref), [row.agentId, "feature/edição"]);
  assert.deepEqual(unlinkedWork(load(dir), [{ ...row, branch: "feature/edição" }], WS), []);
  ops.link(store, { card: "001", kind: "branch", ref: "feature/edição", remove: true },
    { agent: "lead", workspace: WS, now: NOW });
  assert.deepEqual(store.boards[WS].cards["001"].links.map((link) => link.ref), [row.agentId]);
});

for (const source of ["event", "snapshot"]) {
  for (const column of ["ready", "review"]) {
    test(`ref ${source} adopts untrusted links on ${column} and records their adoption`, () => {
      const dir = seeded({ "001": { column, links: [L("agent", "worker-1", "outsider"), L("branch", "feat", "outsider")] } },
        { controllers: ["lead"] });
      const store = load(dir);
      const row = agentEv("agent.started", { creator: "lead", ref: "001", running: true });
      assert.equal(source === "event" ? applyWork(store, row, NOW) : reconcileWorkRefs(store, [row], NOW),
        source === "event" ? 1 : true);
      const card = store.boards[WS].cards["001"];
      assert.equal(card.column, column === "ready" ? "doing" : "review");
      assert.deepEqual(card.links.map((link) => link.by), ["board", "board"]);
      assert.deepEqual(card.history.filter((entry) => entry.kind === "link").map(({ link, ref, by }) => [link, ref, by]),
        [["agent", "worker-1", "board"], ["branch", "feat", "board"]]);
    });
  }
}

test("a full card preserves its links and waits for room before auto-linking", () => {
  const links = Array.from({ length: LINKS_MAX }, (_, i) => L("branch", `old/${i}`));
  const store = load(seeded({ "001": { column: "ready", links } }));
  const row = agentEv("agent.started", { ref: "001", running: true });
  assert.equal(applyWork(store, row, NOW), 0);
  assert.equal(reconcileWorkRefs(store, [row], NOW), false);
  const card = store.boards[WS].cards["001"];
  assert.deepEqual(card.links, links);
  assert.equal(card.column, "ready");
  assert.deepEqual(card.history, []);
});

test("a full card still follows its trusted branch when the start has a matching ref", () => {
  const links = Array.from({ length: LINKS_MAX - 1 }, (_, i) => L("branch", `old/${i}`)).concat(L("branch", "feat"));
  for (const ref of [undefined, "001"]) {
    const dir = seeded({ "001": { column: "ready", links } });
    assert.equal(apply(dir, agentEv("agent.started", { ref })), 1);
    assert.equal(cardOf(dir).column, "doing");
    assert.deepEqual(cardOf(dir).links, links);
    assert.equal(cardOf(dir).history.length, 1);
  }
});

for (const { column, to, running, unlink } of [
  { column: "ready", to: "ready", running: true },
  { column: "ready", to: "ready", running: false },
  { column: "ready", to: "backlog", running: true, unlink: true },
  { column: "doing", to: "ready", running: true },
]) {
  test(`snapshot respects a person's move from ${column} back to ${to} (running=${running}, unlink=${!!unlink})`, () => {
    const dir = seeded({ "001": { column, links: [] } });
    const store = load(dir);
    const row = agentEv("agent.started", { ref: "001", running: true });
    assert.equal(reconcileWorkRefs(store, [row], NOW), true);
    const who = { agent: "owner (page)", person: true, workspace: WS, now: NOW };
    const card = store.boards[WS].cards["001"];
    assert.equal(card.column, "doing");
    if (to === "ready") ops.release(store, { card: "001" }, who);
    else ops.move(store, { card: "001", to }, who);
    if (unlink) ops.link(store, { card: "001", kind: "agent", ref: row.agentId, remove: true }, who);
    save(dir, store);

    for (let poll = 0; poll < 2; poll++) {
      const reloaded = load(dir);
      assert.equal(reconcileWorkRefs(reloaded, [{ ...row, running }], NOW), !!unlink && poll === 0);
      save(dir, reloaded);
      assert.equal(cardOf(dir).column, to);
      assert.equal(cardOf(dir).history.filter((entry) => entry.reason === "agent started").length, 1);
    }
  });
}

test("a stopped agent is linked by the snapshot without promoting the card", () => {
  const store = load(seeded({ "001": { column: "ready", links: [] } }));
  const row = agentEv("agent.started", { ref: "001", running: false });
  assert.equal(reconcileWorkRefs(store, [row], NOW), true);
  const card = store.boards[WS].cards["001"];
  assert.equal(card.column, "ready");
  assert.deepEqual(card.links.map((link) => link.ref), [row.agentId, row.branch]);
  assert.equal(reconcileWorkRefs(store, [row], NOW), false);
  assert.equal(reconcileWorkRefs(store, [{ ...row, running: true }], NOW), true);
  assert.equal(card.column, "doing");
});

const nudgeRows = [
  ["start without ref", "agent.started", undefined, "lead", ["lead"], true],
  ["start with unknown ref", "agent.started", "999", "lead", ["lead"], true],
  ["start with matching ref", "agent.started", "001", "lead", ["lead"], false],
  ["start by outside agent", "agent.started", undefined, "outside", ["lead"], false],
  ["start by person", "agent.started", undefined, undefined, ["lead"], false],
  ["start on open board", "agent.started", undefined, "lead", [], false],
  ["answer event", "agent.answered", undefined, "lead", ["lead"], false],
  ["running snapshot with unknown ref", undefined, "999", "lead", ["lead"], true],
  ["running snapshot with matching ref", undefined, "001", "lead", ["lead"], false],
  ["running snapshot by outside agent", undefined, undefined, "outside", ["lead"], false],
  ["running snapshot by person", undefined, undefined, undefined, ["lead"], false],
  ["running snapshot on open board", undefined, undefined, "lead", [], false],
];
for (const [name, type, ref, creator, controllers, expected] of nudgeRows) {
  test(`nudge decision table: ${name}`, async () => {
    const dir = seeded({ "001": { column: "done", links: [] } }, { controllers });
    const row = agentEv(type, { ref, creator, running: true, agentName: "worker" });
    const calls = [];
    const call = async (...args) => calls.push(args);
    if (type) {
      writeCursor(dir, 1);
      await workTick(dir, async () => ({ cursor: 2, events: [row] }), () => NOW, undefined,
        (starts, store) => rememberNudgeStarts(dir, store, starts));
      await nudgeUnlinked(dir, call, load(dir), [{ ...row, type: undefined, running: false }]);
      assert.equal(readCursor(dir), 2);
    } else {
      await nudgeUnlinked(dir, call, load(dir), [row]);
    }
    if (!expected) return assert.deepEqual(calls, []);
    assert.equal(calls.length, 1);
    const [[path, { signal, ...request }]] = calls;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual([path, request], ["/api/ext/v1/messages", {
      method: "POST",
      body: {
        to: "lead",
        text: 'Board: branch "feat" (agent "worker") has no open card in board "ws-picode". Use the Board create and link tools to track this branch. For future starts, pass the card ID as ref.',
      },
    }]);
  });
}

for (const [name, patch, cards, settings] of [
  ["stopped", { running: false }],
  ["branch-only", { agentId: undefined }],
  ["without branch", { branch: undefined }],
  ["unknown workspace", { workspaceId: "unknown" }],
  ["already manually linked", {}, { "001": {} }],
  ["settings pending", {}, {}, { moved: false }],
]) {
  test(`nudge skips ${name}`, async () => {
    const dir = seeded(cards ?? {}, { controllers: ["lead"], ...settings });
    const row = agentEv(undefined, { creator: "lead", running: true, ...patch });
    await nudgeUnlinked(dir, async () => assert.fail("unexpected send"), load(dir), [row]);
  });
}

test("nudge persists across reopen, applies the rate limit atomically and never retries an ambiguous send", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const rows = ["feat", "also"].map((branch) => agentEv(undefined, { branch, creator: "lead", running: true }));
  const store = load(dir);
  const send = (call, offset, candidates = rows) => nudgeUnlinked(dir, call, store, candidates, Date.parse(NOW) + offset);
  const pending = send(async () => { throw new Error("connection lost after POST"); }, 0);
  await send(async () => assert.fail("concurrent rate limit"), 0);
  await assert.rejects(pending, /connection lost after POST/);
  closeAll();
  await send(async () => assert.fail("persisted rate limit"), 29_999);
  let sent = 0;
  await send(async (_, request) => {
    assert.match(request.body.text, /branch "also"/);
    sent++;
  }, 30_000);
  assert.equal(sent, 1);
  await send(async () => assert.fail("persisted dedup"), 60_000,
    rows.map((row) => ({ ...row, tip: MERGE, agentId: "replacement" })));
});

test("a running agent makes a clean branch at its base eligible for a nudge", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const row = agentEv(undefined, { creator: "lead", running: true, merged: true, ahead: 0, dirty: 0 });
  const calls = [];
  await nudgeUnlinked(dir, async (_, { body }) => calls.push(body), load(dir), [row]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, "lead");
});

test("deferred starts survive the cursor, a stopped agent, and reopening the database", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const starts = ["first", "second"].map((branch, index) =>
    agentEv("agent.started", { branch, agentId: "worker-" + index, creator: "lead" }));
  const queued = starts.map((row) => ({ ...row, type: undefined, running: true }));
  writeCursor(dir, 1);
  await workTick(dir, async () => ({ cursor: 2, events: starts }), () => NOW, undefined, (rows, store) => {
    assert.equal(readCursor(dir), 1);
    rememberNudgeStarts(dir, store, rows);
  });
  assert.equal(readCursor(dir), 2);
  const sent = [];
  const send = async (_, { body }) => sent.push(body.text);
  await nudgeUnlinked(dir, send, load(dir), queued, Date.parse(NOW));
  closeAll();
  await nudgeUnlinked(dir, send, load(dir), [{ ...queued[1], running: false }], Date.parse(NOW) + 30_000);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /branch "first"/);
  assert.match(sent[1], /branch "second"/);
});

test("an old start needs a current worktree and respects the current ignored tip", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const store = load(dir);
  const start = agentEv("agent.started", { creator: "lead" });
  rememberNudgeStarts(dir, store, [start]);
  store.boards[WS].ignoredBranches = [{ branch: start.branch, tip: MERGE }];
  const send = async () => assert.fail("unexpected nudge");
  await nudgeUnlinked(dir, send, store, []);
  await nudgeUnlinked(dir, send, store, [{ ...start, type: undefined, tip: MERGE, running: true }]);
});

test("integrated work already followed by a Done card does not nudge", async () => {
  const dir = seeded({ "001": { column: "done" } }, { controllers: ["lead"] });
  const row = agentEv(undefined, { creator: "lead", running: true, merged: true });
  await nudgeUnlinked(dir, async () => assert.fail("unexpected nudge"), load(dir), [row]);
});

test("a closed card does not count as delivered work for nudges or work-ref linking", async () => {
  const dir = seeded({
    "001": { column: "done", links: [L("agent", "worker-1", "lead")], closed: { reason: "abandoned", by: "lead", at: NOW } },
  }, { controllers: ["lead"] });
  const row = agentEv(undefined, { creator: "lead", running: true, merged: true, ahead: 0, dirty: 0 });
  const sent = [];
  await nudgeUnlinked(dir, async (_, { body }) => sent.push(body), load(dir), [row]);
  assert.equal(sent.length, 1, "closed card does not suppress unlinked branch nudge");

  // An agent started with ref pointing to a closed card does not auto-link its branch onto the closed card, and surfaces as unlinked work.
  const dir2 = seeded({
    "001": { column: "done", links: [], closed: { reason: "abandoned", by: "lead", at: NOW } },
  }, { controllers: ["lead"] });
  const store2 = load(dir2);
  const refRow = agentEv("agent.started", { creator: "lead", ref: "001", running: true, branch: "feat/after-close" });
  assert.equal(applyWork(store2, refRow, NOW), 0);
  assert.equal(reconcileWorkRefs(store2, [refRow], NOW), false);
  assert.deepEqual(store2.boards[WS].cards["001"].links, []);
  assert.deepEqual(unlinkedWork(store2, [refRow], WS).map((x) => x.branch), ["feat/after-close"]);

  // A repository card whose branch was unlinked and then closed via done: (artifact outcome) never gets that unmerged branch reattached by reconcileWorkRefs or applyWork.
  const dir3 = seeded({
    "001": { column: "ready", links: [{ kind: "artifact", ref: "report-1", title: "Report", by: "lead", at: NOW }] },
  }, { controllers: ["lead"] });
  const store3 = load(dir3);
  const liveRow = agentEv("agent.started", { creator: "lead", ref: "001", running: true, branch: "feat/open", ahead: 1, merged: false });
  assert.equal(reconcileWorkRefs(store3, [liveRow], NOW), true);
  ops.link(store3, { board: WS, card: "001", kind: "branch", ref: "feat/open", remove: true }, { agent: "owner (page)", person: true, workspace: WS, now: NOW });
  ops.move(store3, { board: WS, card: "001", to: "done", reason: "done: report published" }, { agent: "owner (page)", person: true, workspace: WS, now: NOW });
  assert.equal(reconcileWorkRefs(store3, [liveRow], NOW), false);
  assert.equal(applyWork(store3, liveRow, NOW), 0);
  assert.equal(store3.boards[WS].cards["001"].links.some((l) => l.kind === "branch"), false);
  assert.deepEqual(unlinkedWork(store3, [liveRow], WS).map((x) => x.branch), ["feat/open"]);

  // Adding the decision label via edit or GitHub sync after done: still blocks work-ref branch attachment.
  ops.edit(store3, { board: WS, card: "001", labels: ["decision"] }, { agent: "lead", workspace: WS, now: NOW });
  assert.equal(reconcileWorkRefs(store3, [liveRow], NOW), false);
  assert.equal(applyWork(store3, liveRow, NOW), 0);
  ops.edit(store3, { board: WS, card: "001", labels: [] }, { agent: "lead", workspace: WS, now: NOW });
  assert.equal(store3.boards[WS].cards["001"].links.some((l) => l.kind === "branch"), false);
});

test("a confirmed queue-full refusal permits a retry after the rate interval", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const row = agentEv(undefined, { creator: "lead", running: true });
  const now = Date.parse(NOW);
  const store = load(dir);
  await assert.rejects(nudgeUnlinked(dir, async () => {
    throw Object.assign(new Error("queue full"), { status: 429 });
  }, store, [row], now), /queue full/);
  await nudgeUnlinked(dir, async () => assert.fail("premature retry"), store, [row], now + 29_999);
  let sent = 0;
  const send = async () => { sent++; };
  await nudgeUnlinked(dir, send, store, [row], now + 30_000);
  await nudgeUnlinked(dir, send, store, [row], now + 60_000);
  assert.equal(sent, 1);
});

test("a branch-only row cannot inherit a pending start even at the same tip", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const store = load(dir);
  const start = agentEv("agent.started", { creator: "lead" });
  rememberNudgeStarts(dir, store, [start]);
  const worktree = { workspaceId: WS, branch: start.branch, tip: start.tip, merged: false };
  await nudgeUnlinked(dir, async () => assert.fail("branch has no current creator"), store, [worktree]);
});

test("retry slots rotate among controllers with full queues", async () => {
  const dir = seeded({}, { controllers: ["lead", "next"] });
  const store = load(dir);
  const rows = ["lead", "next"].map((creator) => agentEv(undefined, { creator, branch: creator, running: true }));
  const now = Date.parse(NOW);
  const targets = [];
  const send = async (_, { body }) => {
    targets.push(body.to);
    if (targets.length < 4) throw Object.assign(new Error("queue full"), { status: 429 });
  };
  for (const offset of [0, 30_000, 60_000]) {
    await assert.rejects(nudgeUnlinked(dir, send, store, rows, now + offset), /queue full/);
  }
  await nudgeUnlinked(dir, send, store, rows, now + 90_000);
  assert.deepEqual(targets, ["lead", "next", "lead", "next"]);
});

test("a running branch keeps its ignored tip when cleaned back to its base", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const store = load(dir);
  const row = agentEv(undefined, { creator: "lead", running: true, merged: true });
  const board = store.boards[WS];
  board.ignoredBranches = [{ branch: row.branch, tip: row.tip }];
  assert.equal(pruneIgnored(board, [row]), false);
  await nudgeUnlinked(dir, async () => assert.fail("ignored tip was nudged"), store, [row]);
});

test("a start detected only by snapshots survives throttling and worker stop", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const store = load(dir);
  const rows = ["first", "second"].map((branch) =>
    agentEv(undefined, { branch, creator: "lead", running: true }));
  const now = Date.parse(NOW);
  const sent = [];
  const send = async (_, { body }) => sent.push(body.text);
  await nudgeUnlinked(dir, send, store, rows, now);
  await nudgeUnlinked(dir, send, store, [{ ...rows[1], running: false }], now + 30_000);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /branch "second"/);
});

test("a removed worktree cannot transfer its pending nudge to a replacement", async () => {
  const dir = seeded({}, { controllers: ["lead"] });
  const store = load(dir);
  const now = Date.parse(NOW);
  const start = agentEv("agent.started", { creator: "lead" });
  const send = async () => assert.fail("replacement worktree was nudged");
  rememberNudgeStarts(dir, store, [start], now);
  const worktree = { workspaceId: WS, branch: start.branch, merged: false };
  await nudgeUnlinked(dir, send, store, [{ ...worktree, tip: MERGE }], now + 10_000);
  await nudgeUnlinked(dir, send, store, [], now + 20_000, new Set([WS]));
  await nudgeUnlinked(dir, send, store, [{ ...worktree, tip: TIP }], now + 30_000);
});

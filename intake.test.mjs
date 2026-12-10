import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler } from "./process.mjs";
import { closeAll } from "./store.mjs";

import { createStreamReader, intakeAction, pruneIgnored, unlinkedWork } from "./intake.mjs";
import { load, newBoard, LINKS_MAX } from "./rules.mjs";
import { runTool } from "./tools.mjs";
import { applyWork } from "./work.mjs";

const workspace = { id: "test-workspace", name: "Test Workspace" };
const now = "2026-12-02T12:00:00.000Z";
const branch = "feat/work";
const start = (store, name = branch, action = "track", streams = [stream(name)]) =>
  intakeAction(store, streams, workspace, name, action, now);
const stream = (name = branch, fields = {}) => ({ workspaceId: workspace.id, branch: name, ahead: 1, tip: "a".repeat(40), ...fields });
const branchLink = (ref) => ({ kind: "branch", ref, by: "owner (page)" });
const merge = (store, name = branch, revision = "b".repeat(40), streams = []) =>
  applyWork(store, { type: "merge.landed", workspaceIds: [workspace.id], branch: name, tip: "a".repeat(40), revision }, now, streams);

function fixture() {
  const board = newBoard(workspace.id, workspace.name);
  board.settings = { controllers: ["admin"] };
  return { store: { boards: { [workspace.id]: board } }, board };
}

test("live work appears once per branch, grouped with its running agents", () => {
  const { store, board } = fixture();
  const rows = [stream(), stream(branch, { agentId: "worker", agentName: "Worker", creator: "admin" }),
    stream("merged", { merged: true }), stream("elsewhere", { workspaceId: "other" })];
  assert.deepEqual(unlinkedWork(store, rows, workspace.id).map(({ branch, agents }) => ({ branch, agents })), [
    { branch, agents: [{ id: "worker", name: "Worker" }] },
  ]);
  assert.deepEqual(board.settings.controllers, ["admin"]);
});

test("track links a Doing card, repeat refuses, and merge closes the card once", () => {
  const { store, board } = fixture();
  const card = start(store);
  assert.equal(card.column, "doing");
  assert.equal(card.links[0].ref, branch);
  assert.deepEqual(unlinkedWork(store, [stream()], workspace.id), []);
  assert.throws(() => start(store), /no longer available/);
  assert.throws(() => start(store, branch, "ignore"), /no longer available/);
  assert.equal(merge(store), 1);
  assert.equal(card.column, "done");
  assert.equal(merge(store), 0);
  assert.equal(Object.keys(board.cards).length, 1);
});

test("ignore persists on the workspace and merge does not create a card", () => {
  const { store, board } = fixture();
  assert.equal(start(store, branch, "ignore"), null);
  assert.deepEqual(board.ignoredBranches, [{ branch, tip: stream().tip }]);
  assert.deepEqual(unlinkedWork(store, [stream()], workspace.id), []);
  assert.throws(() => start(store), /no longer available/);
  assert.equal(merge(store), 0);
  assert.deepEqual(board.cards, {});
  assert.equal(unlinkedWork(store, [stream(branch, { workspaceId: "other" })], "other").length, 1);
});

test("a merge before either intake action leaves no card or ignore record", () => {
  for (const action of ["track", "ignore"]) {
    const { store, board } = fixture();
    assert.equal(merge(store), 0);
    assert.throws(() => start(store, branch, action, []), /no longer available/);
    assert.deepEqual(board.cards, {});
    assert.equal(board.ignoredBranches, undefined);
  }
});

test("a multi-branch card closes at the last distinct merge", () => {
  const { store } = fixture();
  const card = start(store);
  card.links.push(branchLink("feat/second"));
  assert.equal(merge(store), 1);
  assert.equal(card.column, "doing");
  assert.equal(merge(store), 0);
  const last = "c".repeat(40);
  assert.equal(merge(store, "feat/second", last), 1);
  assert.equal(card.column, "done");
  assert.equal(card.history.at(-1).reason, "merge " + last);
});

test("a branch with new commits invalidates that branch's earlier merge evidence", () => {
  const { store } = fixture();
  const card = start(store);
  card.links.push(branchLink("feat/second"));
  assert.equal(merge(store), 1);
  assert.equal(merge(store, "feat/second", "c".repeat(40), [stream(branch, { tip: "f".repeat(40) })]), 1);
  assert.equal(card.column, "doing");
});

test("a ref'd branch is hidden when the Board would link it (review-ext-r0 on 302)", () => {
  const { store, board } = fixture();
  store.settingsMoved = { at: now, from: "install", copied: [] };
  board.cards["302"] = { id: "302", title: "card 302", body: "", source: null, labels: [], priority: "medium",
    column: "doing", assignee: null, blockedBy: [], updatedAt: now, history: [],
    links: [{ kind: "branch", ref: "old-branch", title: "old-branch", by: "admin", at: now }] };
  const rows = [stream("review-ext-r0", { agentId: "worker-new", agentName: "Worker", creator: "admin", ref: "302", running: true })];
  assert.deepEqual(unlinkedWork(store, rows, workspace.id).map((row) => row.branch), []);
});

test("a ref'd branch with an outside creator stays listed so the controller sees it (token-floor-300 on 300)", () => {
  const { store, board } = fixture();
  store.settingsMoved = { at: now, from: "install", copied: [] };
  board.cards["300"] = { id: "300", title: "card 300", body: "", source: null, labels: [], priority: "medium",
    column: "doing", assignee: null, blockedBy: [], updatedAt: now, history: [],
    links: [{ kind: "agent", ref: "worker-old", title: "worker-old", by: "admin", at: now }] };
  const rows = [stream("token-floor-300", { agentId: "worker-new", agentName: "Worker", creator: "outsider", ref: "300", running: true })];
  assert.deepEqual(unlinkedWork(store, rows, workspace.id).map((row) => row.branch), ["token-floor-300"]);
  const card = intakeAction(store, rows, workspace, "token-floor-300", "track", now);
  assert.equal(card.column, "doing");
});

test("a ref'd branch is hidden when its card links nothing yet (opencode-first-launch on 274)", () => {
  const { store, board } = fixture();
  store.settingsMoved = { at: now, from: "install", copied: [] };
  board.cards["274"] = { id: "274", title: "card 274", body: "", source: null, labels: [], priority: "medium",
    column: "ready", assignee: null, blockedBy: [], updatedAt: now, history: [], links: [] };
  const rows = [stream("opencode-first-launch", { agentId: "worker-new", agentName: "Worker", creator: "admin", ref: "274", running: true })];
  assert.deepEqual(unlinkedWork(store, rows, workspace.id).map((row) => row.branch), []);
});

test("a ref'd branch stays listed when its card is full", () => {
  const { store, board } = fixture();
  store.settingsMoved = { at: now, from: "install", copied: [] };
  board.cards["320"] = { id: "320", title: "card 320", body: "", source: null, labels: [], priority: "medium",
    column: "ready", assignee: null, blockedBy: [], updatedAt: now, history: [],
    links: Array.from({ length: LINKS_MAX }, (_, i) => ({ kind: "branch", ref: `old/${i}`, title: `old/${i}`, by: "admin", at: now })) };
  const rows = [stream("feat/new", { agentId: "worker-new", agentName: "Worker", creator: "admin", ref: "320", running: true })];
  assert.deepEqual(unlinkedWork(store, rows, workspace.id).map((row) => row.branch), ["feat/new"]);
});

test("a stranger's branch link does not hide the branch from intake", () => {
  const { store, board } = fixture();
  board.cards["310"] = { id: "310", title: "card 310", body: "", source: null, labels: [], priority: "medium",
    column: "doing", assignee: null, blockedBy: [], updatedAt: now, history: [],
    links: [{ kind: "branch", ref: "feat/stranger", title: "feat/stranger", by: "worker", at: now }] };
  assert.deepEqual(unlinkedWork(store, [stream("feat/stranger", { agentId: "worker" })], workspace.id).map((row) => row.branch), ["feat/stranger"]);
});

test("a card holder's work branch suppresses intake and closes its card", () => {
  const { store } = fixture();
  const card = start(store);
  card.links = [];
  card.assignee = { agent: "worker" };
  const rows = [stream(branch, { agentId: "worker", running: false, merged: true, ahead: 0 })];
  assert.deepEqual(unlinkedWork(store, rows, workspace.id), []);
  assert.equal(merge(store, branch, undefined, rows), 1);
  assert.equal(card.column, "done");
});

test("board list names unlinked branches to the controller without adding workers", () => {
  const { store } = fixture();
  function list(agent) {
    return runTool(store, { protocol: "picode-tools/1", capability: "board", tool: "list", arguments: {},
      context: { agent, workspace: workspace.id } }, now, null, [stream()]).result;
  }
  assert.match(list("admin").content[0].text, /Unlinked work: feat\/work/);
  assert.deepEqual(list("admin").structuredContent.unlinkedBranches, [branch]);
  assert.equal(list("worker").structuredContent.unlinkedBranches, undefined);
  assert.deepEqual(list("worker").structuredContent.control.controllers, ["admin"]);
});

test("an intake click waits for a fresh scan even when an older poll is still running", async () => {
  const replies = [];
  const reader = createStreamReader(() => new Promise((resolve) => replies.push(resolve)));
  const poll = reader.read();
  const clicked = reader.read(true);
  assert.equal(replies.length, 1);
  replies[0]({ streams: [stream()] });
  await poll;
  assert.equal(replies.length, 2);
  replies[1]({ streams: [] });
  assert.deepEqual(await clicked, []);
});

test("an older host can omit the stream read without breaking board list", async () => {
  const { store } = fixture();
  const reader = createStreamReader(async () => { throw new Error("404"); });
  assert.equal(await reader.read(), null);
  assert.deepEqual(unlinkedWork(store, reader.rows, workspace.id), []);
});

test("Ignore applies to one tip, and a fresh snapshot prunes obsolete or missing branches", () => {
  const { store, board } = fixture();
  start(store, branch, "ignore");
  const advanced = [stream(branch, { tip: "f".repeat(40) })];
  assert.deepEqual(unlinkedWork(store, advanced, workspace.id).map((row) => row.branch), [branch]);
  assert.equal(pruneIgnored(board, advanced), true);
  assert.deepEqual(board.ignoredBranches, []);
  start(store, branch, "ignore");
  assert.equal(pruneIgnored(board, []), true);
  assert.deepEqual(board.ignoredBranches, []);
  board.ignoredBranches = [branch];
  assert.equal(unlinkedWork(store, [stream()], workspace.id).length, 1);
  assert.equal(pruneIgnored(board, [stream()]), true);
});

test("POST /intake checks the relay and fresh tip, persists Ignore, restores and tracks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "board-intake-"));
  let snapshot = [stream()];
  const server = createServer(createHandler({
    dataDir: dir, secret: "relay", streams: async (force) => {
      assert.equal(force, true);
      return snapshot;
    },
    workspaces: async () => [workspace],
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (action, secret = "relay", tip = stream().tip) => fetch(
    `http://127.0.0.1:${server.address().port}/intake`,
    { method: "POST", headers: { "x-picode-proxy-secret": secret }, body: JSON.stringify({ board: workspace.id, branch, action, tip }) },
  );
  assert.equal((await post("ignore", "wrong")).status, 403);
  assert.equal((await post("unknown")).status, 400);
  snapshot = null;
  assert.equal((await post("ignore")).status, 400);
  snapshot = [stream()];
  assert.equal((await post("ignore", "relay", "f".repeat(40))).status, 400);
  assert.equal((await post("ignore")).status, 200);
  closeAll();
  assert.deepEqual(load(dir).boards[workspace.id].ignoredBranches, [{ branch, tip: stream().tip }]);
  assert.equal((await post("unignore")).status, 200);
  assert.deepEqual(load(dir).boards[workspace.id].ignoredBranches, []);
  const tracked = await post("track");
  assert.equal(tracked.status, 200);
  assert.equal((await tracked.json()).card.column, "doing");
});

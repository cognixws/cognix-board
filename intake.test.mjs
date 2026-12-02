import assert from "node:assert/strict";
import { test } from "node:test";

import { createStreamReader, intakeAction, unlinkedWork } from "./intake.mjs";
import { newBoard } from "./rules.mjs";
import { runTool } from "./tools.mjs";
import { applyWork } from "./work.mjs";

const workspace = { id: "test-workspace", name: "Test Workspace" };
const now = "2026-12-02T12:00:00.000Z";
const branch = "feat/work";
const start = (store, name = branch, action = "track", streams = [stream(name)]) =>
  intakeAction(store, streams, workspace, name, action, now);
const stream = (name = branch, fields = {}) => ({ workspaceId: workspace.id, branch: name, ahead: 1, ...fields });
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
  assert.deepEqual(board.ignoredBranches, [branch]);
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

test("a card holder's work branch suppresses intake and closes its card", () => {
  const { store } = fixture();
  const card = start(store);
  card.links = [];
  card.assignee = { agent: "worker" };
  const rows = [stream(branch, { agentId: "worker" })];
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

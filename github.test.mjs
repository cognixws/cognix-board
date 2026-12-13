// Provider tests: node --test examples/extensions/board/github.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseRepo, parseApiBase, priorityOf, sourceOf, fetchIssues, syncStore,
  mirrorableNotes, mirrorText, mirrorNotes, backoffMs,
} from "./github.mjs";

const NOW = "2026-10-27T12:00:00.000Z";

function issue(n, over = {}) {
  return {
    number: n, title: `issue ${n}`, body: `body ${n}`, state: "open",
    labels: [], updated_at: NOW, ...over,
  };
}

test("parseRepo accepts owner/repo only", () => {
  assert.equal(parseRepo("octo/boards"), "octo/boards");
  assert.equal(parseRepo(""), "");
  assert.equal(parseRepo("just-owner"), "");
  assert.equal(parseRepo("../../etc"), "");
});

test("priorityOf reads priority:/pN labels", () => {
  assert.equal(priorityOf(["bug", "priority:high"]), "high");
  assert.equal(priorityOf(["p0"]), "high");
  assert.equal(priorityOf(["P1"]), "medium");
  assert.equal(priorityOf(["priority:low"]), "low");
  assert.equal(priorityOf(["p2"]), "low");
  assert.equal(priorityOf(["bug"]), "medium");
  assert.equal(priorityOf(["bug"], "high"), "high");
});

test("fetchIssues skips pull requests and follows Link next", async () => {
  const calls = [];
  const http = {
    httpsGet: async (url, headers) => {
      calls.push(url);
      assert.equal(headers.authorization, "Bearer tok");
      assert.equal(headers["user-agent"], "board");
      if (calls.length === 1) {
        return { status: 200, headers: { link: `<https://h/page2>; rel="next"` }, body: JSON.stringify([issue(1), { ...issue(2), pull_request: {} }]) };
      }
      return { status: 200, headers: {}, body: JSON.stringify([issue(3)]) };
    },
  };
  const out = await fetchIssues({ repo: "o/r", token: "tok", apiBase: "https://h" }, http);
  assert.deepEqual(out.map((i) => i.number), [1, 3]);
  assert.equal(calls.length, 2);
});

test("fetchIssues classifies auth and rate errors", async () => {
  const unauth = { httpsGet: async () => ({ status: 401, headers: {}, body: "{}" }) };
  await assert.rejects(fetchIssues({ repo: "o/r", token: "x" }, unauth), (e) => e.code === "auth");
  const limited = { httpsGet: async () => ({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9" }, body: "{}" }) };
  await assert.rejects(fetchIssues({ repo: "o/r", token: "x" }, limited), (e) => e.code === "rate");
  const broken = { httpsGet: async () => ({ status: 500, headers: {}, body: "" }) };
  await assert.rejects(fetchIssues({ repo: "o/r", token: "x" }, broken), (e) => e.code === "http");
});

test("syncStore creates, refreshes, closes and reopens", () => {
  const store = { boards: {} };
  let r = syncStore(store, "o/r", [issue(1, { labels: [{ name: "p0" }] }), issue(2, { state: "closed" })], "ws-1", NOW);
  assert.deepEqual(r, { created: 2, updated: 0, closed: 1, reopened: 0 });
  const c1 = store.boards["ws-1"].cards["001"];
  assert.equal(c1.column, "backlog");
  assert.equal(c1.priority, "high");
  assert.equal(c1.source, "github:o/r#1");
  assert.equal(store.boards["ws-1"].cards["002"].column, "done");

  // Refresh: agent state (column, assignee) survives; fields update.
  c1.column = "doing";
  c1.assignee = { agent: "a", since: NOW, leaseUntil: "2026-10-28T12:00:00.000Z" };
  r = syncStore(store, "o/r", [issue(1, { title: "renamed", labels: [{ name: "p2" }] })], "ws-1", NOW);
  assert.deepEqual(r, { created: 0, updated: 1, closed: 0, reopened: 0 });
  assert.equal(c1.column, "doing");
  assert.equal(c1.title, "renamed");
  assert.equal(c1.priority, "low");

  // Close then reopen transitions.
  r = syncStore(store, "o/r", [issue(1, { state: "closed" })], "ws-1", NOW);
  assert.equal(r.closed, 1);
  assert.equal(c1.column, "done");
  assert.equal(c1.closed, undefined, "upstream close moves to done without local closed badge");
  r = syncStore(store, "o/r", [issue(1)], "ws-1", NOW);
  assert.equal(r.reopened, 1);
  assert.equal(c1.column, "backlog");

  // A synced card closed locally (closed: <why>): preserved if upstream is also closed, cleared if upstream is open/reopens.
  c1.column = "done";
  c1.closed = { reason: "duplicate", by: "lead", at: NOW };
  r = syncStore(store, "o/r", [issue(1, { state: "closed", title: "still closed" })], "ws-1", NOW);
  assert.equal(c1.column, "done");
  assert.deepEqual(c1.closed, { reason: "duplicate", by: "lead", at: NOW });
  r = syncStore(store, "o/r", [issue(1, { state: "open" })], "ws-1", NOW);
  assert.equal(r.reopened, 1);
  assert.equal(c1.column, "backlog");
  assert.equal(c1.closed, undefined, "reopening upstream clears closed state");
});

test("mirrorableNotes takes only fresh unmirrored agent notes, from every board", () => {
  const store = { boards: { "ws-2": { cards: { "001": { id: "001", source: "github:o/r#7", history: [{ at: NOW, by: "a", event: "note: on another workspace's board" }] } } }, "ws-1": { cards: {
    "001": { id: "001", source: "github:o/r#1", history: [
      { at: "2026-10-20T00:00:00.000Z", by: "a", event: "note: old, stays local" },
      { at: NOW, by: "a", event: "note: fresh, goes upstream" },
      { at: NOW, by: "a", event: "note: already sent", mirrored: true },
      { at: NOW, by: "github-sync", event: "closed upstream" },
    ] },
    "002": { id: "002", source: null, history: [{ at: NOW, by: "a", event: "note: local card" }] },
  } } } };
  const out = mirrorableNotes(store, "2026-10-27T00:00:00.000Z");
  // Notes go back from every board: an imported card keeps its issue wherever it lives.
  assert.deepEqual(out.map((o) => o.number), [7, 1]);
  assert.equal(mirrorText(out[1].card, out[1].ev), "[board 001 · a] fresh, goes upstream");
});

test("mirrorNotes flags on 2xx and stops on failure", async () => {
  const ev1 = { at: NOW, by: "a", event: "note: one" };
  const ev2 = { at: NOW, by: "a", event: "note: two" };
  const card = { id: "001" };
  const posted = [];
  const http = {
    httpsPost: async (url, headers, payload) => {
      posted.push({ url, payload });
      return posted.length === 1 ? { status: 201, headers: {}, body: "{}" } : { status: 500, headers: {}, body: "" };
    },
  };
  const r = await mirrorNotes({}, [{ card, ev: ev1, repo: "o/r", number: 1 }, { card, ev: ev2, repo: "o/r", number: 1 }], http, "https://h", "tok");
  assert.deepEqual(r, { mirrored: 1 });
  assert.equal(ev1.mirrored, true);
  assert.equal(ev2.mirrored, undefined);
  assert.match(posted[0].url, /repos\/o\/r\/issues\/1\/comments/);
  assert.equal(posted[0].payload.body, "[board 001 · a] one");
});

test("backoffMs waits for the rate reset", () => {
  assert.ok(backoffMs({ code: "rate", reset: Math.floor(Date.now() / 1000) + 120 }) > 60_000);
  assert.equal(backoffMs({ code: "auth" }), 0);
  assert.equal(backoffMs(null), 0);
});

test("parseApiBase defaults and trims", () => {
  assert.equal(parseApiBase(""), "https://api.github.com");
  assert.equal(parseApiBase("http://127.0.0.1:8897/"), "http://127.0.0.1:8897");
  assert.equal(parseApiBase("https://ghe.corp/api/v3"), "https://api.github.com");
});

test("sourceOf formats the external id", () => {
  assert.equal(sourceOf("o/r", 809), "github:o/r#809");
});

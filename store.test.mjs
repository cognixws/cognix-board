// The Board's database (0.10.0): a store written and read back is the same
// store, every activity row is typed, the one-time move from boards.json
// follows its decision table row by row (store.mjs), and a tool call goes
// from the executor through the process into the database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { load, save, migrateLegacy, kindOf, closeAll } from "./store.mjs";
import { openStore, storeProblem, createHandler } from "./process.mjs";

const made = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "board-store-")); made.push(dir); return dir; };
after(() => { closeAll(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const NOW = "2026-11-20T12:00:00.000Z";
const WS = "picode-5fd7eb";

// A boards.json the way 0.9.0 wrote it: two boards, every kind of history
// entry, the fields the rules add over time (inbox, mirrored), a null source,
// a card with a field the store does not name, and the install's facts.
function legacy(cards = 29) {
  const board = { id: WS, name: "PiCode", workspace: WS, seq: cards, cards: {}, settings: { github_repo: "o/r", controllers: ["admin-1"], wip_limit: 3, dispatch_template: "" }, sync: { repo: "o/r", since: NOW, lastOk: NOW, issues: 4, mirrored: 1 } };
  for (let i = 1; i <= cards; i++) {
    const id = String(i).padStart(3, "0");
    board.cards[id] = {
      id, title: `card ${i}`, body: i % 2 ? "body with \"quotes\" and ünïcode" : "", source: i === 1 ? "github:o/r#1" : null,
      labels: i === 2 ? ["decision"] : [], priority: ["low", "medium", "high"][i % 3], column: ["backlog", "ready", "doing", "review", "blocked", "done"][i % 6],
      assignee: i === 3 ? { agent: "a1", since: NOW, leaseUntil: NOW } : null, blockedBy: i === 4 ? ["001"] : [], updatedAt: NOW,
      history: [
        { at: NOW, by: "admin-1", event: "created" },
        { at: NOW, by: "github-sync", event: "imported github:o/r#1" },
        { at: NOW, by: "a1", event: "claimed for 45m" },
        { at: NOW, by: "a1", event: "renewed for 30m" },
        { at: NOW, by: "a1", event: "note: half way", mirrored: true },
        { at: NOW, by: "board", event: "dispatch: filed for approval", inbox: "req-9" },
        { at: NOW, by: "admin-1", event: "moved to review" },
        { at: NOW, by: "admin-1", event: "released to ready" },
        { at: NOW, by: "github-sync", event: "closed upstream" },
        { at: NOW, by: "board", event: "renumbered from 007" },
        { at: NOW, by: "owner (page)", event: "something new" },
      ],
      ...(i === 5 ? { future: { kept: [1, 2] } } : {}),
    };
  }
  return {
    boards: { [WS]: board, other: { id: "other", name: "Site", workspace: "other", seq: 0, cards: {} } },
    settingsMoved: { at: NOW, from: "install", copied: ["controllers"] },
    adopted: { board: WS, name: "PiCode", cards: 3, at: NOW },
  };
}
const withLegacy = (store = legacy()) => { const dir = tmp(); writeFileSync(join(dir, "boards.json"), JSON.stringify(store, null, 2)); return dir; };
const typedHistory = (store) => {
  const out = structuredClone(store);
  for (const b of Object.values(out.boards)) for (const c of Object.values(b.cards)) c.history = c.history.map((h) => ({ ...h, kind: kindOf(h.event) }));
  return out;
};

test("every 0.9.0 history text reads as its kind", () => {
  const kinds = legacy(1).boards[WS].cards["001"].history.map((h) => kindOf(h.event));
  assert.deepEqual(kinds, ["created", "imported", "claimed", "renewed", "note", "dispatch", "moved", "released", "upstream", "renumbered", "event"]);
});

test("a store saved and loaded is the same store, rows typed", () => {
  const dir = tmp();
  const store = legacy(3);
  save(dir, store);
  assert.deepEqual(load(dir), typedHistory(store));
  const db = new DatabaseSync(join(dir, "data.db"));
  const rows = db.prepare("SELECT kind, text, data FROM card_events WHERE board = ? AND card = '001' ORDER BY n").all(WS);
  db.close();
  assert.equal(rows.length, 11);
  assert.deepEqual([rows[4].kind, JSON.parse(rows[4].data)], ["note", { mirrored: true }]);
  assert.deepEqual([rows[5].kind, JSON.parse(rows[5].data)], ["dispatch", { inbox: "req-9" }]);
});

test("save writes only what changed, and a removed card or board leaves no rows", () => {
  const dir = tmp();
  save(dir, legacy(3));
  const store = load(dir);
  store.boards[WS].cards["002"].title = "renamed";
  store.boards[WS].cards["002"].history.push({ at: NOW, by: "a1", kind: "note", event: "note: more" });
  assert.equal(save(dir, store), 1);
  assert.equal(save(dir, load(dir)), 0);
  delete store.boards[WS].cards["003"];
  delete store.boards.other;
  save(dir, store);
  const db = new DatabaseSync(join(dir, "data.db"));
  const left = db.prepare("SELECT COUNT(*) AS n FROM card_events WHERE card = '003'").get().n;
  const boards = db.prepare("SELECT COUNT(*) AS n FROM boards").get().n;
  db.close();
  assert.deepEqual([left, boards], [0, 1]);
  assert.equal(load(dir).boards[WS].cards["002"].history.at(-1).event, "note: more");
});

// ── The one-time move, row by row (store.mjs migrateLegacy) ────────

test("move row: no database record, no boards.json → nothing to move, none recorded", () => {
  const dir = tmp();
  assert.deepEqual(migrateLegacy(dir, { now: NOW }), { outcome: "none" });
  assert.deepEqual(load(dir), { boards: {} });
  assert.equal(migrateLegacy(dir).outcome, "already");
});

test("move row: boards.json only → every board, card, note and fact moves in; the file is kept renamed", () => {
  const src = legacy(29);
  const dir = withLegacy(src);
  const out = migrateLegacy(dir, { now: NOW });
  assert.deepEqual(out, { outcome: "imported", boards: 2, cards: 29, events: 29 * 11 });
  assert.deepEqual(load(dir), typedHistory(src));
  assert.equal(existsSync(join(dir, "boards.json")), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "boards.json.migrated"), "utf8")), src);
});

test("move row: both, the database already imported → not imported again; a file left by a failed rename is renamed", () => {
  const src = legacy(5);
  const dir = withLegacy(src);
  migrateLegacy(dir);
  // The rename after the commit failed (the process died in between): the file is back.
  writeFileSync(join(dir, "boards.json"), JSON.stringify(src));
  const store = load(dir);
  store.boards[WS].cards["001"].title = "changed after the move";
  save(dir, store);
  assert.equal(migrateLegacy(dir).outcome, "already");
  assert.equal(load(dir).boards[WS].cards["001"].title, "changed after the move");
  assert.equal(Object.keys(load(dir).boards[WS].cards).length, 5);
  assert.equal(existsSync(join(dir, "boards.json")), false);
});

test("move row: a boards.json that appears after none was recorded is left alone", () => {
  const dir = tmp();
  migrateLegacy(dir);
  writeFileSync(join(dir, "boards.json"), JSON.stringify(legacy(2)));
  assert.equal(migrateLegacy(dir).outcome, "already");
  assert.deepEqual(load(dir), { boards: {} });
  assert.equal(existsSync(join(dir, "boards.json")), true);
});

test("move row: the import fails midway → the database is as it was, the file untouched, the next start moves it", () => {
  const src = legacy(29);
  const dir = withLegacy(src);
  const before = readFileSync(join(dir, "boards.json"), "utf8");
  assert.throws(() => migrateLegacy(dir, { beforeCommit: () => { throw new Error("disk full"); } }), /disk full/);
  assert.deepEqual(load(dir), { boards: {} });
  assert.equal(readFileSync(join(dir, "boards.json"), "utf8"), before);
  const db = new DatabaseSync(join(dir, "data.db"));
  const rows = db.prepare("SELECT (SELECT COUNT(*) FROM cards) + (SELECT COUNT(*) FROM card_events) + (SELECT COUNT(*) FROM legacy_import) AS n").get().n;
  db.close();
  assert.equal(rows, 0);
  assert.equal(migrateLegacy(dir).outcome, "imported");
  assert.deepEqual(load(dir), typedHistory(src));
});

test("move row: the process refuses every call while the move failed, and serves the cards once it worked", async (t) => {
  const dir = withLegacy(legacy(2));
  openStore(dir, { beforeCommit: () => { throw new Error("disk full"); } });
  assert.match(storeProblem(), /could not move its cards.*disk full.*Nothing was lost/);
  assert.equal(existsSync(join(dir, "boards.json")), true);
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", toolKey: "k", storeError: storeProblem, onSync: async () => {} }));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(base + "/board");
  assert.deepEqual([page.status, /disk full/.test((await page.json()).error)], [503, true]);
  const call = { protocol: "picode-tools/1", capability: "board", tool: "list", arguments: {}, context: { dataDir: dir, agent: "a1", workspace: WS } };
  const refused = await (await fetch(base + "/tool", { method: "POST", headers: { "x-board-tool-key": "k" }, body: JSON.stringify(call) })).json();
  assert.deepEqual([refused.isError, /disk full/.test(refused.content[0].text)], [true, true]);
  assert.equal(openStore(dir).outcome, "imported");
  assert.equal(storeProblem(), "");
  const listed = await (await fetch(base + "/tool", { method: "POST", headers: { "x-board-tool-key": "k" }, body: JSON.stringify(call) })).json();
  assert.equal(listed.structuredContent.cards.length, 2);
  assert.equal((await fetch(base + "/board")).status, 200);
});

test("move row: a second process start changes nothing", () => {
  const dir = withLegacy(legacy(4));
  migrateLegacy(dir);
  const first = JSON.stringify(load(dir));
  assert.deepEqual(migrateLegacy(dir), { outcome: "already", was: "imported", file: false });
  assert.equal(JSON.stringify(load(dir)), first);
});

test("move row: an unreadable boards.json imports nothing and is kept as boards.json.unreadable", () => {
  const dir = withLegacy();
  writeFileSync(join(dir, "boards.json"), "{not json");
  assert.equal(migrateLegacy(dir).outcome, "unreadable");
  assert.deepEqual(load(dir), { boards: {} });
  assert.equal(readFileSync(join(dir, "boards.json.unreadable"), "utf8"), "{not json");
});

test("move row: a database with cards and no record of an import is never merged into", () => {
  const dir = withLegacy(legacy(2));
  const db = new DatabaseSync(join(dir, "data.db"));
  db.close();
  // Cards written by something else, before any move was recorded.
  const store = legacy(1);
  store.boards[WS].cards["001"].title = "someone else's";
  save(dir, store);
  assert.throws(() => migrateLegacy(dir), /already has cards/);
  assert.equal(load(dir).boards[WS].cards["001"].title, "someone else's");
  assert.equal(existsSync(join(dir, "boards.json")), true);
});

// ── The executor hands its call to the process ─────────────────────

const HERE = (f) => fileURLToPath(new URL(f, import.meta.url));

function startProcess(dir) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", HERE("./process.mjs")], {
    env: { PATH: process.env.PATH, PICODE_EXT_DATA: dir, PICODE_EXT_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  return child;
}
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("timed out");
}
function execute(dir, tool, args, agent = "a1") {
  const req = { protocol: "picode-tools/1", capability: "board", tool, arguments: args, context: { dataDir: dir, agent, workspace: WS }, settings: {} };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HERE("./execute.mjs")], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.on("close", () => resolve(JSON.parse(out)));
    child.stdin.end(JSON.stringify(req));
  });
}

test("a tool call goes from the executor through the process into the database, and moves boards.json in first", async (t) => {
  const dir = withLegacy(legacy(3));
  const proc = startProcess(dir);
  t.after(() => proc.kill("SIGTERM"));
  await until(() => existsSync(join(dir, "process.json")));
  assert.equal((statSync(join(dir, "process.json")).mode & 0o777), 0o600);
  const listed = await execute(dir, "list", {});
  assert.equal(listed.isError, undefined, JSON.stringify(listed));
  assert.equal(listed.structuredContent.cards.length, 3);
  const noted = await execute(dir, "comment", { card: "002", text: "through the process" });
  assert.equal(noted.content[0].text, "Noted on 002.");
  const db = new DatabaseSync(join(dir, "data.db"));
  const last = db.prepare("SELECT kind, text FROM card_events WHERE card = '002' ORDER BY n DESC LIMIT 1").get();
  db.close();
  assert.deepEqual({ ...last }, { kind: "note", text: "note: through the process" });
  assert.equal(existsSync(join(dir, "boards.json.migrated")), true);
  // A key that is not the process's opens nothing.
  const door = JSON.parse(readFileSync(join(dir, "process.json"), "utf8"));
  const r = await fetch(`http://127.0.0.1:${door.port}/tool`, { method: "POST", headers: { "x-board-tool-key": "guess" }, body: "{}" });
  assert.equal(r.status, 403);
  proc.kill("SIGTERM");
  await until(() => !existsSync(join(dir, "process.json")));
  // Stopped by the host, it leaves no journal beside the database: a restore
  // refuses a database with sidecars.
  await until(() => proc.exitCode !== null || proc.signalCode !== null);
  for (const side of ["-wal", "-shm", "-journal"]) assert.equal(existsSync(join(dir, "data.db" + side)), false, side);
});

test("with no process running, the executor says so and changes nothing", async () => {
  const dir = tmp();
  const out = await execute(dir, "comment", { card: "001", text: "x" });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /isn't running/);
  // Left behind by a process that died hard: its pid is gone.
  const gone = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => gone.on("close", r));
  writeFileSync(join(dir, "process.json"), JSON.stringify({ port: 9, key: "k", pid: gone.pid }));
  assert.match((await execute(dir, "list", {})).content[0].text, /isn't running/);
  // A live pid whose port refuses: nothing was sent.
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  writeFileSync(join(dir, "process.json"), JSON.stringify({ port, key: "k", pid: process.pid }));
  assert.match((await execute(dir, "list", {})).content[0].text, /isn't running/);
});

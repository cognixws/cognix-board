// board store: the cards live in the extension's own database (data.db,
// ADR-0230 item 8), which COGNIX[WS] migrates and carries in every backup.
// Only the extension's process opens it for writing; the tool executor hands
// its calls to the process (tools.mjs). The rules (rules.mjs) work on a plain
// object — { boards: { key: { …board, cards: { key: card } } }, …facts } —
// that load() reads from the tables and save() writes back, changing only
// the rows that differ.
//
// Before 0.10.0 that object was boards.json in the same folder, a file no
// backup carried. migrateLegacy() moves it in once and renames it
// boards.json.migrated; the decision table is in docs/plans/board-cards.md
// (C0) and each row is a test in store.test.mjs.
import { existsSync, readFileSync, readdirSync, renameSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

// node:sqlite is in every Node.js 22.13 and later (and 24, the release
// COGNIX[WS] installs). An older Node cannot open the cards: every call says
// so and nothing is changed, boards.json included.
let DatabaseSync = null;
export let sqliteMissing = "";
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  sqliteMissing = `The Board keeps its cards in a database that needs Node.js 22.13 or newer, and this computer runs ${process.version}. Update Node.js in Software; nothing was changed.`;
}

export const DB_NAME = "data.db";
export const LEGACY_NAME = "boards.json";
const MIGRATIONS = new URL("./storage/migrations/", import.meta.url);

// The database of a data folder: the host's PICODE_EXT_DB when it names the
// one in this folder, else <dataDir>/data.db (the same file; tests and a run
// outside COGNIX[WS] have no host).
export const dbPath = (dataDir) => join(dataDir, DB_NAME);

const conns = new Map();
export function openDb(dataDir) {
  if (sqliteMissing) throw new Error(sqliteMissing);
  const path = dbPath(dataDir);
  let db = conns.get(path);
  if (db) return db;
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  // The default rollback journal, not WAL: a restore refuses a database
  // with -wal or -shm beside it (internal/backup, stale sidecars must never
  // be applied to the restored file), and a WAL file left by a process the
  // host stopped would block every restore. A journal exists only while a
  // transaction runs.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON;");
  migrate(db);
  conns.set(path, db);
  return db;
}

// The host applies the package's migrations on install and update, and
// records each in _picode_migrations (internal/extensions/storage.go). A
// database it never saw (tests, a run outside COGNIX[WS]) gets the same
// files here, recorded in the same table, so the host later finds them
// applied and runs none twice. One the host migrated has nothing pending.
function migrate(db) {
  db.exec("CREATE TABLE IF NOT EXISTS _picode_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  let cur = db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM _picode_migrations").get().v;
  // A database 0.10.0 made by itself before this table: its schema is 001.
  if (!cur && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'boards'").get()) {
    db.prepare("INSERT INTO _picode_migrations (version, name, applied_at) VALUES (1, '001_board.sql', ?)").run(new Date().toISOString());
    cur = 1;
  }
  const dir = fileURLToPath(MIGRATIONS);
  const files = readdirSync(dir).map((f) => [Number(/^(\d+)_[\w-]+\.sql$/.exec(f)?.[1]), f]).filter(([v]) => v > cur).sort((a, b) => a[0] - b[0]);
  for (const [v, f] of files) {
    tx(db, () => {
      db.exec(readFileSync(join(dir, f), "utf8"));
      db.prepare("INSERT INTO _picode_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(v, f, new Date().toISOString());
    });
  }
}

// Closes every connection this process opened (tests, before removing a folder).
export function closeAll() {
  for (const db of conns.values()) { try { db.close(); } catch { /* already closed */ } }
  conns.clear();
}

// ── Activity kinds ─────────────────────────────────────────────
// Every history entry carries a kind beside its text, so links, ticks and
// merges read as such later. Entries from before 0.10.0 had text only; their
// kind is read from it.
export function kindOf(event) {
  const e = String(event ?? "");
  if (e === "created") return "created";
  if (e.startsWith("imported ")) return "imported";
  if (e.startsWith("claimed for ")) return "claimed";
  if (e.startsWith("renewed for ")) return "renewed";
  if (e === "released to ready") return "released";
  if (e.startsWith("moved to ")) return "moved";
  if (e.startsWith("note: ")) return "note";
  if (e.startsWith("dispatch:")) return "dispatch";
  if (e === "closed upstream" || e === "reopened upstream") return "upstream";
  if (e.startsWith("renumbered from ")) return "renumbered";
  if (e.startsWith("edited ")) return "edit";
  if (e.startsWith("linked ")) return "link";
  if (e.startsWith("unlinked ")) return "unlink";
  if (/^(added|ticked|unticked|removed) step: /.test(e)) return "check";
  return "event";
}

// ── Row codecs ─────────────────────────────────────────────────
// A field goes to its typed column when it has the column's type; anything
// else, and any field the table does not name, goes to extra as JSON, so a
// store read back equals the store written.
const BOARD = [["id", "id", "text"], ["name", "name", "text"], ["workspace", "workspace", "text"], ["seq", "seq", "int"], ["settings", "settings", "json"], ["sync", "sync", "json"]];
const CARD = [["id", "id", "text"], ["title", "title", "text"], ["body", "body", "text"], ["source", "source", "text"], ["labels", "labels", "json"], ["priority", "priority", "text"], ["column", "col", "text"], ["assignee", "assignee", "json"], ["blockedBy", "blocked_by", "json"], ["updatedAt", "updated_at", "text"], ["links", "links", "json"], ["checklist", "checklist", "json"]];
const EVENT = [["at", "at", "text"], ["by", "by", "text"], ["event", "text", "text"]];

function encode(obj, fields, skip = []) {
  const cols = {}, extra = {};
  const known = new Set(fields.map((f) => f[0]));
  for (const [field, col, type] of fields) {
    const v = obj[field];
    cols[col] = null;
    if (v === undefined) continue;
    if (type === "text" && typeof v === "string") cols[col] = v;
    else if (type === "int" && Number.isSafeInteger(v)) cols[col] = v;
    else if (type === "json") cols[col] = JSON.stringify(v);
    else extra[field] = v;
  }
  for (const [k, v] of Object.entries(obj)) if (!known.has(k) && !skip.includes(k) && v !== undefined) extra[k] = v;
  return { cols, extra: JSON.stringify(extra) };
}

function decode(row, fields, extraCol = "extra") {
  const out = {};
  for (const [field, col, type] of fields) {
    const v = row[col];
    if (v === null || v === undefined) continue;
    out[field] = type === "json" ? JSON.parse(v) : type === "int" ? Number(v) : v;
  }
  return Object.assign(out, JSON.parse(row[extraCol] || "{}"));
}

const eventRow = (h) => {
  const kind = typeof h.kind === "string" && h.kind ? h.kind : kindOf(h.event);
  const { cols, extra } = encode(h, EVENT, ["kind"]);
  return { ...cols, kind, data: extra };
};
const eventOf = (row) => ({ ...decode(row, EVENT, "data"), kind: row.kind });

// ── Load and save ──────────────────────────────────────────────
function read(db) {
  const store = { boards: {} };
  for (const row of db.prepare("SELECT key, value FROM meta ORDER BY key").all()) store[row.key] = JSON.parse(row.value);
  for (const row of db.prepare("SELECT * FROM boards ORDER BY rowid").all()) store.boards[row.key] = { ...decode(row, BOARD), cards: {} };
  for (const row of db.prepare("SELECT * FROM cards ORDER BY rowid").all()) {
    const board = store.boards[row.board];
    if (board) board.cards[row.key] = { ...decode(row, CARD), history: [] };
  }
  for (const row of db.prepare("SELECT * FROM card_events ORDER BY board, card, n").all()) {
    const card = store.boards[row.board]?.cards[row.card];
    if (card) card.history.push(eventOf(row));
  }
  return store;
}

// The store as the rules see it. A database that cannot be read throws: the
// caller answers with the reason, never with an empty board a person could
// start filling over the cards they have.
export function load(dataDir) {
  return read(openDb(dataDir));
}

// One card's rows as text, to tell which cards changed.
const cardSig = (card) => JSON.stringify(card);
const boardSig = (board) => { const { cards, ...rest } = board; return JSON.stringify(rest); };

function write(db, store, current) {
  const was = current ?? read(db);
  const boards = store.boards ?? {};
  const upBoard = db.prepare(`INSERT INTO boards (key, id, name, workspace, seq, settings, sync, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET id = excluded.id, name = excluded.name, workspace = excluded.workspace, seq = excluded.seq, settings = excluded.settings, sync = excluded.sync, extra = excluded.extra`);
  const upCard = db.prepare(`INSERT INTO cards (board, key, id, title, body, source, labels, priority, col, assignee, blocked_by, updated_at, links, checklist, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(board, key) DO UPDATE SET id = excluded.id, title = excluded.title, body = excluded.body, source = excluded.source, labels = excluded.labels, priority = excluded.priority, col = excluded.col, assignee = excluded.assignee, blocked_by = excluded.blocked_by, updated_at = excluded.updated_at, links = excluded.links, checklist = excluded.checklist, extra = excluded.extra`);
  const delEvents = db.prepare("DELETE FROM card_events WHERE board = ? AND card = ?");
  const addEvent = db.prepare("INSERT INTO card_events (board, card, n, at, by, kind, text, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const delCard = db.prepare("DELETE FROM cards WHERE board = ? AND key = ?");
  const delBoard = db.prepare("DELETE FROM boards WHERE key = ?");
  const upMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const delMeta = db.prepare("DELETE FROM meta WHERE key = ?");
  let rows = 0;

  for (const key of Object.keys(was.boards)) if (!boards[key]) { delBoard.run(key); rows++; }
  for (const [key, board] of Object.entries(boards)) {
    const old = was.boards[key];
    if (!old || boardSig(old) !== boardSig(board)) {
      const { cols, extra } = encode(board, BOARD, ["cards"]);
      upBoard.run(key, cols.id, cols.name, cols.workspace, cols.seq, cols.settings, cols.sync, extra);
      rows++;
    }
    const cards = board.cards ?? {};
    for (const ck of Object.keys(old?.cards ?? {})) if (!cards[ck]) { delCard.run(key, ck); rows++; }
    for (const [ck, card] of Object.entries(cards)) {
      if (old?.cards?.[ck] && cardSig(old.cards[ck]) === cardSig(card)) continue;
      const { cols, extra } = encode(card, CARD, ["history"]);
      upCard.run(key, ck, cols.id, cols.title, cols.body, cols.source, cols.labels, cols.priority, cols.col, cols.assignee, cols.blocked_by, cols.updated_at, cols.links, cols.checklist, extra);
      delEvents.run(key, ck);
      (card.history ?? []).forEach((h, n) => {
        const e = eventRow(h ?? {});
        addEvent.run(key, ck, n, e.at, e.by, e.kind, e.text, e.data);
      });
      rows++;
    }
  }
  for (const [k, v] of Object.entries(store)) {
    if (k === "boards") continue;
    if (v === undefined) { delMeta.run(k); continue; }
    if (JSON.stringify(was[k]) !== JSON.stringify(v)) { upMeta.run(k, JSON.stringify(v)); rows++; }
  }
  return rows;
}

// Writes what changed since the database's current state, in one
// transaction. A fact the store does not carry at the top level is kept
// (only an explicit undefined removes it), so a store read before an await
// cannot drop one written meanwhile.
export function save(dataDir, store) {
  const db = openDb(dataDir);
  return tx(db, () => write(db, store));
}

function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* the transaction is gone */ }
    throw e;
  }
}

// The store with every history entry typed, the way it reads back.
const typed = (store) => {
  const out = structuredClone(store);
  for (const b of Object.values(out.boards ?? {})) {
    for (const c of Object.values(b.cards ?? {})) {
      c.history = (c.history ?? []).map((h) => ({ ...(h ?? {}), kind: typeof h?.kind === "string" && h.kind ? h.kind : kindOf(h?.event) }));
    }
  }
  return out;
};
const counts = (store) => {
  const boards = Object.values(store.boards ?? {});
  const cards = boards.flatMap((b) => Object.values(b.cards ?? {}));
  return { boards: boards.length, cards: cards.length, events: cards.reduce((n, c) => n + (c.history ?? []).length, 0) };
};

// ── The one-time move from boards.json ─────────────────────────
//
//   data.db says imported   boards.json   outcome
//   no                      absent        nothing to move; "none" recorded
//   no                      readable      every board, card, note and fact
//                                         goes in one transaction, read back
//                                         and compared; the file becomes
//                                         boards.json.migrated
//   no                      unreadable    nothing imported; the file becomes
//                                         boards.json.unreadable, kept
//   no                      import fails  rolled back: the database is as it
//                                         was, the file untouched; the
//                                         Board refuses every call with the
//                                         reason and tries again at the
//                                         next start
//   yes                     present       not imported again (a second
//                                         start, or a rename that failed
//                                         after the commit); renamed now.
//                                         A file that appears after "none"
//                                         was recorded is left alone
//   yes                     absent        nothing to do
//
// Returns { outcome, …counts }: none, imported, unreadable, already.
// `deps.beforeCommit(db)` lets a test fail the import midway.
export function migrateLegacy(dataDir, deps = {}) {
  const db = openDb(dataDir);
  const file = join(dataDir, LEGACY_NAME);
  const now = deps.now ?? new Date().toISOString();
  const keep = (suffix) => { try { renameSync(file, file + suffix); } catch { /* the next start renames it */ } };
  const out = tx(db, () => {
    const done = db.prepare("SELECT outcome, boards, cards, events FROM legacy_import ORDER BY rowid DESC LIMIT 1").get();
    if (done) return { outcome: "already", was: done.outcome, file: existsSync(file) };
    if (!existsSync(file)) {
      db.prepare("INSERT INTO legacy_import (at, outcome) VALUES (?, 'none')").run(now);
      return { outcome: "none" };
    }
    let legacy;
    try {
      legacy = JSON.parse(readFileSync(file, "utf8"));
      if (!legacy || typeof legacy !== "object" || !legacy.boards || typeof legacy.boards !== "object") throw new Error("no boards in it");
    } catch (e) {
      db.prepare("INSERT INTO legacy_import (at, outcome, note) VALUES (?, 'unreadable', ?)").run(now, String(e.message).slice(0, 300));
      return { outcome: "unreadable", note: e.message };
    }
    const already = read(db);
    if (Object.keys(already.boards).length) {
      // A database with cards of its own and no record of an import was
      // written by something else: nothing is merged into it.
      throw new Error("The Board's database already has cards and boards.json was never moved in; nothing was changed. Keep both files and tell COGNIX[WS]'s support.");
    }
    const want = typed(legacy);
    write(db, want, already);
    const got = read(db);
    if (!isDeepStrictEqual(got, JSON.parse(JSON.stringify(want)))) throw new Error("The cards read back from the database differ from boards.json; nothing was changed.");
    const n = counts(want);
    db.prepare("INSERT INTO legacy_import (at, outcome, boards, cards, events) VALUES (?, 'imported', ?, ?, ?)").run(now, n.boards, n.cards, n.events);
    deps.beforeCommit?.(db);
    return { outcome: "imported", ...n };
  });
  // A file that shows up after the database recorded none was never moved
  // in: it is left where it is, and /status says so.
  if (out.outcome === "imported" || (out.outcome === "already" && out.file && out.was === "imported")) keep(".migrated");
  if (out.outcome === "unreadable" || (out.outcome === "already" && out.file && out.was === "unreadable")) keep(".unreadable");
  return out;
}

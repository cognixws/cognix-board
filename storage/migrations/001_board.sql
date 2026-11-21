-- The Board's own database (0.10.0, plan board-cards C0). Before it, boards,
-- cards, notes and each board's settings lived in boards.json beside it,
-- which no backup carried; the process moves that file in once
-- (store.mjs, migrateLegacy) and keeps it renamed boards.json.migrated.
-- IF NOT EXISTS: store.mjs applies this same file to a database the host has
-- not migrated (the tests, a run outside COGNIX[WS]); the host then records
-- it as applied without changing anything.

-- One board per workspace. key is the board's key in the store (the
-- workspace's id; "main" for the one board from before 0.8.0). settings and
-- sync are JSON; extra keeps any other field the store carries, so nothing
-- is lost moving in or out.
CREATE TABLE IF NOT EXISTS boards (
  key       TEXT PRIMARY KEY,
  id        TEXT,
  name      TEXT,
  workspace TEXT,
  seq       INTEGER,
  settings  TEXT,
  sync      TEXT,
  extra     TEXT NOT NULL DEFAULT '{}'
);

-- A card. labels, assignee and blocked_by are JSON; extra as above.
CREATE TABLE IF NOT EXISTS cards (
  board      TEXT NOT NULL REFERENCES boards(key) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  id         TEXT,
  title      TEXT,
  body       TEXT,
  source     TEXT,
  labels     TEXT,
  priority   TEXT,
  col        TEXT,
  assignee   TEXT,
  blocked_by TEXT,
  updated_at TEXT,
  extra      TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (board, key)
);
CREATE INDEX IF NOT EXISTS cards_col ON cards(board, col);

-- A card's activity, in order (n). kind types the row (created, imported,
-- claimed, renewed, released, moved, note, dispatch, upstream, renumbered,
-- event); text is what the page shows; data keeps the rest (the Inbox item
-- a dispatch filed, whether a note went to GitHub, the column a move went to).
CREATE TABLE IF NOT EXISTS card_events (
  board TEXT NOT NULL,
  card  TEXT NOT NULL,
  n     INTEGER NOT NULL,
  at    TEXT,
  by    TEXT,
  kind  TEXT NOT NULL,
  text  TEXT,
  data  TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (board, card, n),
  FOREIGN KEY (board, card) REFERENCES cards(board, key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS card_events_kind ON card_events(board, kind);

-- The store's other top-level facts (settingsMoved, adopted, the install's
-- sync record from before 0.9.0), as JSON by name.
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- The one-time move from boards.json: when, what it held, what came of it.
CREATE TABLE IF NOT EXISTS legacy_import (
  at      TEXT NOT NULL,
  outcome TEXT NOT NULL,
  boards  INTEGER NOT NULL DEFAULT 0,
  cards   INTEGER NOT NULL DEFAULT 0,
  events  INTEGER NOT NULL DEFAULT 0,
  note    TEXT NOT NULL DEFAULT ''
);

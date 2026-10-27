// picode-board background process: provider sync skeleton plus a status
// endpoint. Sync providers (github, linear, jira) land here next; with none
// configured the process keeps the store healthy and answers /status.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.PICODE_EXT_DATA ?? new URL("../.data", import.meta.url).pathname;
const port = Number(process.env.PICODE_EXT_PORT ?? 0);
const storeFile = join(dataDir, "boards.json");

function readStore() {
  try {
    if (existsSync(storeFile)) return JSON.parse(readFileSync(storeFile, "utf8"));
  } catch { /* repaired below */ }
  return { boards: {} };
}

// One sync tick: each configured provider upserts its issues by external id.
// No providers are configured in this scaffold, so a tick only repairs the
// store shape and reports what it would sync.
function syncTick() {
  mkdirSync(dataDir, { recursive: true });
  const store = readStore();
  if (!store.boards || typeof store.boards !== "object") store.boards = {};
  writeFileSync(storeFile, JSON.stringify(store, null, 2));
  return { providers: [], upserted: 0 };
}

const server = createServer((req, res) => {
  if (req.url === "/status") {
    const store = readStore();
    const boards = Object.values(store.boards);
    const cards = boards.reduce((n, b) => n + Object.keys(b.cards ?? {}).length, 0);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: process.env.PICODE_EXT_ID ?? "picode-board", boards: boards.length, cards, providers: [] }));
  } else {
    res.writeHead(404);
    res.end("not found");
  }
});

server.listen(port, "127.0.0.1", () => {
  const tick = syncTick();
  console.log(`picode-board: store at ${storeFile}; providers: ${tick.providers.join(", ") || "none configured"}`);
});

const timer = setInterval(() => { syncTick(); }, 5 * 60 * 1000);
timer.unref();

// picode-board background process: GitHub Issues provider plus a status
// endpoint. Each tick reads its settings through PiCode's Host API
// (GET /api/ext/v1/settings with the extension token), syncs the
// configured repo, and mirrors fresh agent notes back as issue comments.
// With no repo/token configured the process keeps the store healthy and
// answers /status.
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  parseRepo, parseApiBase, fetchIssues, syncStore, mirrorableNotes,
  mirrorNotes, providerId, backoffMs,
} from "./github.mjs";

const dataDir = process.env.PICODE_EXT_DATA ?? new URL("../.data", import.meta.url).pathname;
const port = Number(process.env.PICODE_EXT_PORT ?? 0);
const storeFile = join(dataDir, "boards.json");
const SYNC_EVERY_MS = 5 * 60 * 1000;

const status = { providers: [], lastOk: null, lastError: null, lastTick: null };

function readStore() {
  try {
    if (existsSync(storeFile)) return JSON.parse(readFileSync(storeFile, "utf8"));
  } catch { /* repaired below */ }
  return { boards: {} };
}

function writeStore(store) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(storeFile, JSON.stringify(store, null, 2));
}

// The daemon serves the Host API over loopback HTTPS with PiCode's own
// (mkcert) certificate, which node does not trust out of the box. Try the
// mkcert CA in its usual places; without it, verify nothing — but only for
// this loopback call (api.github.com keeps full verification). The token
// header still authenticates, and loopback forgery already owns the box.
// Platform debt: the supervisor should hand processes the CA directly
// (e.g. PICODE_CA_FILE) instead of every process rediscovering it.
const hostTLS = { verified: false, how: "none" };

function hostTLSOptions() {
  const cands = [];
  if (process.env.MKCERT_CAROOT) cands.push(join(process.env.MKCERT_CAROOT, "rootCA.pem"));
  cands.push(join(homedir(), ".local", "share", "mkcert", "rootCA.pem"));
  cands.push(join(homedir(), ".mkcert", "rootCA.pem"));
  for (const f of cands) {
    try {
      const ca = readFileSync(f);
      hostTLS.verified = true;
      hostTLS.how = f;
      return { ca };
    } catch { /* next candidate */ }
  }
  hostTLS.how = "unverified-loopback";
  return { rejectUnauthorized: false };
}

function hostCall(path) {
  const base = process.env.PICODE_URL;
  const token = process.env.PICODE_EXT_TOKEN;
  if (!base || !token) return Promise.resolve({ values: {}, secrets: {} });
  const url = new URL(path, base);
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    return Promise.reject(new Error("host calls stay on loopback"));
  }
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      ...hostTLSOptions(),
      headers: { "X-PiCode-Extension-Token": token },
    }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`settings answered ${res.statusCode}`));
          return;
        }
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`bad settings JSON: ${e.message}`)); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function hostSettings() {
  return hostCall("/api/ext/v1/settings");
}

let rateBackoffUntil = 0;

async function syncTick() {
  mkdirSync(dataDir, { recursive: true });
  status.lastTick = new Date().toISOString();
  let settings = { values: {}, secrets: {} };
  try {
    settings = await hostSettings();
  } catch (e) {
    status.lastError = `settings: ${e.message}`;
    return status;
  }
  const repo = parseRepo(settings.values?.github_repo);
  const token = String(settings.secrets?.github_token ?? "").trim();
  const apiBase = parseApiBase(settings.values?.github_api);
  if (!repo || !token) {
    status.providers = [];
    status.lastError = null;
    writeStore(readStore()); // repair shape only
    return status;
  }
  if (Date.now() < rateBackoffUntil) return status;
  const store = readStore();
  store.sync ??= {};
  const prev = store.sync.github ?? {};
  if (!prev.since) prev.since = status.lastTick;
  try {
    const issues = await fetchIssues({ repo, token, apiBase });
    const counts = syncStore(store, repo, issues);
    const pending = mirrorableNotes(store, prev.since);
    const { mirrored } = await mirrorNotes(store, pending, undefined, apiBase, token);
    prev.lastOk = status.lastTick;
    prev.issues = issues.length;
    prev.mirrored = (prev.mirrored ?? 0) + mirrored;
    prev.error = null;
    status.lastError = null;
    status.lastOk = status.lastTick;
    status.providers = [{ id: providerId(repo), ...counts, openUpstream: issues.filter((i) => i.state !== "closed").length }];
  } catch (e) {
    prev.error = e.message;
    status.lastError = `github: ${e.message}`;
    if (e.code === "rate") rateBackoffUntil = Date.now() + backoffMs(e);
  }
  store.sync.github = prev;
  writeStore(store);
  return status;
}

const server = createServer((req, res) => {
  if (req.url === "/status") {
    const store = readStore();
    const boards = Object.values(store.boards ?? {});
    const cards = boards.reduce((n, b) => n + Object.keys(b.cards ?? {}).length, 0);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: process.env.PICODE_EXT_ID ?? "picode-board",
      boards: boards.length, cards, ...status, hostTLS,
    }));
  } else {
    res.writeHead(404);
    res.end("not found");
  }
});

server.listen(port, "127.0.0.1", () => {
  syncTick().then((s) => {
    console.log(`picode-board: store at ${storeFile}; providers: ${s.providers.map((p) => p.id).join(", ") || "none configured"}${s.lastError ? `; last error: ${s.lastError}` : ""}; host TLS: ${hostTLS.verified ? `verified (${hostTLS.how})` : hostTLS.how}`);
  });
});

const timer = setInterval(() => { syncTick().catch(() => {}); }, SYNC_EVERY_MS);
timer.unref();

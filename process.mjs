// board background process: GitHub Issues provider, the status
// endpoint and the live page's read/write endpoints. Each tick reads its
// settings through PiCode's Host API (GET /api/ext/v1/settings with the
// extension token), syncs the configured repo, and mirrors fresh notes back
// as issue comments. With no repo/token configured the process keeps the
// store healthy and answers /status and /board.
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  parseRepo, parseApiBase, fetchIssues, syncStore, mirrorableNotes,
  mirrorNotes, providerId, backoffMs,
} from "./github.mjs";
import { load, save, ops, summary, parseControllers, COLUMNS } from "./rules.mjs";

const dataDir = process.env.PICODE_EXT_DATA ?? new URL("../.data", import.meta.url).pathname;
const port = Number(process.env.PICODE_EXT_PORT ?? 0);
const SYNC_EVERY_MS = 5 * 60 * 1000;

// The proxy secret the daemon adds on the page's relayed calls. Writes
// require it, so a random local program cannot mutate the board through
// this port; reads stay open like /status (loopback only anyway).
const proxySecret = process.env.PICODE_EXT_PROXY_SECRET ?? "";

const status = { providers: [], lastOk: null, lastError: null, lastErrorCode: null, lastTick: null };
let cachedWipLimit = 2; // refreshed each tick from the settings; the page reads the cache
// The agents that control cards with the tools (setting `controllers`), for
// the page to name. The tools read the setting themselves on every call;
// nothing this process writes is held to it: the person's moves on the page
// and the dispatch pass go on whatever the list says.
let cachedControllers = [];

// The daemon hands PICODE_URL and, on HTTPS, PICODE_CA_FILE — the anchor
// that validates its certificate — so the Host API call verifies properly.
// Without a CA on the env, fall back to the local certificate authority's
// root in the data dir, and verify nothing as the last resort — but only for
// this loopback call (api.github.com keeps full verification). The token
// header still authenticates, and loopback forgery already owns the box.
const hostTLS = { verified: false, how: "none" };

function hostTLSOptions() {
  if (process.env.PICODE_CA_FILE) {
    try {
      const ca = readFileSync(process.env.PICODE_CA_FILE);
      hostTLS.verified = true;
      hostTLS.how = process.env.PICODE_CA_FILE;
      return { ca };
    } catch { /* fall through to the known places */ }
  }
  const cands = [join(process.env.PICODE_DATA || join(homedir(), ".picode"), "ca", "root.pem")];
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

function hostCall(path, { method = "GET", body } = {}) {
  const base = process.env.PICODE_URL;
  const token = process.env.PICODE_EXT_TOKEN;
  if (!base || !token) return Promise.resolve({ values: {}, secrets: {} });
  const url = new URL(path, base);
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    return Promise.reject(new Error("host calls stay on loopback"));
  }
  const secure = url.protocol !== "http:";
  const doRequest = secure ? httpsRequest : httpRequest;
  const tls = secure ? hostTLSOptions() : {};
  return new Promise((resolve, reject) => {
    const req = doRequest(url, {
      ...tls,
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), "X-PiCode-Extension-Token": token },
    }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${method} ${path} answered ${res.statusCode}: ${data.slice(0, 200)}`));
          return;
        }
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`bad JSON from ${path}: ${e.message}`)); }
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function hostSettings() {
  const settings = await hostCall("/api/ext/v1/settings");
  cachedWipLimit = Number(settings.values?.wip_limit) || 2;
  cachedControllers = parseControllers(settings.values?.controllers);
  return settings;
}

// The agents the cards name, by id: name, CLI and live state, read through
// the Host API (agents:read). The answer is kept so a page that polls every
// 5 s does not make the host list its agents each time: a few seconds while
// some card is held (the state on it is live), minutes when none is and only
// the names in the histories matter. null means the host did not answer or
// the permission is not granted yet; the page then shows the raw id.
const AGENTS_LIVE_MS = 8000;
const AGENTS_IDLE_MS = 5 * 60 * 1000;
let agentsCache = { at: 0, map: null };

const anyHeld = (store) => Object.values(store.boards ?? {}).some((b) => Object.values(b.cards ?? {}).some((c) => c.assignee));

async function hostAgents(store) {
  if (!process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) return null;
  if (Date.now() - agentsCache.at < (anyHeld(store) ? AGENTS_LIVE_MS : AGENTS_IDLE_MS)) return agentsCache.map;
  let map = null;
  try {
    const out = await hostCall("/api/ext/v1/agents");
    map = {};
    for (const a of out.agents ?? []) map[a.id] = { name: a.name, cli: a.cli, state: a.state ?? "", running: !!a.running };
  } catch { /* the page falls back to ids */ }
  agentsCache = { at: Date.now(), map };
  return map;
}

// Only the agents the page names leave the process: a card's holder, whoever
// wrote in its history, and the agents that control cards.
export function agentsOnCards(store, all, controllers = []) {
  if (!all) return null;
  const out = {};
  for (const id of controllers) if (all[id]) out[id] = all[id];
  for (const board of Object.values(store.boards ?? {})) {
    for (const card of Object.values(board.cards ?? {})) {
      const ids = [card.assignee?.agent, ...(card.history ?? []).map((h) => h.by)];
      for (const id of ids) if (id && all[id]) out[id] = all[id];
    }
  }
  return out;
}

// What the page says about GitHub: off (not configured), ok, or stopped
// with the reason in words the page can turn into one sentence.
export function githubView(store, st = status) {
  const g = store.sync?.github ?? {};
  let repo = g.repo ?? null;
  if (!repo) {
    for (const board of Object.values(store.boards ?? {})) {
      const hit = Object.values(board.cards ?? {}).find((c) => typeof c.source === "string" && c.source.startsWith("github:"));
      if (hit) { repo = hit.source.slice(7).split("#")[0]; break; }
    }
  }
  const err = st.lastError ?? "";
  if (err.startsWith("settings:")) return { state: "stopped", why: "settings", repo, lastOk: g.lastOk ?? null };
  if (err.startsWith("github:")) return { state: "stopped", why: st.lastErrorCode === "auth" ? "token" : "github", repo, lastOk: g.lastOk ?? null };
  if (!st.providers.length) return { state: "off" };
  return { state: "ok", repo, lastOk: g.lastOk ?? st.lastOk, issues: g.issues ?? 0 };
}

let rateBackoffUntil = 0;

async function syncTick() {
  save(dataDir, load(dataDir)); // keep the store healthy even with no provider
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
    return status;
  }
  if (Date.now() < rateBackoffUntil) return status;
  const store = load(dataDir);
  store.sync ??= {};
  const prev = store.sync.github ?? {};
  if (!prev.since) prev.since = status.lastTick;
  try {
    const issues = await fetchIssues({ repo, token, apiBase });
    const counts = syncStore(store, repo, issues);
    const pending = mirrorableNotes(store, prev.since);
    const { mirrored } = await mirrorNotes(store, pending, undefined, apiBase, token);
    prev.lastOk = status.lastTick;
    prev.repo = repo;
    prev.issues = issues.length;
    prev.mirrored = (prev.mirrored ?? 0) + mirrored;
    prev.error = null;
    status.lastError = null;
    status.lastErrorCode = null;
    status.lastOk = status.lastTick;
    status.providers = [{ id: providerId(repo), ...counts, openUpstream: issues.filter((i) => i.state !== "closed").length }];
  } catch (e) {
    prev.error = e.message;
    status.lastError = `github: ${e.message}`;
    status.lastErrorCode = e.code ?? null;
    if (e.code === "rate") rateBackoffUntil = Date.now() + backoffMs(e);
  }
  store.sync.github = prev;
  save(dataDir, store);
  return status;
}

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 100_000) { reject(new Error("Request body too large.")); req.destroy(); }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// The page's endpoints. GET /board returns the store and the sync facts;
// the POST routes run the same rules.mjs ops the agent executor runs.
export function createHandler(deps = {}) {
  const dirs = { dataDir: deps.dataDir ?? dataDir, secret: deps.secret ?? proxySecret, onSync: deps.onSync ?? syncTick, agents: deps.agents ?? hostAgents, controllers: deps.controllers ?? (() => cachedControllers) };
  return async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/status") {
      const store = load(dirs.dataDir);
      const boards = Object.values(store.boards ?? {});
      const cards = boards.reduce((n, b) => n + Object.keys(b.cards ?? {}).length, 0);
      json(res, 200, { id: process.env.PICODE_EXT_ID ?? "board", boards: boards.length, cards, ...status, hostTLS });
      return;
    }
    if (req.method === "GET" && url.pathname === "/board") {
      const store = load(dirs.dataDir);
      json(res, 200, {
        boards: store.boards ?? {}, sync: store.sync ?? {}, wip_limit: cachedWipLimit,
        providers: status.providers, lastOk: status.lastOk, lastError: status.lastError, lastTick: status.lastTick,
        github: githubView(store), controllers: dirs.controllers(),
        agents: agentsOnCards(store, await dirs.agents(store), dirs.controllers()),
      });
      return;
    }
    const writes = { "/card": "create", "/move": "move", "/comment": "comment", "/release": "release" };
    if (req.method === "POST" && writes[url.pathname]) {
      if (dirs.secret && req.headers["x-picode-proxy-secret"] !== dirs.secret) {
        json(res, 403, { error: "Writes go through PiCode's page relay." });
        return;
      }
      let args;
      try { args = JSON.parse(await readBody(req) || "{}"); }
      catch { json(res, 400, { error: "Bad JSON body." }); return; }
      if (url.pathname === "/comment" && (!args.card || !args.text)) { json(res, 400, { error: "A note needs its card and text." }); return; }
      if (url.pathname === "/move" && !args.card) { json(res, 400, { error: "Move needs its card." }); return; }
      if (url.pathname === "/card" && !args.title) { json(res, 400, { error: "Give the card a title." }); return; }
      try {
        const now = new Date().toISOString();
        const store = load(dirs.dataDir);
        const out = writes[url.pathname] === "create"
          ? ops.create(store, args, { agent: "owner (page)", now })
          : { card: ops[writes[url.pathname]](store, args, { agent: "owner (page)", now }) };
        if (!out.duplicate) save(dirs.dataDir, store);
        json(res, 200, { ok: true, card: summary(out.card), duplicate: !!out.duplicate });
      } catch (e) {
        json(res, 400, { error: e.message });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/sync") {
      dirs.onSync().catch(() => {});
      json(res, 202, { ok: true });
      return;
    }
    json(res, 404, { error: "not found" });
  };
}

const DISPATCH_EVERY_MS = 60 * 1000;

export const dispatchWorkspace = (list) => (list ?? []).find((w) => w.extensionOn)?.id ?? null;

// Cards that entered ready go to the host once per card, marked by the
// card's own history so a restart cannot double-dispatch. A card the owner
// moved out of ready before the tick dispatches when it is ready again;
// that is the rule the column exists for.
// It is the Board's own act, not a tool call: the list of agents that control
// cards never applies to it.
export async function dispatchPass(deps = {}) {
  const dir = deps.dataDir ?? dataDir, call = deps.call ?? hostCall;
  const store = load(dir);
  const board = store.boards?.main;
  if (!board) return;
  const settings = await (deps.settings ?? hostSettings)().catch(() => null);
  const template = String(settings?.values?.dispatch_template ?? "").trim();
  if (!template) return;
  const workspaces = await call("/api/ext/v1/workspaces").catch(() => null);
  // Only a workspace the person switched the Board on in may receive an
  // agent; the first of the list could be any repository.
  const workspaceId = dispatchWorkspace(workspaces?.workspaces);
  if (!workspaceId) return;
  const by = process.env.PICODE_EXT_ID ?? "board";
  for (const card of Object.values(board.cards)) {
    if (card.column !== "ready" || (card.history ?? []).some((h) => typeof h.event === "string" && h.event.startsWith("dispatch:"))) continue;
    let out;
    try {
      out = await call("/api/ext/v1/board/dispatch", {
        method: "POST",
        body: { board: board.id, card: card.id, title: card.title, brief: card.body ?? "", template, workspaceId },
      });
    } catch (e) {
      // A refused call ends the pass; the next one retries.
      throw new Error(`dispatch of ${card.id} failed: ${e.message}`);
    }
    const st = out.dispatch?.status;
    const agent = out.dispatch?.agentId;
    // The host call took time: write on the store as it is now, so a move
    // or a note made meanwhile is not overwritten.
    const fresh = load(dir);
    const target = fresh.boards?.[board.id]?.cards?.[card.id];
    if (!target) continue;
    // The Inbox item is kept with the mark, so the page can open that very request.
    target.history.push({ at: new Date().toISOString(), by, event: st === "launched" ? `dispatch: launched ${agent}` : "dispatch: filed for approval", ...(st !== "launched" && out.inbox ? { inbox: String(out.inbox) } : {}) });
    save(dir, fresh);
  }
}

// A failing pass says so once, not on every retry.
let lastDispatchError = "";
function dispatchTick() {
  dispatchPass().then(() => { lastDispatchError = ""; }, (e) => {
    if (e.message === lastDispatchError) return;
    lastDispatchError = e.message;
    console.log(`board: ${e.message}`);
  });
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (isMain || !process.argv[1]) {
  const server = createServer(createHandler());
  server.listen(port, "127.0.0.1", () => {
    syncTick().then((s) => {
      console.log(`board: store at ${join(dataDir, "boards.json")}; providers: ${s.providers.map((p) => p.id).join(", ") || "none configured"}${s.lastError ? `; last error: ${s.lastError}` : ""}; host: ${process.env.PICODE_URL?.startsWith("http:") ? "http" : hostTLS.verified ? `tls verified (${hostTLS.how})` : "tls unverified"}`);
    });
  });

  const timer = setInterval(() => { syncTick().catch(() => {}); }, SYNC_EVERY_MS);
  timer.unref();
  const dispatchTimer = setInterval(dispatchTick, DISPATCH_EVERY_MS);
  dispatchTimer.unref();
  dispatchTick();
}

export { COLUMNS };

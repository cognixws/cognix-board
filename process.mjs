// board background process: GitHub Issues provider, the status
// endpoint and the live page's read/write endpoints. Each tick reads the
// install's GitHub credentials through PiCode's Host API (GET
// /api/ext/v1/settings with the extension token), syncs each board's own
// repository, and mirrors fresh notes back as issue comments. With no repo/token configured the process keeps the
// store healthy and answers /status and /board.
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  parseRepo, parseApiBase, fetchIssues, syncStore, mirrorableNotes,
  mirrorNotes, providerId, backoffMs,
} from "./github.mjs";
import { load, save, ops, summary, isLegacy, newBoard, adopt, boardSettings, moveSettings, saveSettings, placeRepo, COLUMNS, mergeQuestion, applyMerge, dropMergeWatch, landCard } from "./rules.mjs";
import { migrateLegacy, sqliteMissing, dbPath, closeAll } from "./store.mjs";
import { createStreamReader, intakeAction, mergeBranches, pruneIgnored, unlinkedWork } from "./intake.mjs";
import { reconcileWorkRefs, workTick } from "./work.mjs";
import { nudgeUnlinked, rememberNudgeStarts } from "./nudge.mjs";
import { badgeTick } from "./badge.mjs";
import { runTool, artifactToRead, agentToRead } from "./tools.mjs";

const dataDir = process.env.PICODE_EXT_DATA ?? new URL("../.data", import.meta.url).pathname;
const port = Number(process.env.PICODE_EXT_PORT ?? 0);
const SYNC_EVERY_MS = 5 * 60 * 1000;

// The store is ready once the one-time move from boards.json is done (or
// was never needed). Until then every read and write answers `storeError`,
// and no tick touches the database: a board the ticks made in an empty
// database would stand in the way of the cards still in the file.
let storeError = sqliteMissing || "The Board is opening its cards. Try again in a moment.";
let legacy = null;
export const storeProblem = () => storeError;
export function openStore(dir = dataDir, deps = {}) {
  if (sqliteMissing) { storeError = sqliteMissing; return null; }
  try {
    legacy = migrateLegacy(dir, deps);
    storeError = "";
    if (legacy.outcome === "imported") console.log(`board: moved ${legacy.cards} cards on ${legacy.boards} boards (${legacy.events} activity rows) from boards.json into ${dbPath(dir)}; the file is kept as boards.json.migrated`);
    if (legacy.outcome === "unreadable") console.log(`board: boards.json could not be read (${legacy.note}); kept as boards.json.unreadable, nothing imported`);
  } catch (e) {
    storeError = `The Board could not move its cards into its database: ${e.message} Nothing was lost; boards.json is untouched, and the Board tries again when it restarts.`;
    console.log(`board: ${storeError}`);
  }
  return legacy;
}

// The proxy secret the daemon adds on the page's relayed calls. Writes
// require it, so a random local program cannot mutate the board through
// this port; reads stay open like /status (loopback only anyway).
const proxySecret = process.env.PICODE_EXT_PROXY_SECRET ?? "";

// The door the tool executor uses (0.10.0): this process's port and a key
// made at each start, in <data>/process.json, readable by this account
// only. The executor is a one-shot program the host starts per call and
// knows only the data folder; the database has one writer, this process.
const toolKey = randomBytes(24).toString("hex");
const doorFile = () => join(dataDir, "process.json");
function publishDoor(listening) {
  const tmp = doorFile() + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify({ port: listening, key: toolKey, pid: process.pid }), { mode: 0o600 });
  renameSync(tmp, doorFile());
  const shut = () => {
    try { if (JSON.parse(readFileSync(doorFile(), "utf8")).pid === process.pid) unlinkSync(doorFile()); } catch { /* gone already */ }
  };
  process.on("exit", () => { shut(); closeAll(); });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}

// lastError is the process's own trouble (the settings unreadable); each
// board's GitHub sync keeps its own state in the store (board.sync).
const status = { providers: [], lastOk: null, lastError: null, lastErrorCode: null, lastTick: null };
// Whether the install has a GitHub token, for the page to say so; the token
// itself never leaves the process.
let hasToken = false;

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

export function hostCall(path, { method = "GET", body, signal } = {}) {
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
      signal,
      headers: { ...(body ? { "content-type": "application/json" } : {}), "X-PiCode-Extension-Token": token },
    }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(Object.assign(new Error(`${method} ${path} answered ${res.statusCode}: ${data.slice(0, 200)}`), { status: res.statusCode }));
          return;
        }
        if (!data.trim()) { resolve({}); return; } // 204: the badge answers with no body
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`bad JSON from ${path}: ${e.message}`)); }
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// The install's settings: only the GitHub credentials since 0.9.0, plus the
// values of the settings the manifest no longer declares (`retired`), which
// the move to each board's settings reads once.
async function hostSettings() {
  const settings = await hostCall("/api/ext/v1/settings");
  hasToken = !!String(settings.secrets?.github_token ?? "").trim();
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

// The workspaces the Board is on in, by id and name (workspaces:read). Each
// has its own board. Kept a few seconds so a page that polls does not make
// the host list them every time; null when the host did not answer.
export const onWorkspaces = (list) => (list ?? []).filter((w) => w.extensionOn).map((w) => ({ id: w.id, name: w.name || w.id, ...(w.personal ? { personal: true } : {}) }));
const WORKSPACES_MS = 15000;
let workspacesCache = { at: 0, list: null };

async function hostWorkspaces() {
  if (!process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) return null;
  if (Date.now() - workspacesCache.at < WORKSPACES_MS) return workspacesCache.list;
  let list = null;
  try { list = onWorkspaces((await hostCall("/api/ext/v1/workspaces")).workspaces); } catch { /* the page keeps the boards it has */ }
  workspacesCache = { at: Date.now(), list };
  return list;
}

// Keeps the boards in step with the workspaces: a board carries its
// workspace's name, and the one board from before 0.8.0 goes to the
// workspace when only one has the Board on. With several the person chooses
// on the page. Says whether the store changed.
export function tidyBoards(store, on, now = new Date().toISOString()) {
  let changed = false;
  for (const w of on ?? []) {
    const b = store.boards?.[w.id];
    if (b && (b.name !== w.name || b.workspace !== w.id)) { b.name = w.name; b.workspace = w.id; changed = true; }
  }
  const old = Object.keys(store.boards ?? {}).filter((k) => isLegacy(store.boards[k]));
  // The one workspace the Board is on in takes the old board; Personal on
  // beside one project does not count, so the project takes it as before.
  const projects = (on ?? []).filter((w) => w.id !== "ws_free");
  const target = on?.length === 1 ? on[0] : projects.length === 1 ? projects[0] : null;
  if (old.length === 1 && target) { adopt(store, old[0], target, now); changed = true; }
  return changed;
}

// One artifact a link names (artifacts:read): its title, whether it is
// archived, and its kind, entry and live version for the page's preview tiles,
// or null when the host answers that the Board cannot read it (no such
// artifact, or a workspace the Board is off in). The host away throws: the
// call then says the artifact could not be checked.
export async function hostArtifact(id) {
  if (!process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) throw new Error("COGNIX[WS] could not be asked about that artifact");
  try {
    const out = await hostCall("/api/ext/v1/artifacts/" + encodeURIComponent(id));
    const a = out.artifact || {}, live = a.live || {}, v = out.versions?.[0] || {};
    const kind = a.kind || live.kind || "";
    const entry = live.entry || v.entry || "";
    const version = Number(a.liveVersion || live.n || v.n || 0);
    return { title: a.title || id, archived: !!a.archivedAt, ...(kind ? { kind } : {}), ...(entry ? { entry } : {}), ...(version ? { version } : {}) };
  } catch (e) {
    if (/answered (404|403)/.test(e.message)) return null;
    throw new Error("COGNIX[WS] could not be asked about that artifact");
  }
}

// The kind, entry and version of the artifacts cards link, for the page's
// image thumbnails and page tiles. Kept a few minutes so the page's 5 s read
// does not ask the host again for every link; a missing one is retried sooner.
const ARTIFACT_INFO_MS = 5 * 60 * 1000, ARTIFACT_GONE_MS = 45 * 1000;
export async function artifactsOnCards(store, read, cache = new Map(), now = Date.now()) {
  const ids = new Set();
  for (const b of Object.values(store?.boards ?? {})) {
    for (const c of Object.values(b?.cards ?? {})) {
      for (const l of Array.isArray(c?.links) ? c.links : []) if (l?.kind === "artifact" && l.ref) ids.add(String(l.ref));
    }
  }
  const out = {};
  await Promise.all([...ids].map(async (id) => {
    let hit = cache.get(id);
    if (!hit || now - hit.at >= (hit.info ? ARTIFACT_INFO_MS : ARTIFACT_GONE_MS)) {
      let info = null, failed = false;
      try { info = await read(id); } catch { failed = true; }
      if (failed && hit?.info) {
        // Host away: keep the kind we had and retry sooner.
        hit.at = now - ARTIFACT_INFO_MS + ARTIFACT_GONE_MS;
      } else {
        info = info && (info.kind || info.entry) ? { kind: info.kind || "", entry: info.entry || "", version: Number(info.version || 0) } : null;
        hit = { at: now, info };
        cache.set(id, hit);
      }
    }
    if (hit.info) out[id] = { kind: hit.info.kind, entry: hit.info.entry, ...(hit.info.version ? { version: hit.info.version } : {}) };
  }));
  return out;
}

// One agent a link names, by id or by exact name (agents:read), asked fresh:
// { id, name }, { ambiguous: [names] } when several carry that name, or null
// when none does. The host away throws: the call then says the agent could
// not be checked.
export async function hostAgentFind(ref) {
  if (!process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) throw new Error("COGNIX[WS] could not be asked about that agent");
  let list;
  try { list = (await hostCall("/api/ext/v1/agents")).agents ?? []; } catch { throw new Error("COGNIX[WS] could not be asked about that agent"); }
  return findAgent(list, ref);
}
export function findAgent(list, ref) {
  const want = String(ref ?? "").trim();
  const byId = list.find((a) => a.id === want);
  if (byId) return { id: byId.id, name: byId.name || byId.id, running: byId.running, workspaceId: byId.workspaceId };
  const hits = list.filter((a) => want && String(a.name ?? "").trim() === want);
  if (hits.length > 1) return { ambiguous: hits.map((a) => `${a.name} (${a.id})`) };
  return hits[0] ? { id: hits[0].id, name: hits[0].name, running: hits[0].running, workspaceId: hits[0].workspaceId } : null;
}

// Whether a branch landed (merge:read): the host's answer, or null when it
// could not say (away, an older host, a workspace the Board is off in).
export async function hostMergeRead(q) {
  if (!process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) return null;
  const params = new URLSearchParams();
  for (const k of ["workspace", "branch", "agentId", "tip"]) if (q[k]) params.set(k, q[k]);
  try { return await hostCall("/api/ext/v1/merge/branch?" + params); } catch { return null; }
}

// Every minute: each card in Review whose branch can be named is asked
// about; one that landed moves to Done (plan board-cards C3). The reads
// take time, so each answer is applied to the store as it is then.
export async function mergeTick(dir = dataDir, read = hostMergeRead, now = () => new Date().toISOString()) {
  let store;
  try { store = load(dir); } catch { return { asked: 0, moved: 0 }; }
  if (!store.settingsMoved) return { asked: 0, moved: 0 };
  const asks = [];
  let dropped = false;
  for (const [key, board] of Object.entries(store.boards ?? {})) {
    for (const [ck, card] of Object.entries(board.cards ?? {})) {
      if (dropMergeWatch(card, board)) dropped = true;
      const q = mergeQuestion(board, card);
      if (q) {
        const branches = mergeBranches(board, card);
        asks.push({ key, ck, q, branches, tips: card.mergeTips ?? {}, landed: card.landedBranches ?? [] });
      }
    }
  }
  if (dropped) save(dir, store);
  let moved = 0;
  for (const { key, ck, q, branches, tips, landed } of asks) {
    if (branches.length > 1) {
      const answers = await Promise.all(branches.map((branch) => read({
        workspace: q.workspace, branch, tip: Object.hasOwn(tips, branch) ? tips[branch] :
          landed.find((row) => row.branch === branch)?.tip || "",
      })));
      const fresh = load(dir);
      const board = fresh.boards[key], card = board?.cards?.[ck];
      if (!card || !mergeQuestion(board, card) || JSON.stringify(mergeBranches(board, card)) !== JSON.stringify(branches) ||
          JSON.stringify(card.mergeTips ?? {}) !== JSON.stringify(tips) ||
          JSON.stringify(card.landedBranches ?? []) !== JSON.stringify(landed)) continue;
      const valid = answers.map((answer, i) => answer?.branch === branches[i] ? answer : null);
      const reported = new Map(landed.map((row) => [row.branch, row]));
      const revisions = valid.map((answer) => {
        if (!answer) return "";
        if (answer.merged) return answer.revision || answer.tip;
        const evidence = reported.get(answer.branch);
        // Squash/rebase lands may only have feed evidence. A current read
        // must still confirm that the branch has the very same tip.
        return answer.tip && evidence?.tip === answer.tip ? evidence.revision : "";
      });
      const open = new Set(valid.filter((answer, i) => answer && !revisions[i]).map((answer) => answer.branch));
      const current = { ...tips, ...Object.fromEntries(valid.filter((answer) => answer?.tip).map(({ branch, tip }) => [branch, tip])) };
      const observed = !!card.observedOpenBranches || open.size > 0;
      const remaining = landed.filter((row) => !open.has(row.branch));
      if ((observed || remaining.length) && revisions.every(Boolean)) {
        landCard(card, valid.at(-1).branch, revisions.at(-1), now());
        moved++;
      } else {
        if (JSON.stringify(current) === JSON.stringify(tips) && remaining.length === landed.length &&
            observed === !!card.observedOpenBranches) continue;
        card.mergeTips = current;
        card.observedOpenBranches = observed;
        if (remaining.length !== landed.length) card.landedBranches = remaining;
      }
      save(dir, fresh);
      continue;
    }
    const answer = await read(q);
    if (!answer) continue;
    const fresh = load(dir);
    const card = fresh.boards[key]?.cards?.[ck];
    if (!card || JSON.stringify(mergeQuestion(fresh.boards[key], card)?.key) !== JSON.stringify(q.key)) continue;
    const out = applyMerge(card, q, answer, now());
    if (out === "same") continue;
    if (out === "moved") moved++;
    save(dir, fresh);
  }
  return { asked: asks.length, moved };
}

// The agent templates a ready card can launch (board:read), for the
// settings' picker; null when the host did not answer.
async function hostTemplates() {
  if (!process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) return null;
  try { return (await hostCall("/api/ext/v1/agents/templates")).templates ?? []; } catch { return null; }
}

const anyHeld = (store) => Object.values(store.boards ?? {}).some((b) => Object.values(b.cards ?? {}).some((c) => c.assignee || (c.links ?? []).some((l) => l.kind === "agent")));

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
export function agentsOnCards(store, all) {
  if (!all) return null;
  const out = {};
  for (const board of Object.values(store.boards ?? {})) {
    for (const id of boardSettings(board).controllers) if (all[id]) out[id] = all[id];
    for (const card of Object.values(board.cards ?? {})) {
      const ids = [card.assignee?.agent, ...(card.links ?? []).filter((l) => l.kind === "agent").map((l) => l.ref), ...(card.history ?? []).map((h) => h.by)];
      for (const id of ids) if (id && all[id]) out[id] = all[id];
    }
  }
  return out;
}

// What the page says about one board's GitHub sync: off (no repository),
// ok, or stopped with the reason in words the page turns into one sentence.
export function githubView(board, st = status, token = hasToken) {
  const repo = boardSettings(board).github_repo;
  if (!repo) return { state: "off" };
  const g = board.sync ?? {};
  const lastOk = g.lastOk ?? null;
  if ((st.lastError ?? "").startsWith("settings:")) return { state: "stopped", why: "settings", repo, lastOk };
  if (!token) return { state: "stopped", why: "notoken", repo, lastOk };
  if (g.error) return { state: "stopped", why: g.errorCode === "auth" ? "token" : "github", repo, lastOk };
  return { state: "ok", repo, lastOk, issues: g.issues ?? 0 };
}

let rateBackoffUntil = 0;

async function syncTick() {
  if (storeError) { openStore(); if (storeError) return status; }
  const on = await hostWorkspaces();
  const first = load(dataDir);
  tidyBoards(first, on);
  status.lastTick = new Date().toISOString();
  let settings = { values: {}, secrets: {} };
  try {
    settings = await hostSettings();
  } catch (e) {
    save(dataDir, first); // keep the store healthy even with the host away
    status.lastError = `settings: ${e.message}`;
    return status;
  }
  status.lastError = null;
  // Once: the install-wide values of 0.8.0 and before go to each board.
  const old = settingsToMove(settings);
  if (old) moveSettings(first, old, on);
  save(dataDir, first);
  const token = String(settings.secrets?.github_token ?? "").trim();
  const apiBase = parseApiBase(settings.values?.github_api);
  const keys = Object.keys(first.boards ?? {}).filter((k) => boardSettings(first.boards[k]).github_repo);
  status.providers = [];
  if (!token || !keys.length || Date.now() < rateBackoffUntil) return status;
  // Each board syncs its own repository; one board's failure leaves the
  // others syncing.
  for (const key of keys) {
    const repo = boardSettings(load(dataDir).boards[key]).github_repo;
    if (!repo) continue;
    let issues, err = null;
    try { issues = await fetchIssues({ repo, token, apiBase }); } catch (e) { err = e; }
    // The fetch took time: write on the store as it is now.
    const store = load(dataDir);
    const board = store.boards[key];
    if (!board || boardSettings(board).github_repo !== repo) continue;
    const g = board.sync?.repo === repo ? board.sync : { repo, since: status.lastTick, mirrored: 0 };
    if (err) {
      g.error = err.message;
      g.errorCode = err.code ?? null;
      if (err.code === "rate") rateBackoffUntil = Date.now() + backoffMs(err);
    } else {
      const counts = syncStore(store, repo, issues, key);
      try {
        const { mirrored } = await mirrorNotes(store, mirrorableNotes(store, g.since, undefined, key, repo), undefined, apiBase, token);
        g.mirrored = (g.mirrored ?? 0) + mirrored;
      } catch { /* the notes go on the next tick */ }
      Object.assign(g, { lastOk: status.lastTick, issues: issues.length, error: null, errorCode: null });
      status.lastOk = status.lastTick;
      status.providers.push({ id: providerId(repo), board: key, ...counts, openUpstream: issues.filter((i) => i.state !== "closed").length });
    }
    board.sync = g;
    save(dataDir, store);
    if (err?.code === "rate") break;
  }
  return status;
}

// The install-wide values of 0.8.0 and before, from the host's answer: the
// ones the manifest no longer declares come back as `retired`. A host that
// predates `retired` cannot hand them back, so the move waits (null) for
// one that can rather than losing them.
export function settingsToMove(settings) {
  if (!settings?.retired || typeof settings.retired !== "object") return null;
  const keys = ["github_repo", "controllers", "wip_limit", "dispatch_template"];
  return Object.fromEntries(keys.filter((k) => settings.retired[k] !== undefined).map((k) => [k, settings.retired[k]]));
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

const streamReader = createStreamReader(hostCall);
const hostStreams = (force) => process.env.PICODE_URL && process.env.PICODE_EXT_TOKEN ? streamReader.read(force) : null;

// The page's endpoints. GET /board returns the store and the sync facts;
// the POST routes run the same rules.mjs ops the agent executor runs.
export function createHandler(deps = {}) {
  const dirs = { dataDir: deps.dataDir ?? dataDir, streams: deps.streams ?? hostStreams, secret: deps.secret ?? proxySecret, toolKey: deps.toolKey ?? toolKey, storeError: deps.storeError ?? (deps.dataDir ? () => sqliteMissing : () => storeError), onSync: deps.onSync ?? syncTick, agents: deps.agents ?? hostAgents, workspaces: deps.workspaces ?? hostWorkspaces, templates: deps.templates ?? hostTemplates, artifact: deps.artifact ?? hostArtifact, artifactCache: deps.artifactCache ?? new Map(), agentFind: deps.agentFind ?? hostAgentFind, token: deps.token ?? (() => hasToken) };
  const handle = route(dirs);
  // The store throws when its database cannot be read (load never answers
  // an empty board for one it could not read): the caller gets the reason.
  return async (req, res) => {
    try { await handle(req, res); }
    catch (e) { if (!res.headersSent) json(res, 500, { error: `The Board could not read its cards: ${e.message}` }); }
  };
}

function route(dirs) {
  return async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    // A tool call the executor hands over (0.10.0): only it knows the key,
    // from process.json; the page relay's secret does not open this door.
    if (req.method === "POST" && url.pathname === "/tool") {
      if (!dirs.toolKey || req.headers["x-board-tool-key"] !== dirs.toolKey) { json(res, 403, { error: "Tool calls come from the Board's executor." }); return; }
      let call;
      try { call = JSON.parse(await readBody(req) || "{}"); }
      catch { json(res, 400, { error: "Bad JSON body." }); return; }
      const broken = dirs.storeError();
      if (broken) { json(res, 200, { content: [{ type: "text", text: broken }], isError: true }); return; }
      try {
        // A link to an artifact names one the Board can read: asked first,
        // since the tools themselves are synchronous.
        const want = artifactToRead(call);
        const found = want ? await dirs.artifact(want).catch(() => ({ unknown: true })) : null;
        if (found?.unknown) { json(res, 200, { content: [{ type: "text", text: `The Board could not check artifact ${want} with COGNIX[WS] just now, so nothing was linked. Try again in a moment.` }], isError: true }); return; }
        const wantAgent = agentToRead(call);
        const agent = wantAgent ? await dirs.agentFind(wantAgent).catch(() => ({ unknown: true })) : null;
        if (agent?.unknown) { json(res, 200, { content: [{ type: "text", text: `The Board could not check agent ${wantAgent} with COGNIX[WS] just now, so nothing was linked. Try again in a moment.` }], isError: true }); return; }
        const streams = agent?.id ? await dirs.streams(true) : call.tool === "list" ? await dirs.streams() : [];
        const store = load(dirs.dataDir);
        const { result, write } = runTool(store, call, undefined, found ?? agent, streams ?? []);
        if (write) save(dirs.dataDir, store);
        json(res, 200, result);
      } catch (e) {
        json(res, 200, { content: [{ type: "text", text: `The Board could not read or write its cards: ${e.message}` }], isError: true });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/status") {
      if (dirs.storeError()) { json(res, 200, { id: process.env.PICODE_EXT_ID ?? "board", storeError: dirs.storeError(), legacy, ...status, hostTLS }); return; }
      const store = load(dirs.dataDir);
      const boards = Object.values(store.boards ?? {});
      const cards = boards.reduce((n, b) => n + Object.keys(b.cards ?? {}).length, 0);
      json(res, 200, { id: process.env.PICODE_EXT_ID ?? "board", boards: boards.length, cards, legacy, ...status, hostTLS });
      return;
    }
    // Nothing else is served until the store is ready: the page shows that
    // it could not read the board, never an empty one.
    if (url.pathname !== "/sync" && dirs.storeError()) { json(res, 503, { error: dirs.storeError() }); return; }
    if (req.method === "GET" && url.pathname === "/board") {
      const store = load(dirs.dataDir);
      const [workspaces, streams, agents, artifacts] = await Promise.all([dirs.workspaces(), dirs.streams(), dirs.agents(store), artifactsOnCards(store, dirs.artifact, dirs.artifactCache)]);
      let pruned = false;
      if (streams) {
        for (const ws of workspaces ?? []) pruned = pruneIgnored(store.boards[ws.id], streams) || pruned;
      }
      if (pruned) save(dirs.dataDir, store);
      json(res, 200, {
        boards: store.boards ?? {},
        // Each board's own settings, defaults filled, and its GitHub sync.
        settings: Object.fromEntries(Object.entries(store.boards ?? {}).map(([k, b]) => [k, boardSettings(b)])),
        github: Object.fromEntries(Object.entries(store.boards ?? {}).map(([k, b]) => [k, githubView(b, status, dirs.token())])),
        token: dirs.token(), settingsMoved: store.settingsMoved ?? null,
        workspaces, unlinkedWork: Object.fromEntries((workspaces ?? []).map((ws) => [ws.id, unlinkedWork(store, streams ?? streamReader.rows, ws.id)])),
        ignoredWork: Object.fromEntries((workspaces ?? []).map((ws) => [ws.id, unlinkedWork(store, streams ?? streamReader.rows, ws.id, true)])),
        adopted: store.adopted ?? null,
        providers: status.providers, lastOk: status.lastOk, lastError: status.lastError, lastTick: status.lastTick,
        agents: agentsOnCards(store, agents), artifacts,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/templates") {
      json(res, 200, { templates: await dirs.templates() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/intake") {
      if (dirs.secret && req.headers["x-picode-proxy-secret"] !== dirs.secret) {
        json(res, 403, { error: "Writes go through PiCode's page relay." }); return;
      }
      try {
        const args = JSON.parse(await readBody(req) || "{}");
        if (!["track", "ignore", "unignore"].includes(args.action)) throw new Error("Choose a branch action.");
        const [workspaces, streams] = await Promise.all([dirs.workspaces(), dirs.streams(true)]);
        if (!streams) throw new Error("The Board could not check branches. Try again in a moment.");
        const workspace = workspaces?.find((ws) => ws.id === args.board);
        const store = load(dirs.dataDir);
        const card = intakeAction(store, streams, workspace, args.branch, args.action, new Date().toISOString(), args.tip);
        save(dirs.dataDir, store);
        json(res, 200, { ok: true, card: card ? summary(card) : null });
      } catch (e) { json(res, 400, { error: e.message }); }
      return;
    }
    const writes = { "/card": "create", "/move": "move", "/comment": "comment", "/release": "release", "/unlink": "link", "/link": "link", "/check": "check" };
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
      if (url.pathname === "/check" && !args.card) { json(res, 400, { error: "Say which card." }); return; }
      if (url.pathname === "/unlink" || url.pathname === "/link") {
        if (!args.card || !args.kind || !args.ref) { json(res, 400, { error: "Say which link." }); return; }
        args.remove = url.pathname === "/unlink";
      }
      // The person's link (Undo of a removal) names an artifact the Board
      // reads first, as an agent's does.
      let found = null;
      if (url.pathname === "/link" && args.kind === "artifact") {
        found = await dirs.artifact(String(args.ref)).catch(() => ({ unknown: true }));
        if (found?.unknown) { json(res, 400, { error: "The Board could not check that artifact just now. Try again in a moment." }); return; }
      }
      if (url.pathname === "/link" && args.kind === "agent") {
        found = await dirs.agentFind(String(args.ref)).catch(() => ({ unknown: true }));
        if (found?.unknown) { json(res, 400, { error: "The Board could not check that agent just now. Try again in a moment." }); return; }
      }
      try {
        const now = new Date().toISOString();
        const store = load(dirs.dataDir);
        // The first card of a workspace makes its board.
        if (url.pathname === "/card" && args.board && !store.boards[args.board]) {
          const ws = (await dirs.workspaces())?.find((w) => w.id === args.board);
          if (ws) store.boards[ws.id] = newBoard(ws.id, ws.name);
        }
        const out = writes[url.pathname] === "create"
          ? ops.create(store, args, { agent: "owner (page)", person: true, now })
          : { card: ops[writes[url.pathname]](store, args, { agent: "owner (page)", person: true, now }, found) };
        if (!out.duplicate) save(dirs.dataDir, store);
        json(res, 200, { ok: true, card: summary(out.card), duplicate: !!out.duplicate });
      } catch (e) {
        json(res, 400, { error: e.message });
      }
      return;
    }
    // The person's choices on the page: the workspace that takes the cards
    // from before each workspace had a board, the board that takes the
    // repository the install synced before each board had its own, and a
    // board's settings.
    if (req.method === "POST" && (url.pathname === "/adopt" || url.pathname === "/sync-board" || url.pathname === "/settings")) {
      if (dirs.secret && req.headers["x-picode-proxy-secret"] !== dirs.secret) {
        json(res, 403, { error: "Writes go through PiCode's page relay." });
        return;
      }
      let args;
      try { args = JSON.parse(await readBody(req) || "{}"); }
      catch { json(res, 400, { error: "Bad JSON body." }); return; }
      const ws = (await dirs.workspaces())?.find((w) => w.id === args.workspace);
      const store = load(dirs.dataDir);
      // A board the person sees may belong to a workspace the Board was
      // switched off in since: its settings can still be read, and saved.
      if (!ws && !(url.pathname === "/settings" && store.boards?.[args.workspace])) { json(res, 400, { error: "Choose a workspace the Board is on in." }); return; }
      try {
        let out = {};
        if (url.pathname === "/adopt") {
          const old = Object.keys(store.boards ?? {}).find((k) => isLegacy(store.boards[k]));
          if (!old) throw new Error("These cards already belong to a workspace.");
          adopt(store, old, ws);
        } else {
          if (!store.boards[args.workspace]) store.boards[ws.id] = newBoard(ws.id, ws.name);
          if (url.pathname === "/sync-board") out = { repo: placeRepo(store, args.workspace) };
          else out = { settings: saveSettings(store, args.workspace, args.settings) };
        }
        save(dirs.dataDir, store);
        if (url.pathname !== "/adopt") dirs.onSync().catch(() => {});
        json(res, 200, { ok: true, board: args.workspace, ...out });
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
const MERGE_EVERY_MS = 60 * 1000;
const WORK_EVERY_MS = 10 * 1000;

// Cards that entered ready go to the host once per card, marked by the
// card's own history so a restart cannot double-dispatch. A card the owner
// moved out of ready before the tick dispatches when it is ready again;
// that is the rule the column exists for.
// It is the Board's own act, not a tool call: the list of agents that control
// cards never applies to it.
export async function dispatchPass(deps = {}) {
  const dir = deps.dataDir ?? dataDir, call = deps.call ?? hostCall;
  if (!deps.dataDir && storeError) return;
  const store = load(dir);
  // Each board names its own template; a board with no template
  // dispatches nothing. Whether a launch asks first is the install's
  // auto_dispatch, which the host reads.
  const boards = Object.values(store.boards ?? {}).filter((b) => !isLegacy(b) && boardSettings(b).dispatch_template);
  if (!boards.length) return;
  const workspaces = await call("/api/ext/v1/workspaces").catch(() => null);
  // A card's agent starts in the card's own workspace, and only while the
  // person keeps the Board on there. Cards that belong to no workspace yet
  // dispatch nothing.
  const on = onWorkspaces(workspaces?.workspaces);
  const by = process.env.PICODE_EXT_ID ?? "board";
  const ready = boards
    .filter((b) => on.some((w) => w.id === b.workspace))
    .flatMap((b) => Object.values(b.cards ?? {}).map((card) => ({ board: b, card })));
  for (const { board, card } of ready) {
    const workspaceId = board.workspace;
    const { dispatch_template: template } = boardSettings(board);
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
    target.history.push({ at: new Date().toISOString(), by, kind: "dispatch", event: st === "launched" ? `dispatch: launched ${agent}` : "dispatch: filed for approval", ...(st !== "launched" && out.inbox ? { inbox: String(out.inbox) } : {}) });
    save(dir, fresh);
  }
}

// A failing pass says so once, not on every retry.
let lastDispatchError = "";
// Between syncs, once a minute: a workspace the Board was just switched on
// in gets its name on its board, and the old board its workspace.
async function tidyTick() {
  if (storeError) return;
  const on = await hostWorkspaces();
  if (!on) return;
  const store = load(dataDir);
  // The settings not moved to each board yet: the sync tick does it.
  if (!store.settingsMoved) { await syncTick(); return; }
  if (tidyBoards(store, on)) save(dataDir, store);
}

function dispatchTick() {
  tidyTick().catch(() => {}).then(() => dispatchPass()).then(() => { lastDispatchError = ""; }, (e) => {
    if (e.message === lastDispatchError) return;
    lastDispatchError = e.message;
    console.log(`board: ${e.message}`);
  });
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (isMain || !process.argv[1]) {
  openStore();
  const server = createServer(createHandler());
  server.listen(port, "127.0.0.1", () => {
    publishDoor(server.address().port);
    syncTick().then((s) => {
      console.log(`board: store at ${dbPath(dataDir)}${storeError ? " (not ready)" : ""}; providers: ${s.providers.map((p) => p.id).join(", ") || "none configured"}${s.lastError ? `; last error: ${s.lastError}` : ""}; host: ${process.env.PICODE_URL?.startsWith("http:") ? "http" : hostTLS.verified ? `tls verified (${hostTLS.how})` : "tls unverified"}`);
    });
  });

  const timer = setInterval(() => { syncTick().catch(() => {}); }, SYNC_EVERY_MS);
  timer.unref();
  const dispatchTimer = setInterval(dispatchTick, DISPATCH_EVERY_MS);
  dispatchTimer.unref();
  dispatchTick();
  // Done when the merge lands (0.13.0): asked every minute.
  const mergeTimer = setInterval(() => { if (!storeError) mergeTick().catch(() => {}); }, MERGE_EVERY_MS);
  mergeTimer.unref();
  // What the work door reports (apiVersion 28): a merge that landed, an
  // agent that started or answered. A host without the door (older, or the
  // permission off) makes the call fail and the minute's read carries on.
  let lastWorkError = "";
  let lastNudgeError = "";
  const sendNudge = async (store, streams, enabled) => {
    try {
      await nudgeUnlinked(dataDir, hostCall, store, streams, Date.now(), enabled);
    } catch (e) {
      if (e.message !== lastNudgeError) console.log(`board: unlinked work nudge: ${e.message}`);
      lastNudgeError = e.message;
    }
  };
  const workTimer = setInterval(() => {
    if (storeError || !process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) return;
    workTick(dataDir, hostCall, undefined, async () => {
      try {
        const out = await hostCall("/api/ext/v1/work/streams");
        return Array.isArray(out.streams) ? out.streams : null;
      } catch (error) {
        if (error.status === 404) return undefined; // multi-branch cards use the ancestry poll on older hosts
        throw error;
      }
    }, async (starts, store) => {
      rememberNudgeStarts(dataDir, store, starts);
    }).then(() => { lastWorkError = ""; }, (e) => {
      if (e.message === lastWorkError) return;
      lastWorkError = e.message;
      console.log(`board: work door: ${e.message}`);
    });
  }, WORK_EVERY_MS);
  workTimer.unref();
  // What waits for the person, on the sidebar shortcut and the Apps tile
  // (apiVersion 29). Sent only when it changes; asked again every pass.
  let lastBadgeError = "";
  let badgeRunning = false;
  const badgePass = async () => {
    if (badgeRunning || storeError || !process.env.PICODE_URL || !process.env.PICODE_EXT_TOKEN) return;
    badgeRunning = true;
    try {
      // Only the workspaces the Board is on in count; the host away keeps the last count.
      const on = await hostWorkspaces();
      if (!on) return;
      const streams = await hostStreams();
      const fresh = streams ?? streamReader.rows;
      const store = load(dataDir);
      let pruned = false;
      if (streams) {
        for (const ws of on) pruned = pruneIgnored(store.boards[ws.id], streams) || pruned;
      }
      const linked = streams && reconcileWorkRefs(store, streams, new Date().toISOString());
      if (pruned || linked) save(dataDir, store);
      const unlinked = on.reduce((sum, ws) => sum + unlinkedWork(store, fresh, ws.id).length, 0);
      if (streams) {
        const enabled = new Set(on.map((ws) => ws.id));
        await sendNudge(store, streams.filter((row) => enabled.has(row.workspaceId)), enabled);
      }
      await badgeTick(dataDir, hostCall, on.map((w) => w.id), Date.now(), unlinked);
      lastBadgeError = "";
    } catch (e) {
      if (e.message === lastBadgeError) return;
      lastBadgeError = e.message;
      console.log(`board: badge: ${e.message}`);
    } finally { badgeRunning = false; }
  };
  badgePass();
  const badgeTimer = setInterval(badgePass, 10 * 1000);
  badgeTimer.unref();
}

export { COLUMNS };

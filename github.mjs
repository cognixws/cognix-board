// board GitHub Issues provider: fetch issues, upsert cards by
// external id, mirror agent notes back as issue comments. No PiCode
// imports: the store shape is the one store.mjs reads from the Board's database.
//
// Decision table (upstream state × card state → action):
// - open issue, no card            → create in backlog
// - open issue, card exists        → refresh title/body/labels/priority/
//                                   updatedAt; column and assignee untouched
// - closed issue, card not done    → done + "closed upstream" history event
// - closed issue, card done        → field refresh only (preserves local closed state if set)
// - open issue, card done          → backlog + clear closed state + "reopened upstream" event
// - pull_request object            → skipped (not an issue)
// - no repo/token configured       → no-op; /status reports unconfigured
// - 401 from GitHub                → no store write; status keeps auth error
// - rate-limited (403, remaining 0)→ back off until reset; no store write
// - history "note:" at >= since,
//   not mirrored, card has source  → POST comment, flag mirrored (≤20/tick)
// - older "note:" events           → never mirrored (no backfill spam)
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";

function request(url, ...args) {
  return (String(url).startsWith("https:") ? httpsRequest : httpRequest)(url, ...args);
}

export const MAX_PAGES = 10;
export const MIRROR_PER_TICK = 20;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseRepo(repo) {
  const r = String(repo ?? "").trim();
  return REPO_RE.test(r) ? r : "";
}

// Labels carry priority two ways: "priority:high" or "p0". Anything else
// keeps the card's current priority (medium for new cards).
export function priorityOf(names, fallback = "medium") {
  const set = new Set(names.map((n) => String(n).toLowerCase()));
  if (set.has("priority:high") || set.has("p0")) return "high";
  if (set.has("priority:low") || set.has("p2")) return "low";
  if (set.has("priority:medium") || set.has("p1")) return "medium";
  return fallback;
}

export function sourceOf(repo, number) {
  return `github:${repo}#${number}`;
}

function trunc(s, n) {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) : s;
}

function httpsGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

function httpsPost(url, headers, payload) {
  const raw = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(raw) } }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.write(raw);
    req.end();
  });
}

function nextLink(link) {
  if (!link) return "";
  for (const part of String(link).split(",")) {
    const m = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
    if (m) return m[1];
  }
  return "";
}

// fetchIssues follows pagination (Link rel=next, capped) and returns the
// raw issue objects, or throws an Error with .code "auth" | "rate" | "http".
export async function fetchIssues({ repo, token, apiBase = "https://api.github.com" }, http = { httpsGet }) {
  const headers = {
    "accept": "application/vnd.github+json",
    "user-agent": "board",
    "authorization": `Bearer ${token}`,
  };
  let url = `${apiBase}/repos/${repo}/issues?state=all&per_page=100`;
  const out = [];
  for (let page = 0; page < MAX_PAGES && url; page++) {
    const res = await http.httpsGet(url, headers);
    if (res.status === 401) {
      const e = new Error("GitHub refused the token (401).");
      e.code = "auth";
      throw e;
    }
    if (res.status === 403 && res.headers["x-ratelimit-remaining"] === "0") {
      const e = new Error(`GitHub rate limit hit; resets at ${res.headers["x-ratelimit-reset"] ?? "unknown"}.`);
      e.code = "rate";
      e.reset = Number(res.headers["x-ratelimit-reset"] ?? 0);
      throw e;
    }
    if (res.status < 200 || res.status >= 300) {
      const e = new Error(`GitHub answered ${res.status}.`);
      e.code = "http";
      throw e;
    }
    let batch = [];
    try { batch = JSON.parse(res.body); } catch { batch = []; }
    if (Array.isArray(batch)) out.push(...batch);
    url = nextLink(res.headers.link);
  }
  return out.filter((i) => i && typeof i.number === "number" && !i.pull_request);
}

// The board the issues go to. The process names it (the workspace that
// takes the repository's issues) and makes it before the first sync.
function boardOf(store, key) {
  if (!store.boards || typeof store.boards !== "object") store.boards = {};
  return store.boards[key] ?? (store.boards[key] = { id: key, name: key, workspace: key, cards: {}, seq: 0 });
}

function nextId(board) {
  board.seq = Number(board.seq ?? 0) + 1;
  return String(board.seq).padStart(3, "0");
}

// syncStore applies one fetched issue list to the store in place and returns
// counts. Column moves only happen on upstream open/close transitions; an
// agent's in-progress state is never rewritten by a refresh.
export function syncStore(store, repo, issues, key, now = new Date().toISOString()) {
  const board = boardOf(store, key);
  let created = 0, updated = 0, closed = 0, reopened = 0;
  for (const issue of issues) {
    const source = sourceOf(repo, issue.number);
    const names = (issue.labels ?? []).map((l) => typeof l === "string" ? l : l?.name).filter(Boolean);
    const fields = {
      title: trunc(issue.title ?? `issue ${issue.number}`, 200),
      body: trunc(issue.body ?? "", 8000),
      labels: names,
      updatedAt: issue.updated_at ?? now,
    };
    // One issue, one card: an issue whose card went to another board (the
    // old board's cards went to Personal, its repository to a project
    // later) is kept there, not imported twice.
    let card = Object.values(board.cards).find((c) => c.source === source)
      ?? Object.values(store.boards ?? {}).flatMap((b) => Object.values(b.cards ?? {})).find((c) => c.source === source);
    if (!card) {
      const id = nextId(board);
      card = {
        id, ...fields, source,
        priority: priorityOf(names),
        column: "backlog", assignee: null, blockedBy: [],
        history: [{ at: now, by: "github-sync", kind: "imported", event: `imported ${source}${issue.state === "closed" ? " (already closed upstream)" : ""}` }],
      };
      if (issue.state === "closed") {
        card.column = "done";
        card.history.push({ at: now, by: "github-sync", kind: "upstream", event: "closed upstream" });
        closed++;
      }
      board.cards[id] = card;
      created++;
      continue;
    }
    Object.assign(card, fields, { priority: priorityOf(names, card.priority) });
    updated++;
    if (issue.state === "closed" && card.column !== "done") {
      card.column = "done";
      delete card.closed;
      card.history.push({ at: now, by: "github-sync", kind: "upstream", event: "closed upstream" });
      closed++;
    } else if (issue.state !== "closed" && card.column === "done") {
      card.column = "backlog";
      delete card.closed;
      card.history.push({ at: now, by: "github-sync", kind: "upstream", event: "reopened upstream" });
      reopened++;
    }
  }
  return { created, updated, closed, reopened };
}

// mirrorableNotes returns history events worth posting upstream: agent notes
// ("note: …") at or after the provider's first configured tick that were not
// mirrored yet. Older notes predate the provider and stay local.
// With a board and its repository, only that board's cards from that
// repository: each board mirrors with its own sync.
export function mirrorableNotes(store, since, limit = MIRROR_PER_TICK, key, repo) {
  const out = [];
  const boards = key ? [store.boards?.[key]].filter(Boolean) : Object.values(store.boards ?? {});
  const cards = boards.flatMap((b) => Object.values(b.cards ?? {}));
  for (const card of cards) {
    const m = card.source && /^github:(.+?)#(\d+)$/.exec(card.source);
    if (!m || (repo && m[1] !== repo)) continue;
    for (const ev of card.history ?? []) {
      if (out.length >= limit) return out;
      if (!ev || ev.mirrored || typeof ev.event !== "string" || !ev.event.startsWith("note: ")) continue;
      if (!ev.at || ev.at < since) continue;
      out.push({ card, ev, repo: m[1], number: Number(m[2]) });
    }
  }
  return out;
}

export function mirrorText(card, ev) {
  const text = ev.event.slice("note: ".length);
  return trunc(`[board ${card.id} · ${ev.by ?? "agent"}] ${text}`, 4000);
}

// mirrorNotes posts pending notes and flags them mirrored in place. A post
// failure stops the batch: the flag is only set on 2xx, so a retry picks the
// note up on the next tick.
export async function mirrorNotes(store, pending, http = { httpsPost }, apiBase = "https://api.github.com", token = "") {
  let mirrored = 0;
  const headers = { "accept": "application/vnd.github+json", "user-agent": "board", "authorization": `Bearer ${token}` };
  for (const { card, ev, repo, number } of pending) {
    const res = await http.httpsPost(`${apiBase}/repos/${repo}/issues/${number}/comments`, headers, { body: mirrorText(card, ev) });
    if (res.status < 200 || res.status >= 300) break;
    ev.mirrored = true;
    mirrored++;
  }
  return { mirrored };
}

export function parseApiBase(url) {
  const u = String(url ?? "").trim().replace(/\/+$/, "");
  return /^https?:\/\/[^/]+$/.test(u) ? u : "https://api.github.com";
}

export function providerId(repo) {
  return `github:${repo}`;
}

export function backoffMs(err) {
  if (err?.code === "rate" && err.reset) return Math.max(0, err.reset * 1000 - Date.now()) + 60_000;
  return 0;
}

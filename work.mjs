// The work door (apiVersion 28, ADR-0230 amendment of 2026-12-01, door R):
// the Board follows the work by what COGNIX[WS] says happened, not only by
// asking once a minute. GET /api/ext/v1/work?since=<cursor> answers, for the
// workspaces the Board is on in:
//
//   merge.landed    {workspaceIds, branch, tip, revision, method}
//   agent.started   {agentId, workspaceId, branch, tip}
//   agent.answered  {agentId, workspaceId, branch, tip}   (its turn ended)
//
// What each does to a card. A card "follows" a branch when its last
// trusted branch link names it, and an agent when it links that agent (by
// id) or that agent's branch (rules.mjs trustedLinks).
//
//   event            card follows       column            outcome
//   merge.landed     all linked branches  Ready, Doing, Review, Blocked  Done, "merge <revision>", by Board, the merge linked
//   merge.landed     the branch         other columns     nothing
//   agent.started    the agent/branch   Backlog, Ready (not a decision card)  Doing (observed; the Doing limit is for claims, not for work that began)
//   agent.started    the agent/branch   other             nothing (a card in Review or Blocked is the person's to move)
//   agent.answered   the agent/branch   any but Done      a note "answered", once per agent and tip (an agent with no tip: once, ever)
//   agent.answered   the agent/branch   Done              nothing
//   any              no card follows    —                 nothing
//
// The cursor is kept in the data folder. The first read only takes the
// cursor (no history is replayed), and a reset does the same: what was
// missed in between is found by the minute's read (mergeTick), which stays.
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { load, save, trustedLinks, isDecision } from "./rules.mjs";
import { applyLandedBranch, mergeBranches } from "./intake.mjs";

const NOTE_MAX = 300;
const cursorFile = (dir) => join(dir, "work-cursor.json");
export function readCursor(dir) {
  try { const n = JSON.parse(readFileSync(cursorFile(dir), "utf8")).cursor; return Number.isSafeInteger(n) && n >= 0 ? n : null; } catch { return null; }
}
export function writeCursor(dir, cursor) {
  const tmp = cursorFile(dir) + ".tmp";
  writeFileSync(tmp, JSON.stringify({ cursor }), { mode: 0o600 });
  renameSync(tmp, cursorFile(dir));
}

// The cards, with their board, that follow this branch or agent.
function followers(store, ev) {
  const out = [];
  for (const board of Object.values(store.boards ?? {})) {
    const ws = ev.workspaceIds ?? (ev.workspaceId ? [ev.workspaceId] : []);
    if (!board.workspace || !ws.includes(board.workspace)) continue;
    for (const card of Object.values(board.cards ?? {})) {
      const links = trustedLinks(board, card);
      const lastBranch = links.filter((l) => l.kind === "branch").at(-1)?.ref;
      const byBranch = !!ev.branch && lastBranch === ev.branch;
      const byAgent = !!ev.agentId && links.some((l) => l.kind === "agent" && l.ref === ev.agentId);
      if (byBranch || byAgent) out.push({ board, card });
    }
  }
  return out;
}

// Applies one event to the store; returns how many cards changed.
export function applyWork(store, ev, now, streams = []) {
  let changed = 0;
  if (ev.type === "merge.landed") {
    const revision = String(ev.revision || ev.tip || "");
    if (!/^[0-9a-f]{7,64}$/i.test(revision)) return 0;
    for (const board of Object.values(store.boards ?? {})) {
      if (!ev.workspaceIds?.includes(board.workspace)) continue;
      for (const card of Object.values(board.cards ?? {})) {
        // Older hosts still deliver single-branch merge facts.
        if (streams === null && mergeBranches(board, card).length > 1) continue;
        if (applyLandedBranch(board, card, { ...ev, revision }, streams ?? [], now)) changed++;
      }
    }
  } else if (ev.type === "agent.started") {
    for (const { card } of followers(store, ev)) {
      if ((card.column !== "backlog" && card.column !== "ready") || isDecision(card)) continue;
      card.column = "doing";
      card.updatedAt = now;
      card.history.push({ at: now, by: "board", kind: "moved", event: "moved to doing: the agent started", to: "doing", reason: "agent started", observed: true, agent: ev.agentId });
      changed++;
    }
  } else if (ev.type === "agent.answered") {
    for (const { card } of followers(store, ev)) {
      if (card.column === "done") continue;
      const tip = String(ev.tip || "").slice(0, 12);
      const key = `${ev.agentId}@${tip}`;
      if (card.history.some((h) => h.kind === "note" && h.answered === key)) continue;
      const where = ev.branch ? ` on ${ev.branch}${tip ? ` at ${tip}` : ""}` : "";
      card.updatedAt = now;
      card.history.push({ at: now, by: "board", kind: "note", event: `note: ${`the agent answered${where}`.slice(0, NOTE_MAX)}`, answered: key, observed: true });
      changed++;
    }
  }
  return changed;
}

// One pass: read what happened since the cursor and apply it. `call` is the
// Host API call (path) -> body; it throws when the host cannot answer, and
// then the cursor stays where it was.
let running = false;
export async function workTick(dir, call, now = () => new Date().toISOString(), readStreams = async () => []) {
  // One pass at a time: a slow read must not overlap the next tick and apply
  // the same events twice.
  if (running) return { events: 0, changed: 0 };
  running = true;
  try { return await pass(dir, call, now, readStreams); } finally { running = false; }
}

async function pass(dir, call, now, readStreams) {
  const cursor = readCursor(dir);
  // Settings not moved yet (mergeTick's rule): nothing is applied, so nothing
  // is read; the cursor stays and the events wait.
  if (cursor !== null && !load(dir).settingsMoved) return { events: 0, changed: 0 };
  if (cursor === null) {
    const first = await call("/api/ext/v1/work");
    if (Number.isSafeInteger(first?.cursor)) writeCursor(dir, first.cursor);
    return { events: 0, changed: 0 };
  }
  const out = await call(`/api/ext/v1/work?since=${cursor}`);
  if (!Number.isSafeInteger(out?.cursor)) return { events: 0, changed: 0 };
  const events = out.reset ? [] : (out.events ?? []);
  let changed = 0;
  if (events.length) {
    const hasLand = events.some((event) => event.type === "merge.landed");
    const streams = hasLand ? await readStreams() : [];
    if (streams === null) throw new Error("Could not refresh work streams for the merge feed.");
    const store = load(dir);
    for (const ev of events) changed += applyWork(store, ev, now(), streams ?? null);
    if (changed) save(dir, store);
  }
  if (out.cursor !== cursor) writeCursor(dir, out.cursor);
  return { events: events.length, changed };
}

// The work door (apiVersion 28, ADR-0230 amendment of 2026-12-01, door R):
// the Board follows the work by what COGNIX[WS] says happened, not only by
// asking once a minute. GET /api/ext/v1/work?since=<cursor>&wait=25 answers, for the
// workspaces the Board is on in:
//
//   merge.landed    {workspaceIds, branch, tip, revision, method}
//   agent.started   {agentId, workspaceId, branch, tip, agentName, creator, ref}
//   agent.answered  {agentId, workspaceId, branch, tip}   (its turn ended)
//
// What each does to a card. A card "follows" a branch when its last
// trusted branch link names it, and an agent when it links that agent (by
// id) or that agent's branch (rules.mjs trustedLinks).
//
//   event            card follows       column            outcome
//   merge.landed     all linked branches  Ready, Doing, Review, Blocked  Done, "merge <revision>", by Board, the merge linked
//   merge.landed     the branch         other columns     nothing
//   agent.started    authorized ref     any              link the agent and branch, then consider it a follower
//   agent.started    the agent/branch   Backlog, Ready (not a decision card)  Doing (observed; the Doing limit is for claims, not for work that began)
//   agent.started    the agent/branch   other             nothing (a card in Review or Blocked is the person's to move)
//   agent.answered   the agent/branch   any but Done      a note "answered", once per agent and tip (an agent with no tip: once, ever)
//   agent.answered   the agent/branch   Done              nothing
//   any              no card follows    —                 nothing
//
// The cursor is kept in the data folder. The first read only takes the
// cursor (no history is replayed), and a reset does the same: what was
// missed in between can be recovered from streams and the ancestry poll.
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { load, save, trustedLinks, boardSettings, mayControl, linkObservedWork, promoteStarted, isPersonal, doneWithoutMerge } from "./rules.mjs";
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

// Start events and stream snapshots use the same workspace and creator check.
function applyWorkRef(store, row, now, snapshot = false) {
  const board = store.boards?.[row.workspaceId];
  if (!board || board.workspace !== row.workspaceId || !row.agentId || !row.ref ||
      !Object.hasOwn(board.cards ?? {}, row.ref)) return null;
  if (row.creator != null && !mayControl(boardSettings(board).controllers, row.creator)) return null;

  const card = board.cards[row.ref];
  if (doneWithoutMerge(board, card)) return null;
  const who = { agent: "board", now };
  const agent = linkObservedWork(board, card, "agent", row.agentId, row.agentName, who);
  const branch = linkObservedWork(board, card, "branch", row.branch, "", who);
  const linked = trustedLinks(board, card).some((link) => link.kind === "agent" && link.ref === row.agentId);
  // Record the first start even if the card is already in Doing or otherwise
  // ineligible. A later release must survive repeated snapshots.
  const seenStart = card.history.some((entry) =>
    entry.observed && entry.reason === "agent started" && entry.agent === row.agentId);
  const started = linked && (!snapshot || (row.running === true && !seenStart));
  if (started && promoteStarted(card, row.agentId, now)) return { card, changed: true };
  if (started && !seenStart) {
    card.updatedAt = now;
    card.history.push({ at: now, by: "board", kind: "observed", event: "the agent started", reason: "agent started", observed: true, agent: row.agentId });
    return { card, changed: true };
  }
  return { card, changed: agent || branch };
}

export function reconcileWorkRefs(store, streams, now) {
  if (!store.settingsMoved) return false;
  let changed = false;
  for (const row of streams) {
    if (applyWorkRef(store, row, now, true)?.changed) changed = true;
  }
  return changed;
}

// Applies one event to the store; returns how many cards changed.
export function applyWork(store, ev, now, streams = []) {
  let changed = 0;
  if (ev.type === "merge.landed") {
    const revision = String(ev.revision || ev.tip || "");
    if (!/^[0-9a-f]{7,64}$/i.test(revision)) return 0;
    for (const board of Object.values(store.boards ?? {})) {
      if (!ev.workspaceIds?.includes(board.workspace) || isPersonal(board)) continue;
      for (const card of Object.values(board.cards ?? {})) {
        // Older hosts still deliver single-branch merge facts.
        if (streams === null && mergeBranches(board, card).length > 1) continue;
        if (applyLandedBranch(board, card, { ...ev, revision }, streams ?? [], now)) changed++;
      }
    }
  } else if (ev.type === "agent.started") {
    const observed = applyWorkRef(store, ev, now);
    if (observed?.changed) changed++;
    for (const { card } of followers(store, ev)) {
      if (promoteStarted(card, ev.agentId, now) && (card !== observed?.card || !observed.changed)) changed++;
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
export async function workTick(dir, call, now = () => new Date().toISOString(), readStreams = async () => [], onStarts = async () => {}) {
  // One pass at a time: a slow read must not overlap the next tick and apply
  // the same events twice.
  if (running) return { events: 0, changed: 0 };
  running = true;
  try { return await pass(dir, call, now, readStreams, onStarts); } finally { running = false; }
}

async function pass(dir, call, now, readStreams, onStarts) {
  const cursor = readCursor(dir);
  // Settings not moved yet (mergeTick's rule): nothing is applied, so nothing
  // is read; the cursor stays and the events wait.
  if (cursor !== null && !load(dir).settingsMoved) return { events: 0, changed: 0 };
  if (cursor === null) {
    const first = await call("/api/ext/v1/work");
    if (Number.isSafeInteger(first?.cursor)) writeCursor(dir, first.cursor);
    return { events: 0, changed: 0 };
  }
  const out = await call(`/api/ext/v1/work?since=${cursor}&wait=25`);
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
    const starts = events.filter((event) => event.type === "agent.started");
    if (starts.length) await onStarts(starts, store);
  }
  if (out.cursor !== cursor) writeCursor(dir, out.cursor);
  return { events: events.length, changed };
}

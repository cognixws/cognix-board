import { mergeBranches, unlinkedWork } from "./intake.mjs";
import { boardSettings, doneWithoutMerge } from "./rules.mjs";
import { openDb } from "./store.mjs";

const INTERVAL_MS = 30_000;

function controllerBoard(store, row) {
  const { workspaceId, creator, agentId, branch, ref } = row;
  const board = store.boards?.[workspaceId];
  const refCard = ref && Object.hasOwn(board?.cards ?? {}, ref) ? board.cards[ref] : null;
  if (store.settingsMoved && workspaceId && board?.workspace === workspaceId && branch && agentId && creator &&
      boardSettings(board).controllers.includes(creator) && !(refCard && !doneWithoutMerge(board, refCard))) return board;
}

export function rememberNudgeStarts(dir, store, rows, now = Date.now()) {
  const insert = openDb(dir).prepare(`
    INSERT INTO unlinked_nudge_starts (workspace, branch, agent, observed_at)
    SELECT ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM unlinked_nudges WHERE workspace = ? AND branch = ? AND retry = 0)
    ON CONFLICT DO NOTHING
  `);
  for (const row of rows) {
    if (!(row.type === "agent.started" || row.running === true) || !controllerBoard(store, row)) continue;
    insert.run(row.workspaceId, row.branch, row.agentId, now, row.workspaceId, row.branch);
  }
}

// Reserve before dispatch. An ambiguous failure must never be retried.
// A host queue-full refusal is explicitly returned before storing a message.
function reserve(db, row, now) {
  return db.prepare(`
    INSERT INTO unlinked_nudges (workspace, branch, attempted_at)
    SELECT ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM unlinked_nudges WHERE attempted_at > ?)
    ON CONFLICT (workspace, branch) DO UPDATE
      SET attempted_at = excluded.attempted_at, retry = 0
      WHERE retry = 1
  `).run(row.workspaceId, row.branch, now, now - INTERVAL_MS).changes === 1;
}

function display(value) {
  return JSON.stringify(String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 240));
}

export async function nudgeUnlinked(dir, call, store, streams, now = Date.now(), enabled = new Set(streams.map((row) => row.workspaceId))) {
  if (!store.settingsMoved) return;
  rememberNudgeStarts(dir, store, streams, now);
  const db = openDb(dir);
  const pendingStarts = db.prepare(`SELECT workspace AS workspaceId, branch, agent AS agentId,
    observed_at FROM unlinked_nudge_starts`).all();
  const forgetStarts = db.prepare("DELETE FROM unlinked_nudge_starts WHERE workspace = ? AND branch = ?");
  const forgetStart = db.prepare("DELETE FROM unlinked_nudge_starts WHERE workspace = ? AND branch = ? AND agent = ?");
  const allowRetry = db.prepare("UPDATE unlinked_nudges SET retry = 1 WHERE workspace = ? AND branch = ?");
  const byBranch = (row) => JSON.stringify([row.workspaceId, row.branch]);
  const byAgent = (row) => JSON.stringify([row.workspaceId, row.branch, row.agentId]);
  const agents = new Map(streams.filter((row) => row.agentId).map((row) => [byAgent(row), row]));
  const present = new Set(streams.map(byBranch));
  const allowed = streams.filter((row) => row.running === true);
  for (const start of pendingStarts) {
    if (!enabled.has(start.workspaceId)) continue;
    const key = byBranch(start);
    // A snapshot may still predate a just-recorded start by up to one cache window.
    if (!present.has(key) && now - start.observed_at >= 10_000) {
      forgetStart.run(start.workspaceId, start.branch, start.agentId);
      continue;
    }
    const agent = agents.get(byAgent(start));
    if (agent?.running) continue; // already represented by the current row
    // A branch-only row has no creator or worktree identity. A replacement
    // can reuse both the branch and tip, so it cannot inherit the start.
    if (agent && !agent.merged) allowed.push(agent);
  }
  const live = [...streams, ...allowed.map((row) => ({ ...row, merged: false }))];
  const retryTimes = new Map(db.prepare(`SELECT workspace AS workspaceId, branch, attempted_at
    FROM unlinked_nudges WHERE retry = 1`).all().map((row) => [byBranch(row), row.attempted_at]));
  const priority = (row) => retryTimes.get(byBranch(row)) ?? -Infinity;
  allowed.sort((a, b) => {
    const first = priority(a), second = priority(b);
    return first === second ? 0 : first - second;
  });
  const unlinked = new Map();
  for (const row of allowed) {
    const { workspaceId, branch, creator, agentId, agentName } = row;
    const board = controllerBoard(store, row);
    if (!board) continue;
    // A clean worktree at its base also reports merged. A delivered Done card
    // that already follows this integrated branch distinguishes tracked work;
    // a card closed without delivering does not.
    if (row.merged && Object.values(board.cards ?? {}).some((card) =>
      card.column === "done" && !doneWithoutMerge(board, card) && mergeBranches(board, card, live).includes(branch))) continue;
    if (!unlinked.has(workspaceId)) {
      unlinked.set(workspaceId, new Set(unlinkedWork(store, live, workspaceId).map((item) => item.branch)));
    }
    if (!unlinked.get(workspaceId).has(branch) || !reserve(db, row, now)) continue;
    try {
      await call("/api/ext/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(5_000),
        body: {
          to: creator,
          text: `Board: branch ${display(branch)} (agent ${display(agentName || agentId)}) has no open card in board ${display(workspaceId)}. ` +
            "Use the Board create and link tools to track this branch. For future starts, pass the card ID as ref.",
        },
      });
    } catch (error) {
      if (error.status === 429) {
        allowRetry.run(workspaceId, branch);
        throw error;
      }
      forgetStarts.run(workspaceId, branch);
      throw error;
    }
    forgetStarts.run(workspaceId, branch);
    return;
  }
}

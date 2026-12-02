import { newBoard, ops, trustedLinks, MERGE_WATCH, landCard } from "./rules.mjs";

// Git worktrees can change outside the host feed. Page, tools and badge
// share a snapshot. Actions wait out any poll that started before the click.
export function createStreamReader(call) {
  let rows = [];
  let at = 0;
  let pending;
  return {
    get rows() { return rows; },
    async read(force = false) {
      if (!force && Date.now() - at < 10_000) return rows;
      if (force && pending) await pending;
      pending ??= call("/api/ext/v1/work/streams").then(
        (out) => { rows = Array.isArray(out?.streams) ? out.streams : []; return rows; },
        () => null,
      ).finally(() => { at = Date.now(); pending = undefined; });
      return pending;
    },
  };
}

export function mergeBranches(board, card, streams = []) {
  const links = trustedLinks(board, card);
  const explicit = links.filter((link) => link.kind === "branch").map((link) => link.ref);
  if (explicit.length) return [...new Set(explicit)];
  const agent = links.filter((link) => link.kind === "agent").at(-1)?.ref || card.assignee?.agent;
  if (!agent) return [];
  const branch = streams.find((row) => row.workspaceId === board.workspace && row.agentId === agent)?.branch ||
    (card.mergeWatch?.key === "agent:" + agent ? card.mergeWatch.branch : "");
  return branch ? [branch] : [];
}

export function unlinkedWork(store, streams, workspaceId) {
  const board = store.boards?.[workspaceId];
  const linked = new Set();
  for (const card of Object.values(board?.cards ?? {})) {
    if (card.column !== "done") {
      for (const branch of mergeBranches(board, card, streams)) linked.add(branch);
    }
  }
  const ignored = new Set(board?.ignoredBranches ?? []);
  const rows = new Map();
  for (const stream of streams) {
    const { branch, agentId, agentName, workspaceId: workspace, merged, ahead, dirty, lastCommitAt } = stream;
    if (workspace !== workspaceId || !branch || merged || ignored.has(branch) || linked.has(branch)) continue;
    if (!rows.has(branch)) rows.set(branch, { branch, ahead, dirty, lastCommitAt, agents: [] });
    if (agentId && !rows.get(branch).agents.some((agent) => agent.id === agentId)) {
      rows.get(branch).agents.push({ id: agentId, name: agentName });
    }
  }
  return [...rows.values()].sort((a, b) => a.branch.localeCompare(b.branch));
}

export function intakeAction(store, streams, workspace, branch, action, now) {
  if (!workspace || !unlinkedWork(store, streams, workspace.id).some((row) => row.branch === branch)) {
    throw new Error("That branch is no longer available.");
  }
  const board = store.boards[workspace.id] ??= newBoard(workspace.id, workspace.name);
  if (action === "ignore") {
    board.ignoredBranches = [...(board.ignoredBranches ?? []), branch];
    return null;
  }
  const who = { workspace: workspace.id, agent: "owner (page)", person: true, now };
  const { card } = ops.create(store, { title: branch.slice(0, 200) }, who);
  card.column = "doing";
  ops.link(store, { card: card.id, kind: "branch", ref: branch }, who);
  return card;
}

export function applyLandedBranch(board, card, ev, streams, now) {
  if (!MERGE_WATCH.includes(card.column) && card.column !== "ready") return false;
  const branches = mergeBranches(board, card, streams);
  if (!branches.includes(ev.branch)) return false;
  const landed = (card.landedBranches ?? []).filter((row) => branches.includes(row.branch) && row.branch !== ev.branch &&
    !streams.some((stream) => stream.workspaceId === board.workspace && stream.branch === row.branch && stream.ahead > 0 && stream.tip !== row.tip));
  if (branches.every((branch) => branch === ev.branch || landed.some((row) => row.branch === branch))) {
    landCard(card, ev.branch, ev.revision, now);
  } else {
    if (card.landedBranches?.some((row) => row.branch === ev.branch && row.tip === ev.tip && row.revision === ev.revision)) return false;
    card.landedBranches = [...landed, { branch: ev.branch, revision: ev.revision, tip: ev.tip }];
  }
  return true;
}

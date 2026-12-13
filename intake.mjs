import { newBoard, ops, trustedLinks, MERGE_WATCH, landCard, boardSettings, mayControl, LINKS_MAX, doneWithoutMerge } from "./rules.mjs";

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
        (out) => {
          if (!Array.isArray(out?.streams)) return null;
          rows = out.streams;
          at = Date.now();
          return rows;
        },
        () => null,
      ).finally(() => { pending = undefined; });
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
  const branch = (streams ?? []).find((row) => row.workspaceId === board.workspace && row.agentId === agent)?.branch ||
    (card.mergeWatch?.key === "agent:" + agent ? card.mergeWatch.branch : "");
  return branch ? [branch] : [];
}

export function unlinkedWork(store, streams, workspaceId, showIgnored = false) {
  const board = store.boards?.[workspaceId];
  const linked = new Set();
  for (const card of Object.values(board?.cards ?? {})) {
    if (card.column !== "done") {
      for (const branch of mergeBranches(board, card, streams)) linked.add(branch);
    }
  }
  // A branch whose agent carries a ref to an existing card of this board is
  // hidden only when the Board would actually link it: the row names this
  // workspace, an agent and an existing card, its creator passes the board's
  // controller rule (or is undefined, as for a person-created agent), the
  // settings have moved, and linking would change the card (room for the
  // agent or branch, or adoption of an outside author's matching link). A
  // ref the Board refuses — an outside creator, a full card — stays listed
  // so the controller sees work the Board will not track.
  const refed = new Set();
  if (store.settingsMoved && board) {
    const controllers = boardSettings(board).controllers;
    const outside = (by) => !mayControl(controllers, by) && by !== "owner (page)" && by !== "board";
    for (const row of streams ?? []) {
      if (row.workspaceId !== workspaceId || !row.branch || !row.agentId || !row.ref) continue;
      const card = board.cards?.[String(row.ref)];
      if (!card || doneWithoutMerge(board, card)) continue;
      if (row.creator != null && !mayControl(controllers, row.creator)) continue;
      const links = card.links ?? [];
      const wouldLink = (kind, ref) => {
        if (!ref) return false;
        const at = links.findIndex((l) => l.kind === kind && l.ref === ref);
        if (at >= 0) return outside(links[at].by); // adoption only from an outside author
        return links.length < LINKS_MAX;
      };
      if (!wouldLink("agent", row.agentId) && !wouldLink("branch", row.branch)) continue;
      refed.add(row.branch);
    }
  }
  const ignored = new Map((board?.ignoredBranches ?? []).filter((row) => row?.tip).map(({ branch, tip }) => [branch, tip]));
  const rows = new Map();
  for (const stream of streams ?? []) {
    const { branch, agentId, agentName, workspaceId: workspace, merged, ahead, dirty, lastCommitAt, tip, running } = stream;
    if (workspace !== workspaceId || !branch || merged || linked.has(branch) || refed.has(branch) || (ignored.has(branch) && ignored.get(branch) === tip) !== showIgnored) continue;
    if (!rows.has(branch)) rows.set(branch, { branch, tip, ahead, dirty, lastCommitAt, agents: [] });
    if (agentId && running !== false && !rows.get(branch).agents.some((agent) => agent.id === agentId)) {
      rows.get(branch).agents.push({ id: agentId, name: agentName });
    }
  }
  return [...rows.values()].sort((a, b) => a.branch.localeCompare(b.branch));
}

// This runs only after a successful snapshot for an enabled workspace.
export function pruneIgnored(board, streams) {
  if (!board?.ignoredBranches?.length) return false;
  const available = new Map(streams.filter((row) => row.workspaceId === board.workspace && (!row.merged || row.running === true)).map(({ branch, tip }) => [branch, tip]));
  const keep = board.ignoredBranches.filter((row) => row?.tip && row.tip === available.get(row.branch));
  if (keep.length === board.ignoredBranches.length) return false;
  board.ignoredBranches = keep;
  return true;
}

export function intakeAction(store, streams, workspace, branch, action, now, tip) {
  const row = workspace && unlinkedWork(store, streams, workspace.id, action === "unignore")
    .find((row) => row.branch === branch && (tip === undefined || tip === row.tip));
  if (!row) {
    throw new Error("That branch is no longer available.");
  }
  const board = store.boards[workspace.id] ??= newBoard(workspace.id, workspace.name);
  pruneIgnored(board, streams);
  if (action === "unignore") {
    board.ignoredBranches = board.ignoredBranches.filter((entry) => entry.branch !== branch);
    return null;
  }
  if (action === "ignore") {
    if (!row.tip) throw new Error("The Board could not check the branch tip. Try again in a moment.");
    board.ignoredBranches = [...(board.ignoredBranches ?? []), { branch, tip: row.tip }];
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
  const advanced = ({ branch, tip }) => streams.some((stream) => stream.workspaceId === board.workspace &&
    stream.branch === branch && stream.ahead > 0 && stream.tip !== tip);
  if (advanced(ev)) return false;
  const landed = (card.landedBranches ?? []).filter((row) => branches.includes(row.branch) && row.branch !== ev.branch &&
    !advanced(row));
  if (branches.every((branch) => branch === ev.branch || landed.some((row) => row.branch === branch))) {
    landCard(card, ev.branch, ev.revision, now);
  } else {
    if (landed.length + 1 === card.landedBranches?.length &&
        card.landedBranches.some((row) => row.branch === ev.branch && row.tip === ev.tip && row.revision === ev.revision)) return false;
    card.landedBranches = [...landed, { branch: ev.branch, revision: ev.revision, tip: ev.tip }];
  }
  return true;
}

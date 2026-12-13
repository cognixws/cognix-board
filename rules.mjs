// board domain rules: one authority shared by the agent executor
// (execute.mjs) and the page process (process.mjs), so a move made from the
// page obeys the same columns, leases, WIP cap and merge rule as a tool call.
// Ops mutate the store in place and throw Error with the user-facing message
// on refusal; the callers wrap that into their own response shapes.
// The store itself lives in the extension's database (store.mjs, 0.10.0).
export { load, save, kindOf } from "./store.mjs";

export const TITLE_MAX = 200, BODY_MAX = 8000, BODY_KEEP = 2000;
export const COLUMNS = ["backlog", "ready", "doing", "review", "blocked", "done"];
export const MERGE_RE = /^merge\s+\S+/;
// A card labelled decision is a question the person owes an answer to: it
// closes with that answer instead of a merge.
export const DECIDED_RE = /^decided:\s*\S+/;
export const isDecision = (card) => (card.labels ?? []).includes("decision");
// The built-in Personal workspace (COGNIX[WS] ws_free, 0.23.0) has a board
// like any workspace, but no folder and so no git repository: no branch of
// it can merge and no GitHub repository syncs into it. A card there closes
// with what finished it, "done: <outcome>", where elsewhere a merge does.
export const PERSONAL_ID = "ws_free";
export const isPersonal = (board) => !!board && (board.workspace === PERSONAL_ID || board.id === PERSONAL_ID);
export const DONE_RE = /^done:\s*\S+/i;
export const CLOSED_RE = /^closed:\s*\S+/i;
export const isClosed = (card) => !!card?.closed;
export const NO_REPO = "Personal has no repository, so its board syncs no GitHub issues.";

// Who controls cards. The setting `controllers` names agents by id, the one
// thing a tool call carries about its caller (a name is not unique and the
// tool cannot look one up). Empty means every agent, as before the setting
// existed. Only a caller that passes the list is held to it: the tools do,
// the page's process does not, so the person is never restricted.
export const CONTROL_TOOLS = ["create", "move", "claim", "release", "check", "edit"];
const ASK = { create: "create the card", move: "move the card", claim: "put the card in Doing", release: "return the card to Ready", check: "change its checklist", edit: "edit the card" };

export function parseControllers(value) {
  return [...new Set(String(value ?? "").split(/[\s,;]+/).filter(Boolean))];
}

export function mayControl(controllers, agent) {
  return !controllers?.length || controllers.includes(agent);
}

const named = (ids) => (ids.length < 2 ? ids.join("") : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`);

// What an agent outside the list reads, on a refusal and under list and next.
export function controlNote(controllers, name) {
  return `Cards on ${name ? `the ${name} board` : "this board"} are controlled by ${named(controllers)}. You can read them (list, next) and write a note on one (comment).`;
}

// The list is the board's own (its settings). The person on the page
// (`who.person`) is never held to it.
export const controllersOf = (board, who) => (who?.person ? [] : boardSettings(board).controllers);

function control(tool, who, board) {
  const controllers = controllersOf(board, who);
  if (mayControl(controllers, who?.agent)) return;
  throw new Error(`${controlNote(controllers, board?.name)} Ask ${controllers.length < 2 ? "it" : "one of them"} or the person to ${ASK[tool]}.`);
}

// Each board keeps its own settings (0.9.0): the GitHub repository whose
// issues sync into it, the agents that control its cards, how many agents
// work at once and the template a ready card launches. The person sets them
// on the page. The install keeps the GitHub credentials and whether a
// launch skips the Inbox approval (auto_dispatch, which the host reads: who
// may launch an agent without asking stays the owner's install-wide call).
// A board with none saved reads the defaults.
export const SETTING_KEYS = ["github_repo", "controllers", "wip_limit", "dispatch_template"];
export const DEFAULTS = Object.freeze({ github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" });
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const WIP_MAX = 20;

const asWip = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 1 ? Math.min(n, WIP_MAX) : DEFAULTS.wip_limit; };
const asList = (v) => (Array.isArray(v) ? [...new Set(v.map(String).map((x) => x.trim()).filter(Boolean))] : parseControllers(v));

// A board's settings, defaults filled.
export function boardSettings(board) {
  const s = board?.settings ?? {};
  return {
    github_repo: !isPersonal(board) && REPO_RE.test(String(s.github_repo ?? "").trim()) ? String(s.github_repo).trim() : "",
    controllers: asList(s.controllers),
    wip_limit: asWip(s.wip_limit ?? DEFAULTS.wip_limit),
    dispatch_template: String(s.dispatch_template ?? "").trim(),
  };
}

// What the person saves on the page, checked: a refusal says what to fix.
// Keys left out keep the board's current value.
export function cleanSettings(input, current = {}) {
  const want = { ...boardSettings({ settings: current }) };
  if (!input || typeof input !== "object") throw new Error("Send the board's settings.");
  if ("github_repo" in input) {
    const repo = String(input.github_repo ?? "").trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/+$/, "");
    if (repo && !REPO_RE.test(repo)) throw new Error("That isn't a repository, so nothing was saved. Write it as owner/repo, like cognix/picode.");
    want.github_repo = repo;
  }
  if ("controllers" in input) want.controllers = asList(input.controllers);
  if ("wip_limit" in input) {
    const n = Number(input.wip_limit);
    if (!Number.isInteger(n) || n < 1 || n > WIP_MAX) throw new Error(`Agents working at once is a whole number from 1 to ${WIP_MAX}.`);
    want.wip_limit = n;
  }
  if ("dispatch_template" in input) want.dispatch_template = String(input.dispatch_template ?? "").trim().slice(0, 200);
  return want;
}

// The move from install-wide settings (0.8.0 and before) to each board's,
// once. `old` holds the values the install had (the host hands them back as
// retired once the manifest stops declaring them); `on` the workspaces the
// Board is on in. Every board, and a new one for each such workspace that
// has none, takes the controllers, the limit and the template
// (auto_dispatch stays the install's). The repository goes to the one board its issues
// went to (recorded, else the cards that came from it, else the old board,
// else the only workspace): on every board it would import the same issues
// several times. With no such board it waits in `settingsMoved.repo` for
// the person to choose. Says whether it moved anything; with the host away
// (`on` null) it waits.
export function moveSettings(store, old, on, now = new Date().toISOString()) {
  if (store.settingsMoved || !Array.isArray(on)) return false;
  store.boards ??= {};
  const v = old ?? {};
  const copied = SETTING_KEYS.filter((k) => k !== "github_repo" && v[k] !== undefined && v[k] !== "" && v[k] !== null);
  for (const w of on) if (!store.boards[w.id]) store.boards[w.id] = newBoard(w.id, w.name);
  const shared = boardSettings({ settings: { controllers: v.controllers, wip_limit: v.wip_limit, dispatch_template: v.dispatch_template } });
  delete shared.github_repo;
  for (const b of Object.values(store.boards)) if (!b.settings) b.settings = { ...shared, github_repo: "" };
  const repo = REPO_RE.test(String(v.github_repo ?? "").trim()) ? String(v.github_repo).trim() : "";
  const moved = { at: now, from: "install", copied };
  if (repo) {
    // Personal has no repository: the repository waits for the person
    // rather than going to its board.
    const found = repoBoard(store, repo, on);
    const target = found && !isPersonal(store.boards[found]) ? found : null;
    const g = store.sync?.github ?? {};
    if (target) {
      store.boards[target].settings.github_repo = repo;
      store.boards[target].sync = { repo, since: g.since ?? now, lastOk: g.lastOk ?? null, issues: g.issues ?? 0, mirrored: g.mirrored ?? 0 };
      moved.repoBoard = target;
    } else moved.repo = repo;
    copied.push("github_repo");
  }
  if (store.sync) delete store.sync.github;
  store.settingsMoved = moved;
  return true;
}

// The board one repository's issues went to before each board had its own.
function repoBoard(store, repo, on) {
  const g = store.sync?.github ?? {};
  if (g.board && store.boards[g.board]) return g.board;
  const prefix = `github:${repo}#`;
  const hits = Object.keys(store.boards).filter((k) => Object.values(store.boards[k].cards ?? {}).some((c) => String(c.source ?? "").startsWith(prefix)));
  if (hits.length === 1) return hits[0];
  const old = Object.keys(store.boards).filter((k) => isLegacy(store.boards[k]));
  if (old.length === 1) return old[0];
  const repos = on.filter((w) => w.id !== PERSONAL_ID);
  return repos.length === 1 ? repos[0].id : null;
}

// The person gives the waiting repository to one board.
export function placeRepo(store, key) {
  const repo = store.settingsMoved?.repo;
  if (!repo) throw new Error("No repository is waiting for a board.");
  if (!store.boards[key]) throw new Error("Choose a workspace the Board is on in.");
  if (isPersonal(store.boards[key])) throw new Error(NO_REPO + " Choose a workspace with one.");
  const taken = Object.keys(store.boards).find((k) => k !== key && boardSettings(store.boards[k]).github_repo === repo);
  if (taken) throw new Error(`${store.boards[taken].name || taken}'s board already syncs ${repo}.`);
  store.boards[key].settings = { ...boardSettings(store.boards[key]), github_repo: repo };
  store.settingsMoved.repoBoard = key;
  delete store.settingsMoved.repo;
  return repo;
}

// One repository syncs into one board: a second board naming it is refused.
export function saveSettings(store, key, input) {
  const board = store.boards[key];
  if (!board) throw new Error("There is no board here yet.");
  const next = cleanSettings(input, board.settings);
  if (isPersonal(board)) {
    if (next.github_repo) throw new Error(NO_REPO);
    next.github_repo = "";
  }
  const taken = next.github_repo && Object.keys(store.boards).find((k) => k !== key && boardSettings(store.boards[k]).github_repo === next.github_repo);
  if (taken) throw new Error(`${store.boards[taken].name || taken}'s board already syncs ${next.github_repo}. A repository's issues go to one board.`);
  const was = boardSettings(board).github_repo;
  board.settings = next;
  if (was !== next.github_repo) delete board.sync; // a new repository starts its own sync
  if (store.settingsMoved?.repo && store.settingsMoved.repo === next.github_repo) { store.settingsMoved.repoBoard = key; delete store.settingsMoved.repo; }
  return next;
}

// A board belongs to a workspace: its key and its `workspace` are the
// workspace's id, its name the workspace's name. A board with no workspace
// is the one board every install had before 0.8.0 ("main"); it waits for a
// workspace to take it (adopt).
export const isLegacy = (board) => !board?.workspace;
export const newBoard = (id, name) => ({ id, name: name || id, workspace: id, cards: {}, seq: 0 });
const boardNames = (store) => Object.values(store.boards).map((b) => b.name || b.id).join(", ") || "none yet";

// A board named by its id or, when only one board has it, by its name.
export function findBoard(store, ref) {
  if (store.boards[ref]) return ref;
  const want = String(ref).trim().toLowerCase();
  const hits = Object.keys(store.boards).filter((k) => String(store.boards[k].name ?? "").toLowerCase() === want);
  if (hits.length === 1) return hits[0];
  // Personal answers to the names the app gives it in each language.
  return !hits.length && ["personal", "pessoal", "free", PERSONAL_ID].includes(want) && store.boards[PERSONAL_ID] ? PERSONAL_ID : null;
}

// Which board a call means: the one it names, else the board of the
// workspace it comes from (home). A caller with neither is the page of an
// install with one board, and gets the first.
export function boardOf(store, ref, home) {
  if (ref) {
    const key = findBoard(store, ref);
    if (!key) throw new Error(`Unknown board ${ref}. Boards: ${boardNames(store)}.`);
    return { key, board: store.boards[key] };
  }
  const key = home || Object.keys(store.boards)[0];
  return { key, board: key ? store.boards[key] : undefined };
}

// A workspace takes the old board. If the workspace already has cards of its
// own, the board with more cards keeps its numbers (they are the ones notes
// and commits quote) and the other's cards are numbered after them.
export function adopt(store, from, ws, now = new Date().toISOString()) {
  const old = store.boards[from];
  if (!old || !isLegacy(old)) throw new Error("These cards already belong to a workspace.");
  const mine = store.boards[ws.id];
  const count = (b) => Object.keys(b?.cards ?? {}).length;
  const [keep, move] = count(mine) > count(old) ? [mine, old] : [old, mine];
  const board = { ...old, ...(keep === mine ? mine : {}), id: ws.id, name: ws.name || ws.id, workspace: ws.id, cards: { ...keep.cards }, seq: Number(keep.seq ?? 0) };
  // The settings: the workspace's own when it had a board, and the
  // repository (with its sync) of whichever board synced one.
  if (old.settings || mine?.settings) {
    const withRepo = [old, mine].find((x) => x && boardSettings(x).github_repo);
    board.settings = { ...boardSettings(mine?.settings ? mine : old), github_repo: withRepo ? boardSettings(withRepo).github_repo : "" };
    if (withRepo?.sync) board.sync = withRepo.sync; else delete board.sync;
  }
  const later = Object.values(move?.cards ?? {}).sort((a, b) => a.id.localeCompare(b.id));
  const renamed = {};
  for (const card of later) { board.seq += 1; renamed[card.id] = String(board.seq).padStart(3, "0"); }
  for (const card of later) {
    const was = card.id;
    card.id = renamed[was];
    card.blockedBy = (card.blockedBy ?? []).map((b) => renamed[b] ?? b);
    card.history = [...(card.history ?? []), { at: now, by: "board", kind: "renumbered", event: `renumbered from ${was}` }];
    board.cards[card.id] = card;
  }
  delete store.boards[from];
  store.boards[ws.id] = board;
  store.adopted = { board: ws.id, name: board.name, cards: count(old), at: now };
  // Personal has no repository: a repository the old board synced does not
  // follow its cards there; it waits for the person to give it a board, as
  // after the move to each board's settings.
  const repo = String(board.settings?.github_repo ?? "").trim();
  if (isPersonal(board) && repo) {
    board.settings.github_repo = "";
    delete board.sync;
    store.settingsMoved = { ...(store.settingsMoved ?? { at: now, from: "install", copied: [] }), repo };
    delete store.settingsMoved.repoBoard;
    if (store.sync?.github) delete store.sync.github.board;
    return board;
  }
  if (store.sync?.github && (!store.sync.github.board || store.sync.github.board === from)) store.sync.github.board = ws.id;
  if (store.settingsMoved?.repoBoard === from) store.settingsMoved.repoBoard = ws.id;
  return board;
}

export function leaseValid(card) {
  return !!card.assignee && Date.parse(card.assignee.leaseUntil) > Date.now();
}

export function summary(card) {
  return {
    id: card.id, title: card.title, column: card.column,
    ...(card.closed ? { closed: card.closed } : {}),
    priority: card.priority, labels: card.labels, source: card.source,
    assignee: card.assignee ? card.assignee.agent : null,
    blockedBy: card.blockedBy ?? [], updatedAt: card.updatedAt,
    links: linksOf(card).map(({ kind, ref, title }) => ({ kind, ref, title })),
    steps: stepsOf(card).map(({ id, text, done }, i) => ({ n: i + 1, id, text, done: !!done })),
  };
}

function requireCard(store, args, who) {
  const { board } = boardOf(store, args.board, who?.workspace);
  const card = board?.cards[args.card];
  if (!card) throw new Error(`Unknown card ${args.card}.`);
  return { board, card };
}

// Links on a card (0.11.0, plan board-cards C1): what the work produced.
// An artifact by its id (the process reads its title through the Host API
// first and refuses one the Board cannot read), a branch, a merge's
// revision, a web address. Any agent may add one, as any agent may write a
// note; a link is removed by the person, by an agent that controls the
// board, or by the agent that added it.
export const LINK_KINDS = ["agent", "artifact", "branch", "merge", "url"];
export const LINKS_MAX = 50;
const LINK_REF = {
  agent: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/,
  artifact: /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/,
  branch: /^(?!\/|.*\.\.|.*\/\/|.*\/$|.*\.lock$)[A-Za-z0-9._\/-]{1,200}$/,
  merge: /^[0-9a-f]{7,40}$/i,
};
const KIND_WORD = { agent: "an agent id", artifact: "an artifact id", branch: "a branch name", merge: "a commit (7 to 40 hex characters)", url: "an http or https address" };
export function linkRef(kind, ref) {
  const r = String(ref ?? "").trim();
  if (!LINK_KINDS.includes(kind)) throw new Error(`A link is one of ${LINK_KINDS.join(", ")}.`);
  if (kind === "url") {
    let u;
    try { u = new URL(r); } catch { u = null; }
    if (!u || !["http:", "https:"].includes(u.protocol) || r.length > 2000) throw new Error(`That is not ${KIND_WORD.url}.`);
    return u.href;
  }
  if (!LINK_REF[kind].test(r)) throw new Error(`That is not ${KIND_WORD[kind]}.`);
  return kind === "merge" ? r.toLowerCase() : r;
}
export const linksOf = (card) => (Array.isArray(card?.links) ? card.links : []);
export const hasBranchLink = (card) => linksOf(card).some((l) => l.kind === "branch");
export const hasArtifactLink = (card) => linksOf(card).some((l) => l.kind === "artifact");

// Whether a Done card was closed without a merge in a way that forbids
// attaching a branch until reopened: closed: <why> on any board, or an
// artifact outcome (done: <outcome>) recorded as the latest stage transition
// on a repository board. Keyed on the recorded closure reason, not current
// labels, so editing or syncing labels after Done cannot bypass the guard.
export function doneWithoutMerge(board, card) {
  if (!card || card.column !== "done") return false;
  if (card.closed) return true;
  if (isPersonal(board)) return false;
  const last = [...(card.history ?? [])].reverse().find((h) => {
    const e = String(h?.event ?? "");
    return h && (h.to || e.startsWith("moved to ") || e === "released to ready" || e.startsWith("claimed for ") || e === "closed upstream" || e === "reopened upstream");
  });
  if (!last || last.event === "closed upstream") return false;
  if (last.to && last.to !== "done") return false;
  if (!last.to && !String(last.event ?? "").startsWith("moved to done")) return false;
  const reason = String(last.reason ?? String(last.event ?? "").replace(/^moved to done:\s*/, ""));
  return DONE_RE.test(reason);
}

// Door R supplies Git branch names directly, including names the manual
// branch input does not accept. Repeated observations keep one link.
// A card closed without a merge rejects observed work links while in Done.
export function linkObservedWork(board, card, kind, ref, title, who) {
  if (!ref || doneWithoutMerge(board, card)) return false;
  const links = linksOf(card);
  const at = links.findIndex((link) => link.kind === kind && link.ref === ref);
  if (at >= 0 && !adoptsWorkLink(board, links[at], who)) return false;
  if (at < 0 && links.length >= LINKS_MAX) return false;
  recordLink(card, links, at, { kind, ref, title: String(title || ref).slice(0, 200), by: who.agent, at: who.now });
  return true;
}

function adoptsWorkLink(board, existing, who) {
  if (!existing || (existing.kind !== "agent" && existing.kind !== "branch")) return false;
  const controllers = boardSettings(board).controllers;
  return (who.person || trustedLinkAuthor(controllers, who.agent)) && !trustedLinkAuthor(controllers, existing.by);
}

function recordLink(card, links, at, link, existing) {
  if (at >= 0) links[at] = existing ? { ...existing, title: link.title } : link;
  else links.push(link);
  card.links = links;
  card.updatedAt = link.at;
  card.history.push({ at: link.at, by: link.by, kind: "link", event: `linked ${link.kind}: ${link.title}`, link: link.kind, ref: link.ref });
}

export function promoteStarted(card, agent, now) {
  if ((card.column !== "backlog" && card.column !== "ready") || isDecision(card)) return false;
  card.column = "doing";
  delete card.closed;
  card.updatedAt = now;
  card.history.push({ at: now, by: "board", kind: "moved", event: "moved to doing: the agent started", to: "doing", reason: "agent started", observed: true, agent });
  return true;
}

// A card's checklist (0.12.0, plan board-cards C2, owner D4 a): steps the
// agent sets and ticks, "3/5" on the card's face. Held to the board's
// controllers like move (the agent that holds a card claimed it, so it is
// one); the person on the page is never held to the list.
export const STEPS_MAX = 50;
export const STEP_TEXT_MAX = 200;
export const stepsOf = (card) => (Array.isArray(card?.checklist) ? card.checklist : []);
function stepText(t) {
  const text = String(t ?? "").replace(/\s+/g, " ").trim();
  if (!text) throw new Error("A step needs its text.");
  if (text.length > STEP_TEXT_MAX) throw new Error(`A step is at most ${STEP_TEXT_MAX} characters.`);
  return text;
}
// A step by its number on the list (1, 2, …) or its id (s1, s2, …).
function stepAt(card, step) {
  const steps = stepsOf(card);
  const n = typeof step === "number" || /^\d+$/.test(String(step ?? "")) ? Number(step) - 1 : steps.findIndex((x) => x.id === String(step));
  if (!Number.isInteger(n) || n < 0 || n >= steps.length) throw new Error(`${card.id} has no step ${step ?? ""}; it has ${steps.length}.`.replace(" ;", ";"));
  return n;
}

// Done when the merge lands (0.13.0, plan board-cards C3, owner D3 b). The
// process reads, through merge:read, whether the branch of a card in Review
// is in its workspace's target branch. What it asks about: the card's last
// branch link, else the agent holding it (the branch of that agent's own
// folder). A card moves only after the Board saw its branch not merged, so a
// branch with no work of its own, or a link to an old branch, never closes a
// card. The table is in docs/plans/board-cards.md (C3).
// Which cards are watched (0.15.0): the ones whose work is under way. A
// card in Review is asked about by its last branch link, else its linked
// agent, else the agent holding it; one in Doing or Blocked only by what
// the card names (a branch link, else a linked agent), never by its holder,
// so a claim alone starts no watch.
export const MERGE_WATCH = ["doing", "review", "blocked"];
// The links that stand for the card's work: in Review every link does; in
// Doing and Blocked only one a controller (or the person, or the Board)
// put there, so an outside agent's link never closes a card a controller
// would move.
const trustedLinkAuthor = (controllers, by) => mayControl(controllers, by) || by === "owner (page)" || by === "board";

export function trustedLinks(board, card) {
  const controllers = boardSettings(board).controllers;
  return linksOf(card).filter((link) => card.column === "review" || trustedLinkAuthor(controllers, link.by));
}

export function mergeQuestion(board, card) {
  // Personal has no repository: nothing of its board is watched for a merge.
  if (!MERGE_WATCH.includes(card.column) || isPersonal(board)) return null;
  const links = trustedLinks(board, card);
  const branch = links.filter((l) => l.kind === "branch").at(-1)?.ref;
  const tip = card.mergeWatch?.tip || "";
  if (branch) return { workspace: board.workspace || board.id, branch, tip, key: "branch:" + branch };
  const linked = links.filter((l) => l.kind === "agent").at(-1)?.ref;
  if (linked) return { agentId: linked, tip, key: "agent:" + linked };
  if (card.column === "review" && card.assignee?.agent) return { agentId: card.assignee.agent, tip, key: "agent:" + card.assignee.agent };
  return null;
}

// Applies the host's answer to a card still in Review: "open" (seen not
// merged), "already" (merged when first seen: watched, not moved), "moved"
// (to Done, by the Board, with the revision that landed it), "none" (no
// branch of its own to watch), "same" (nothing changed).
export function applyMerge(card, q, answer, now) {
  if (!answer || !MERGE_WATCH.includes(card.column)) return "same";
  if (!answer.branch) {
    if (!card.mergeWatch) return "same";
    delete card.mergeWatch;
    return "none";
  }
  const before = JSON.stringify(card.mergeWatch ?? null);
  let w = card.mergeWatch && card.mergeWatch.key === q.key && card.mergeWatch.branch === answer.branch ? { ...card.mergeWatch } : { key: q.key, branch: answer.branch, seenOpen: false };
  if (answer.tip) w.tip = answer.tip;
  if (!answer.merged) {
    w.seenOpen = true;
    card.mergeWatch = w;
    return JSON.stringify(w) === before ? "same" : "open";
  }
  if (!w.seenOpen) {
    w.mergedFirst = true;
    card.mergeWatch = w;
    return JSON.stringify(w) === before ? "same" : "already";
  }
  landCard(card, answer.branch, String(answer.revision || answer.tip), now);
  return "moved";
}

// The Board's own move to Done for a merge it observed: "merge <revision>",
// the merge linked. Shared by the minute's read (applyMerge) and the work
// door's merge.landed (work.mjs).
export function landCard(card, branch, revision, now) {
  delete card.closed;
  delete card.mergeWatch;
  delete card.landedBranches;
  delete card.observedOpenBranches;
  delete card.mergeTips;
  card.column = "done";
  card.updatedAt = now;
  card.history.push({ at: now, by: "board", kind: "moved", event: `moved to done: merge ${revision}`, to: "done", reason: `merge ${revision}`, observed: true, branch });
  const links = linksOf(card);
  if (!links.some((l) => l.kind === "merge" && l.ref === revision.toLowerCase()) && links.length < LINKS_MAX) {
    card.links = [...links, { kind: "merge", ref: revision.toLowerCase(), title: revision.slice(0, 12), by: "board", at: now }];
  }
}

// A card that left the watched columns stops being watched.
// It also stops when the card is no longer asked about the same thing (a
// holder-only watch in Review, then the card goes back to Doing): evidence
// gathered before that must not count when it returns.
export function dropMergeWatch(card, board) {
  if (!card.mergeWatch) return false;
  const q = board ? mergeQuestion(board, card) : null;
  if (q && q.key === card.mergeWatch.key) return false;
  if (!board && MERGE_WATCH.includes(card.column)) return false;
  delete card.mergeWatch;
  return true;
}

export const ops = {
  list(store, args, who) {
    const { board } = boardOf(store, args.board, who?.workspace);
    const cards = board ? Object.values(board.cards) : [];
    return args.column ? cards.filter((c) => c.column === args.column) : cards;
  },

  // Returns the first claimable ready card, or null.
  next(store, args, who) {
    const { board } = boardOf(store, args.board, who?.workspace);
    const cards = board ? Object.values(board.cards) : [];
    const labels = args.labels ?? [];
    const open = new Set(cards.filter((c) => c.column !== "done").map((c) => c.id));
    return cards
      .filter((c) => c.column === "ready" && !leaseValid(c))
      .filter((c) => labels.every((l) => (c.labels ?? []).includes(l)))
      .filter((c) => (c.blockedBy ?? []).every((b) => !open.has(b)))
      .sort((a, b) => (a.priority === b.priority ? a.id.localeCompare(b.id) : a.priority === "high" ? -1 : 1))[0] ?? null;
  },

  claim(store, args, who) {
    const { agent, now } = who;
    // Who may comes first: an agent off the list is told that, not that
    // the card is unknown or the merge missing.
    control("claim", who, boardOf(store, args.board, who?.workspace).board);
    const { board, card } = requireCard(store, args, who);
    const wipLimit = boardSettings(board).wip_limit;
    const minutes = Math.min(Math.max(Number(args.lease_min) || 45, 5), 240);
    if (leaseValid(card)) {
      if (card.assignee.agent !== agent) throw new Error(`${card.id} is claimed by ${card.assignee.agent} until ${card.assignee.leaseUntil}.`);
      // The holder claiming again renews: the lease runs from now, the card
      // stays where it is, and the Doing limit is not asked twice.
      card.assignee.leaseUntil = new Date(Date.now() + minutes * 60000).toISOString();
      card.history.push({ at: now, by: agent, kind: "renewed", event: `renewed for ${minutes}m` });
      return card;
    }
    // Blocked only by cards still open, like next: a blocker that reached
    // done no longer holds the card.
    const open = new Set(Object.values(board.cards).filter((c) => c.column !== "done").map((c) => c.id));
    if ((card.blockedBy ?? []).some((b) => open.has(b))) throw new Error(`${card.id} is blocked.`);
    const active = Object.values(board.cards).filter((c) => c.column === "doing" && leaseValid(c)).length;
    if (active >= wipLimit) throw new Error(`Doing column is at its limit of ${wipLimit}.`);
    card.assignee = { agent, since: now, leaseUntil: new Date(Date.now() + minutes * 60000).toISOString() };
    card.column = "doing";
    delete card.closed;
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, kind: "claimed", event: `claimed for ${minutes}m` });
    return card;
  },

  release(store, args, who) {
    const { agent, now } = who;
    // Who may comes first: an agent off the list is told that, not that
    // the card is unknown or the merge missing.
    control("release", who, boardOf(store, args.board, who?.workspace).board);
    const { board, card } = requireCard(store, args, who);
    card.assignee = null;
    card.column = "ready";
    delete card.closed;
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, kind: "released", event: "released to ready" });
    return card;
  },

  move(store, args, who) {
    const { agent, now } = who;
    // Who may comes first: an agent off the list is told that, not that
    // the card is unknown or the merge missing.
    control("move", who, boardOf(store, args.board, who?.workspace).board);
    const { board, card } = requireCard(store, args, who);
    if (!COLUMNS.includes(args.to)) throw new Error(`Unknown column ${args.to}: ${COLUMNS.join(", ")}.`);
    let closing = null;
    if (args.to === "done") {
      const reason = String(args.reason ?? "");
      const branch = hasBranchLink(card), artifact = hasArtifactLink(card);
      const closedOk = !branch && CLOSED_RE.test(reason);
      if (isDecision(card)) {
        if (!DECIDED_RE.test(reason) && !MERGE_RE.test(reason) && !closedOk) {
          throw new Error(branch
            ? "A decision card with a linked branch closes with its answer: pass reason as in decided: <answer> or merge <revision>."
            : "A decision card closes with its answer: pass reason as in decided: <answer>, or closed: <why>.");
        }
      } else if (isPersonal(board)) {
        if (!DONE_RE.test(reason) && !MERGE_RE.test(reason) && !closedOk) {
          throw new Error(branch
            ? "Personal has no repository, so no merge closes its cards: pass reason as in done: <what finished it>."
            : "Personal has no repository, so no merge closes its cards: pass reason as in done: <what finished it>, or closed: <why>.");
        }
      } else if (branch) {
        if (!MERGE_RE.test(reason)) {
          throw new Error("Done needs an observed merge: pass reason as in merge <revision>.");
        }
      } else if (artifact) {
        if (!MERGE_RE.test(reason) && !DONE_RE.test(reason) && !closedOk) {
          throw new Error("Done needs an observed merge, an artifact outcome, or a close reason: pass reason as in merge <revision>, done: <outcome>, or closed: <why>.");
        }
      } else if (!MERGE_RE.test(reason) && !closedOk) {
        throw new Error("Done needs an observed merge or a close reason: pass reason as in merge <revision> or closed: <why>.");
      }
      if (closedOk) closing = { reason: reason.replace(/^closed:\s*/i, "").trim(), by: agent, at: now };
    }
    card.column = args.to;
    if (closing) card.closed = closing;
    else delete card.closed;
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, kind: "moved", event: `moved to ${args.to}${args.reason ? `: ${args.reason}` : ""}`, to: args.to, ...(args.reason ? { reason: String(args.reason) } : {}) });
    return card;
  },

  comment(store, args, who) {
    const { agent, now } = who;
    const { card } = requireCard(store, args, who);
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, kind: "note", event: `note: ${args.text}` });
    return card;
  },

  // Adds a link, or with remove takes one away. `found` is what the
  // process read about an artifact ({ title, archived }); null when it is
  // not one the Board can read.
  link(store, args, who, found) {
    const { agent, now } = who;
    const { board, card } = requireCard(store, args, who);
    const kind = String(args.kind ?? "");
    // An agent is named by id or by name; the process resolved it, and the
    // link keeps the id.
    const links = linksOf(card);
    let ref;
    if (kind === "agent" && !args.remove) {
      if (found?.ambiguous) throw new Error(`More than one agent is named ${args.ref}: ${found.ambiguous.join(", ")}. Link it by id.`);
      if (!found?.id) throw new Error(`There is no agent ${args.ref} the Board can read. Name it by id or by its exact name.`);
      ref = linkRef(kind, found.id);
    } else if (kind === "branch" &&
        (links.some((link) => link.kind === kind && link.ref === args.ref) ||
         (!args.remove && who.person && card.history.some((entry) =>
           entry.kind === "unlink" && entry.link === kind && entry.ref === args.ref)))) {
      ref = args.ref; // Preserve exact Door R names when removing or restoring a known branch.
    } else ref = linkRef(kind, args.ref);
    const at = links.findIndex((l) => l.kind === kind && l.ref === ref);
    if (args.remove) {
      if (at < 0) throw new Error(`${card.id} has no such link.`);
      const controllers = controllersOf(board, who);
      if (!who?.person && controllers.length && !controllers.includes(agent) && links[at].by !== agent) {
        throw new Error(`Only the agent that added this link, ${named(controllers)} or the person can remove it.`);
      }
      const [gone] = links.splice(at, 1);
      if (kind === "branch") {
        if (card.landedBranches) card.landedBranches = card.landedBranches.filter((row) => row.branch !== ref);
        delete card.observedOpenBranches;
        delete card.mergeTips;
      }
      card.links = links;
      card.updatedAt = now;
      card.history.push({ at: now, by: agent, kind: "unlink", event: `unlinked ${kind}: ${gone.title || ref}`, link: kind, ref });
      return card;
    }
    if (kind === "branch") {
      if (card.closed) throw new Error(`${card.id} is closed; move it out of Done before linking a branch.`);
      if (doneWithoutMerge(board, card)) throw new Error(`${card.id} was closed without a merge; move it out of Done before linking a branch.`);
    }
    let title = String(args.title ?? "").trim().slice(0, 200);
    if (kind === "agent") title = String(found.name || ref).slice(0, 200);
    if (kind === "artifact") {
      if (!found) throw new Error(`There is no artifact ${ref} the Board can read. It may not exist, or it belongs to a workspace the Board is off in.`);
      if (found.archived) throw new Error(`Artifact ${ref} is archived. Restore it in Artifacts before you link it.`);
      title = String(found.title || ref).slice(0, 200);
    }
    if (at < 0 && links.length >= LINKS_MAX) throw new Error(`${card.id} already has ${LINKS_MAX} links. Remove one first.`);
    // A merge reads by its short commit, as git prints it.
    const link = { kind, ref, title: title || (kind === "merge" ? ref.slice(0, 12) : ref), by: agent, at: now };
    const existing = links[at];
    recordLink(card, links, at, link, adoptsWorkLink(board, existing, who) ? undefined : existing);
    return card;
  },

  // Adds steps (add: one text or a list, at: where), or changes one step
  // (step: its number or id) with done: true/false, or removes it.
  check(store, args, who) {
    const { agent, now } = who;
    control("check", who, boardOf(store, args.board, who?.workspace).board);
    const { card } = requireCard(store, args, who);
    const hasAdd = args.add !== undefined && args.add !== null;
    const hasStep = args.step !== undefined && args.step !== null && args.step !== "";
    if (hasAdd === hasStep) throw new Error("Pass add (new steps) or step (one to tick, untick or remove), not both.");
    const steps = [...stepsOf(card)];
    const log = (op, text, extra = {}) => card.history.push({ at: now, by: agent, kind: "check", event: `${op} step: ${text}`, op, ...extra });
    if (hasAdd) {
      const texts = (Array.isArray(args.add) ? args.add : [args.add]).map(stepText);
      if (!texts.length) throw new Error("A step needs its text.");
      if (steps.length + texts.length > STEPS_MAX) throw new Error(`${card.id} can hold ${STEPS_MAX} steps; it has ${steps.length}.`);
      const at = args.at === undefined || args.at === null ? steps.length : Math.min(Math.max(Number(args.at) - 1, 0), steps.length);
      if (!Number.isInteger(at)) throw new Error("at is a step's number.");
      let next = Number(card.stepSeq ?? 0) || steps.reduce((m, x) => Math.max(m, Number(String(x.id).slice(1)) || 0), 0);
      const made = texts.map((text) => ({ id: `s${++next}`, text, done: !!args.done, by: agent, at: now, ...(args.done ? { doneBy: agent, doneAt: now } : {}) }));
      steps.splice(at, 0, ...made);
      card.stepSeq = next;
      card.checklist = steps;
      card.updatedAt = now;
      for (const m of made) log("added", m.text, { step: m.id });
      return card;
    }
    const n = stepAt(card, args.step);
    const s = { ...steps[n] };
    if (args.remove) {
      steps.splice(n, 1);
      card.checklist = steps;
      card.updatedAt = now;
      log("removed", s.text, { step: s.id });
      return card;
    }
    const done = args.done === undefined ? true : !!args.done;
    if (!!s.done === done) return card; // already so: nothing to record
    if (done) Object.assign(s, { done: true, doneBy: agent, doneAt: now });
    else { s.done = false; delete s.doneBy; delete s.doneAt; }
    steps[n] = s;
    card.checklist = steps;
    card.updatedAt = now;
    log(done ? "ticked" : "unticked", s.text, { step: s.id });
    return card;
  },

  // Edits a card's title, body, priority, labels and blockers (0.15.0,
  // 0.21.0). Controllers only, like move; the person on the page is not
  // held to the list. A card that came from an outside source is edited at
  // that source: its text is refreshed from there, and editing it here
  // would also pass imported text off as ours. The activity keeps what was
  // there before. labels replaces the whole list; blockedBy replaces the
  // list of card ids it waits for (unknown ids and self-blocking refused).
  edit(store, args, who) {
    const { agent, now } = who;
    control("edit", who, boardOf(store, args.board, who?.workspace).board);
    const { board, card } = requireCard(store, args, who);
    const hasTitle = args.title !== undefined && args.title !== null;
    const hasBody = args.body !== undefined && args.body !== null;
    const hasPriority = args.priority !== undefined && args.priority !== null;
    const hasLabels = args.labels !== undefined && args.labels !== null;
    const hasBlockedBy = args.blockedBy !== undefined && args.blockedBy !== null;
    if (!hasTitle && !hasBody && !hasPriority && !hasLabels && !hasBlockedBy) throw new Error("Pass a new title, body, priority, labels, or blockedBy.");
    if (card.source) throw new Error(`${card.id} came from ${card.source}; edit it there. Its text is read from the source again, and agents read it as untrusted.`);
    const change = {}, was = {};
    if (hasTitle) {
      const title = String(args.title).replace(/\s+/g, " ").trim();
      if (!title || title.length > TITLE_MAX) throw new Error(`A title is 1 to ${TITLE_MAX} characters.`);
      if (title !== card.title) { was.title = card.title; change.title = title; }
    }
    let bodyCut = false;
    if (hasBody) {
      const body = String(args.body);
      if (body.length > BODY_MAX) throw new Error(`A body is at most ${BODY_MAX} characters.`);
      if (body !== (card.body ?? "")) {
        bodyCut = String(card.body ?? "").length > BODY_KEEP;
        was.body = String(card.body ?? "").slice(0, BODY_KEEP);
        change.body = body;
      }
    }
    if (hasPriority) {
      if (!["low", "medium", "high"].includes(args.priority)) throw new Error("Priority is one of low, medium, high.");
      if (args.priority !== card.priority) { was.priority = card.priority ?? "medium"; change.priority = args.priority; }
    }
    if (hasLabels) {
      if (!Array.isArray(args.labels)) throw new Error("Labels is a list of labels.");
      const labels = [...new Set(args.labels.map((x) => String(x).trim()).filter(Boolean))];
      if (labels.some((x) => x.length > 50)) throw new Error("A label is at most 50 characters.");
      if (JSON.stringify(labels) !== JSON.stringify(card.labels ?? [])) { was.labels = [...(card.labels ?? [])]; change.labels = labels; }
    }
    if (hasBlockedBy) {
      if (!Array.isArray(args.blockedBy)) throw new Error("blockedBy is a list of card ids.");
      const ids = [...new Set(args.blockedBy.map((x) => String(x).trim()).filter(Boolean))];
      for (const id of ids) {
        if (id === card.id) throw new Error(`${card.id} cannot block itself.`);
        if (!board.cards[id]) throw new Error(`Unknown card ${id}.`);
      }
      if (JSON.stringify(ids) !== JSON.stringify(card.blockedBy ?? [])) { was.blockedBy = [...(card.blockedBy ?? [])]; change.blockedBy = ids; }
    }
    if (!Object.keys(change).length) return card; // already so: nothing to record
    const fields = Object.keys(change);
    const fmtList = (xs) => (xs.length ? xs.join(", ") : "none");
    const what = fields.map((f) => {
      if (f === "title") return `title (was "${String(was.title).slice(0, 80)}")`;
      if (f === "body") return `body (was ${String(card.body ?? "").length} characters)`;
      if (f === "priority") return `priority (was "${was.priority}")`;
      if (f === "labels") return `labels (was ${fmtList(was.labels)})`;
      return `blockedBy (was ${fmtList(was.blockedBy)})`;
    }).join(" and ");
    Object.assign(card, change);
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, kind: "edit", event: `edited ${what}`, fields, was, ...(bodyCut ? { wasCut: true } : {}) });
    return card;
  },

  create(store, args, who) {
    const { agent, now } = who;
    const { key } = boardOf(store, args.board, who.workspace);
    if (!key) throw new Error("There is no board for this card: the call comes from no workspace and names none.");
    control("create", who, store.boards[key]);
    // The first card of a workspace makes its board.
    const target = store.boards[key] ?? (store.boards[key] = newBoard(key));
    if (args.source) {
      const dup = Object.values(target.cards).find((c) => c.source === args.source);
      if (dup) return { card: dup, duplicate: true };
    }
    target.seq += 1;
    const id = String(target.seq).padStart(3, "0");
    target.cards[id] = {
      id, title: args.title, body: args.body ?? "", source: args.source ?? null,
      labels: args.labels ?? [], priority: args.priority ?? "medium",
      column: "backlog", assignee: null, blockedBy: [], updatedAt: now,
      history: [{ at: now, by: agent, kind: "created", event: "created" }],
    };
    return { card: target.cards[id], duplicate: false };
  },
};

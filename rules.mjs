// board domain rules: one authority shared by the agent executor
// (execute.mjs) and the page process (process.mjs), so a move made from the
// page obeys the same columns, leases, WIP cap and merge rule as a tool call.
// Ops mutate the store in place and throw Error with the user-facing message
// on refusal; the callers wrap that into their own response shapes.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

export const COLUMNS = ["backlog", "ready", "doing", "review", "blocked", "done"];
export const MERGE_RE = /^merge\s+\S+/;
// A card labelled decision is a question the person owes an answer to: it
// closes with that answer instead of a merge.
export const DECIDED_RE = /^decided:\s*\S+/;
export const isDecision = (card) => (card.labels ?? []).includes("decision");
export const storeFile = (dataDir) => join(dataDir, "boards.json");

// Who controls cards. The setting `controllers` names agents by id, the one
// thing a tool call carries about its caller (a name is not unique and the
// tool cannot look one up). Empty means every agent, as before the setting
// existed. Only a caller that passes the list is held to it: the tools do,
// the page's process does not, so the person is never restricted.
export const CONTROL_TOOLS = ["create", "move", "claim", "release"];
const ASK = { create: "create the card", move: "move the card", claim: "put the card in Doing", release: "return the card to Ready" };

export function parseControllers(value) {
  return [...new Set(String(value ?? "").split(/[\s,;]+/).filter(Boolean))];
}

export function mayControl(controllers, agent) {
  return !controllers?.length || controllers.includes(agent);
}

const named = (ids) => (ids.length < 2 ? ids.join("") : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`);

// What an agent outside the list reads, on a refusal and under list and next.
export function controlNote(controllers) {
  return `Cards on this board are controlled by ${named(controllers)}. You can read them (list, next) and write a note on one (comment).`;
}

function control(tool, { agent, controllers }) {
  if (mayControl(controllers, agent)) return;
  throw new Error(`${controlNote(controllers)} Ask ${controllers.length < 2 ? "it" : "one of them"} or the person to ${ASK[tool]}.`);
}

export function load(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const file = storeFile(dataDir);
  if (!existsSync(file)) return { boards: {} };
  try {
    const store = JSON.parse(readFileSync(file, "utf8"));
    if (store && typeof store === "object" && store.boards) return store;
  } catch { /* corrupt store starts empty rather than failing every call */ }
  return { boards: {} };
}

export function save(dataDir, store) {
  const file = storeFile(dataDir);
  const tmp = file + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(store, null, 2));
  renameSync(tmp, file);
}

export function boardOf(store, id) {
  const key = id || Object.keys(store.boards)[0];
  const board = key ? store.boards[key] : undefined;
  return { key, board };
}

export function leaseValid(card) {
  return !!card.assignee && Date.parse(card.assignee.leaseUntil) > Date.now();
}

export function summary(card) {
  return {
    id: card.id, title: card.title, column: card.column,
    priority: card.priority, labels: card.labels, source: card.source,
    assignee: card.assignee ? card.assignee.agent : null,
    blockedBy: card.blockedBy, updatedAt: card.updatedAt,
  };
}

function requireCard(store, args) {
  const { board } = boardOf(store, args.board);
  const card = board?.cards[args.card];
  if (!card) throw new Error(`Unknown card ${args.card}.`);
  return { board, card };
}

export const ops = {
  list(store, args) {
    const { board } = boardOf(store, args.board);
    const cards = board ? Object.values(board.cards) : [];
    return args.column ? cards.filter((c) => c.column === args.column) : cards;
  },

  // Returns the first claimable ready card, or null.
  next(store, args) {
    const { board } = boardOf(store, args.board);
    const cards = board ? Object.values(board.cards) : [];
    const labels = args.labels ?? [];
    const open = new Set(cards.filter((c) => c.column !== "done").map((c) => c.id));
    return cards
      .filter((c) => c.column === "ready" && !leaseValid(c))
      .filter((c) => labels.every((l) => c.labels.includes(l)))
      .filter((c) => c.blockedBy.every((b) => !open.has(b)))
      .sort((a, b) => (a.priority === b.priority ? a.id.localeCompare(b.id) : a.priority === "high" ? -1 : 1))[0] ?? null;
  },

  claim(store, args, who) {
    control("claim", who);
    const { agent, wipLimit, now } = who;
    const { card } = requireCard(store, args);
    const minutes = Math.min(Math.max(Number(args.lease_min) || 45, 5), 240);
    if (leaseValid(card)) {
      if (card.assignee.agent !== agent) throw new Error(`${card.id} is claimed by ${card.assignee.agent} until ${card.assignee.leaseUntil}.`);
      // The holder claiming again renews: the lease runs from now, the card
      // stays where it is, and the Doing limit is not asked twice.
      card.assignee.leaseUntil = new Date(Date.now() + minutes * 60000).toISOString();
      card.history.push({ at: now, by: agent, event: `renewed for ${minutes}m` });
      return card;
    }
    if (card.blockedBy.length) throw new Error(`${card.id} is blocked.`);
    const { board } = boardOf(store, args.board);
    const active = Object.values(board.cards).filter((c) => c.column === "doing" && leaseValid(c)).length;
    if (active >= wipLimit) throw new Error(`Doing column is at its limit of ${wipLimit}.`);
    card.assignee = { agent, since: now, leaseUntil: new Date(Date.now() + minutes * 60000).toISOString() };
    card.column = "doing";
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, event: `claimed for ${minutes}m` });
    return card;
  },

  release(store, args, who) {
    control("release", who);
    const { agent, now } = who;
    const { card } = requireCard(store, args);
    card.assignee = null;
    card.column = "ready";
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, event: "released to ready" });
    return card;
  },

  move(store, args, who) {
    control("move", who);
    const { agent, now } = who;
    const { card } = requireCard(store, args);
    if (!COLUMNS.includes(args.to)) throw new Error(`Unknown column ${args.to}: ${COLUMNS.join(", ")}.`);
    if (args.to === "done") {
      const reason = String(args.reason ?? "");
      if (isDecision(card)) {
        if (!DECIDED_RE.test(reason) && !MERGE_RE.test(reason)) throw new Error("A decision card closes with its answer: pass reason as in decided: <answer>.");
      } else if (!MERGE_RE.test(reason)) {
        throw new Error("Done needs an observed merge: pass reason as in merge <revision>.");
      }
    }
    card.column = args.to;
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, event: `moved to ${args.to}${args.reason ? `: ${args.reason}` : ""}` });
    return card;
  },

  comment(store, args, { agent, now }) {
    const { card } = requireCard(store, args);
    card.updatedAt = now;
    card.history.push({ at: now, by: agent, event: `note: ${args.text}` });
    return card;
  },

  create(store, args, who) {
    control("create", who);
    const { agent, now } = who;
    const { key } = boardOf(store, args.board);
    const target = store.boards[key] ?? (store.boards[key ?? "main"] = { id: key ?? "main", name: key ?? "main", cards: {}, seq: 0 });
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
      history: [{ at: now, by: agent, event: "created" }],
    };
    return { card: target.cards[id], duplicate: false };
  },
};

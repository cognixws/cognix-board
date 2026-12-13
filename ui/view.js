// What a card says (Board 0.16.0, docs/ux-study/proposal.md D2–D9), as pure
// functions of the store's answer. board.js draws them; view.test.mjs checks
// them in Node. A classic script on purpose: the page loads it before
// board.js and finds it as window.BoardView, a test imports it for the
// globalThis.BoardView it sets.
(function (g) {
"use strict";
const MIN = 60e3, HOUR = 36e5, DAY = 864e5, WEEK = 7 * DAY;

function rel(ms) { return ms < MIN ? "now" : ms < HOUR ? Math.round(ms / MIN) + " min" : ms < DAY ? Math.round(ms / HOUR) + " h" : Math.round(ms / DAY) + " d"; }
const since = (t, now) => rel(Math.max(0, now - Date.parse(t)));
const ago = (t, now) => { const r = since(t, now); return r === "now" ? "just now" : r + " ago"; };
const history = (c) => c.history || [];
const labels = (c) => c.labels || [];
const linksOf = (c) => (Array.isArray(c.links) ? c.links : []);
const leaseOK = (c, now) => !!c.assignee && Date.parse(c.assignee.leaseUntil) > now;
const isDecision = (c) => labels(c).includes("decision");
const isClosed = (c) => !!(c && c.closed);
const dispatchPending = (c) => c.column === "ready" && history(c).some((h) => String(h.event).startsWith("dispatch: filed"));
const linkedRef = (c) => { const l = linksOf(c).filter((x) => x.kind === "agent").at(-1); return l ? l.ref : null; };
const liveNote = (c) => { const n = [...history(c)].reverse().find((h) => String(h.event).startsWith("note: ")); return n ? n.event.slice(6) : null; };

// One state language, the app sidebar's (D3, D4). Each state has a shape
// (icon) and a word; k is the colour family: run (accent spinner), ask
// (amber pill: waits for the person), quiet and stop (grey), block (red
// word), none (no agent), held (an agent the page cannot see right now).
// group is the attention order in Doing (D5).
const GROUPS = ["Needs you", "No agent", "Working", "Idle or stopped", "State unknown"];
const S = {
  expired: (time) => ({ k: "ask", icon: "hour", word: "Claim expired", time, group: 0 }),
  asking: () => ({ k: "ask", icon: "ask", word: "Asking you", group: 0 }),
  working: (time) => ({ k: "run", icon: "", word: "Working", time, group: 2 }),
  idle: () => ({ k: "quiet", icon: "pause", word: "Idle", group: 3 }),
  stopped: () => ({ k: "stop", icon: "stop", word: "Stopped", group: 3 }),
  removed: () => ({ k: "stop", icon: "stop", word: "Agent removed", group: 3 }),
  claimed: () => ({ k: "held", icon: "user", word: "Claimed", group: 4 }),
  linked: () => ({ k: "held", icon: "user", word: "Linked", group: 4 }),
  none: () => ({ k: "none", icon: "noagent", word: "No agent", group: 1 }),
  review: (time) => ({ k: "ask", icon: "eye", word: "Your review", time }),
  decide: (time) => ({ k: "ask", icon: "split", word: "Decide", time }),
  ok: (time) => ({ k: "ask", icon: "ok", word: "Your OK", time }),
  blocked: (by) => ({ k: "block", icon: "ban", word: by ? "Blocked by" : "Blocked", time: by || "", code: !!by }),
};

// An agent's live state in those words, or null when the page cannot know
// it (the host away, or an id it does not list).
function liveState(a, failed) {
  if (!a || !a.known || failed) return null;
  if (a.state === "needs-you") return S.asking();
  if (a.state === "working" || a.state === "compacting") return S.working();
  if (!a.running) return S.stopped();
  return S.idle();
}

// ctx: { now, failed, hostKnows (the host answered the agents join),
//        agent(id) → { known, state, running }, byId(id) → card, label(card) }
function stateOf(c, ctx) {
  const now = ctx.now;
  if (c.column === "doing" && c.assignee) {
    if (!leaseOK(c, now)) return S.expired(ago(c.assignee.leaseUntil, now));
    const a = ctx.agent(c.assignee.agent);
    if (!ctx.failed && ctx.hostKnows && !a.known) return S.removed();
    if (ctx.failed || !a.known) return S.claimed();
    const s = liveState(a, false);
    if (s.word === "Working") s.time = since(c.assignee.since, now);
    return s;
  }
  if (c.column === "doing") {
    const ref = linkedRef(c);
    if (!ref) return S.none();
    const a = ctx.agent(ref);
    if (!ctx.failed && ctx.hostKnows && !a.known) return S.removed();
    return liveState(a, ctx.failed) || S.linked();
  }
  if (c.column === "review") return S.review(since(c.updatedAt, now));
  if (c.column === "blocked") {
    if (isDecision(c)) return S.decide(since(c.updatedAt, now));
    const b = (c.blockedBy || [])[0], bc = b ? ctx.byId(b) : null;
    return S.blocked(b ? (bc ? ctx.label(bc) : b) : "");
  }
  if (dispatchPending(c)) return S.ok(since(c.updatedAt, now));
  return null;
}

// The agent's latest note shows on the card only while it works; a blocked
// card says what it waits for (D7).
function cardNote(c, s, ctx) {
  if (!s) return null;
  if (c.column === "doing" && s.k === "run") return liveNote(c);
  if (c.column === "blocked" && s.k === "block") {
    const n = liveNote(c);
    if (n) return n;
    const b = (c.blockedBy || [])[0], bc = b ? ctx.byId(b) : null;
    return bc ? "Waits for: " + bc.title : null;
  }
  return null;
}

// Doing sorted by attention (D5): what needs the person, then the cards no
// agent has (one group, one action), then work under way, then the quiet.
// Within a group, priority then id, as in every lane.
const prank = { high: 0, medium: 1, low: 2 };
const byPriority = (a, b) => (prank[a.priority] ?? 1) - (prank[b.priority] ?? 1) || String(a.id).localeCompare(String(b.id));
function attention(list, ctx) {
  const by = new Map();
  for (const c of list) { const s = stateOf(c, ctx), gi = s ? s.group ?? 3 : 3; if (!by.has(gi)) by.set(gi, []); by.get(gi).push(c); }
  return [...by.keys()].sort((x, y) => x - y).map((gi) => ({ group: gi, name: GROUPS[gi], cards: by.get(gi).sort(byPriority) }));
}

// The WIP limit counts agents, not cards (D2): the Doing cards an agent
// holds now, which is what rules.mjs counts when it refuses a claim. When
// one agent holds two, the words say cards, so the number stays true.
function wip(cards, limit, now) {
  const held = cards.filter((c) => c.column === "doing" && leaseOK(c, now));
  const n = held.length, agents = new Set(held.map((c) => c.assignee.agent)).size;
  return {
    n, limit, over: n > limit,
    text: agents === n ? `${n} ${n === 1 ? "agent" : "agents"} · limit ${limit}` : `${n} cards held · limit ${limit}`,
    title: n > limit ? `Over the limit: agents stop claiming cards at ${limit}.` : `Agents stop claiming cards at ${limit}. A card with no agent does not count.`,
  };
}

// Priority (D6): chevrons up for High in text colour, one down for Low in
// muted colour, nothing for Medium.
function priority(p) {
  if (p === "high") return { icon: "up", cls: "", label: "High priority" };
  if (p === "low") return { icon: "down", cls: "is-low", label: "Low priority" };
  return null;
}

// An empty lane keeps its place and says one line (D9), never a "0".
const EMPTY = {
  backlog: "Nothing waiting. New cards land here.",
  ready: "Nothing ready to start.",
  doing: "No work in flight.",
  review: "Cards land here when an agent finishes.",
  blocked: "Nothing is blocked.",
  done: "Nothing finished yet.",
};
const emptyLine = (stage) => EMPTY[stage] || "Nothing here right now.";

// Needs you shows three rows at most until the person asks for all (D8).
const NEEDS_ROWS = 3;
function needsCap(rows, all) {
  const more = rows.length > NEEDS_ROWS ? rows.length : 0;
  return { rows: all || !more ? rows : rows.slice(0, NEEDS_ROWS), more, all: !!all && !!more };
}

const STAGE_EVENT = (x) => {
  if (!x) return false;
  const e = String(x.event || "");
  return Boolean(x.to || e.startsWith("moved to ") || e === "released to ready" || e.startsWith("claimed for ") || e === "closed upstream" || e === "reopened upstream");
};

// Replayable local reason from the card's latest stage transition into Done,
// or null when the latest transition has none (such as GitHub's "closed upstream").
function doneReason(c) {
  if (!c) return null;
  const h = [...history(c)].reverse().find(STAGE_EVENT);
  if (!h) return c.closed && c.closed.reason ? "closed: " + c.closed.reason : null;
  const e = String(h.event || "");
  if (e === "closed upstream") return null;
  if (typeof h.reason === "string" && h.reason && (h.to === "done" || e.startsWith("moved to done:"))) return h.reason;
  return e.startsWith("moved to done: ") ? e.slice(15) : null;
}

// When a card reached Done: its close timestamp, its latest transition into
// Done (or GitHub's close), else its last change.
function doneAt(c) {
  if (c && c.closed && c.closed.at) return Date.parse(c.closed.at) || 0;
  const h = [...history(c)].reverse().find(STAGE_EVENT);
  const doneEv = h && (h.to === "done" || String(h.event || "").startsWith("moved to done") || h.event === "closed upstream") ? h : null;
  return Date.parse((doneEv && doneEv.at) || c.updatedAt) || 0;
}
function doneCount(list) {
  const total = list.length, closed = list.filter(isClosed).length, delivered = total - closed;
  if (!total) return "";
  if (!closed) return String(delivered);
  return delivered ? `${delivered} · ${closed} closed` : `${closed} closed`;
}
// Done is a narrow track (D1): the most recent rows and how many delivered this week.
// Closed cards sit in the Done column with their own badge, never counted as delivered.
const DONE_ROWS = 6;
function doneTrack(list, now, all) {
  const sorted = [...list].sort((a, b) => doneAt(b) - doneAt(a) || String(a.id).localeCompare(String(b.id)));
  const delivered = sorted.filter((c) => !isClosed(c));
  return {
    rows: all ? sorted : sorted.slice(0, DONE_ROWS),
    total: sorted.length,
    delivered: delivered.length,
    week: delivered.filter((c) => now - doneAt(c) < WEEK).length,
  };
}

const MERGE_RE = /^merge\s+\S+/, CLOSED_RE = /^closed:\s*\S+/i;

function askCopy(kind, cardLabel, personalName) {
  if (kind === "decide") return ["What did you decide?", "The answer closes the card and stays in its history.", "Your answer", "Save decision", "Decision"];
  if (kind === "done") return [`What finished ${cardLabel}?`, `${personalName || "Personal"} has no repository, so no merge closes this card. Say what finished it; it stays in the card's history.`, "Paid the invoice", "Mark done", "What finished it"];
  if (kind === "artifact") return [`What finished ${cardLabel}?`, "Say what finished its linked artifact, write merge <commit>, or closed: <why> to close without delivering.", "Published the audit", "Mark done", "What finished it"];
  if (kind === "close") return [`Close ${cardLabel}`, "Write merge <commit> if code landed, or closed: <why> to close without delivering.", "closed: superseded by another card", "Close card", "Close reason"];
  return ["Which merge shipped it?", "Write merge and the commit that delivered the card, like merge a1b2c3d.", "merge a1b2c3d", "Mark merged", "Merge reference"];
}

function parseAsk(kind, raw, hasBranch) {
  const v = String(raw ?? "").trim();
  if (kind === "merge") {
    return MERGE_RE.test(v) ? { reason: v } : { error: "Add the commit after merge." };
  }
  if (/^closed\s*:/i.test(v)) {
    if (hasBranch) return { error: "Remove the branch link before closing without delivering." };
    if (!CLOSED_RE.test(v)) return { error: "Add why after closed:." };
    return { reason: v.replace(/^closed\s*:/i, "closed:") };
  }
  if (kind === "close") {
    return MERGE_RE.test(v) ? { reason: v } : { error: "Write merge <commit> or closed: <why>." };
  }
  if (kind === "artifact") {
    if (/^merge(?:\s|$)/.test(v)) {
      return MERGE_RE.test(v) ? { reason: v } : { error: "Add the commit after merge." };
    }
    const said = v.replace(/^done:\s*/i, "").trim();
    return said ? { reason: "done: " + said } : { error: "Say what finished it first." };
  }
  if (kind === "decide") {
    const said = v.replace(/^decided:\s*/i, "").trim();
    return said ? { reason: "decided: " + said } : { error: "Write the answer first." };
  }
  const said = v.replace(/^done:\s*/i, "").trim();
  return said ? { reason: "done: " + said } : { error: "Say what finished it first." };
}

function optimisticMove(card, to, reason, _fromDoneReason, nowIso) {
  const from = card.column, wasClosed = card.closed;
  const undoReason = from === "done" ? doneReason(card) : undefined;
  card.column = to;
  if (to === "done" && CLOSED_RE.test(String(reason || ""))) {
    card.closed = { reason: String(reason).replace(/^closed:\s*/i, "").trim(), by: "owner (page)", at: nowIso };
  } else {
    delete card.closed;
  }
  const undo = from !== "done" || undoReason
    ? { id: card.id, to: from, reason: undoReason, ...(from === "done" && wasClosed ? { closed: wasClosed } : {}) }
    : null;
  return {
    undo,
    rollback() {
      card.column = from;
      if (wasClosed) card.closed = wasClosed;
      else delete card.closed;
    },
  };
}

function optimisticUndo(card, u) {
  const from = card.column, wasClosed = card.closed;
  card.column = u.to;
  if (u.to === "done" && u.closed) card.closed = u.closed;
  else if (u.to === "done" && CLOSED_RE.test(String(u.reason || ""))) card.closed = { reason: String(u.reason).replace(/^closed:\s*/i, "").trim(), by: "owner (page)", at: new Date().toISOString() };
  else delete card.closed;
  return {
    rollback() {
      card.column = from;
      if (wasClosed) card.closed = wasClosed;
      else delete card.closed;
    },
  };
}

g.BoardView = { rel, since, ago, leaseOK, isDecision, isClosed, dispatchPending, liveNote, linkedRef, liveState, stateOf, cardNote, attention, byPriority, wip, priority, emptyLine, needsCap, doneReason, doneAt, doneCount, doneTrack, askCopy, parseAsk, optimisticMove, optimisticUndo, GROUPS, NEEDS_ROWS, DONE_ROWS };
})(typeof window !== "undefined" ? window : globalThis);

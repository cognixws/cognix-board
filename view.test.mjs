// The Board page's words and order (0.16.0, docs/ux-study/proposal.md
// D2–D9), from ui/view.js. One test per row:
//
//   card                                        host answers                outcome
//   Doing, claim past its lease                 —                           Claim expired (amber), Needs you group
//   Doing, holder working                       working                     Working, spinner, for how long
//   Doing, holder needs you                     needs-you                   Asking you (amber)
//   Doing, holder running, idle                 ready                       Idle (pause), not Answered
//   Doing, holder not running                   stopped                     Stopped (square), not Not running
//   Doing, holder unknown to the host           agents listed               Agent removed
//   Doing, holder, host away                    —                           Claimed (no live word)
//   Doing, agent link only                      working / ready             Working / Idle, as a holder would
//   Doing, nothing                              —                           No agent (dashed person)
//   Review                                      —                           Your review (amber), not Ready for review
//   Blocked, decision label                     —                           Decide (amber)
//   Blocked by a card                           —                           Blocked by <its id> (red), note says what it waits for
//   Ready, dispatch filed                       —                           Your OK (amber)
//   Backlog / Ready / Done                      —                           no state row
//   Doing, mixed                                —                           Needs you, No agent, Working, Idle or stopped; priority inside
//   WIP: 3 claims, limit 2                      —                           "3 agents · limit 2", over
//   WIP: unclaimed cards in Doing               —                           not counted
//   WIP: one agent, two claims                  —                           "2 cards held", never "2 agents"
//   priority high / medium / low                —                           ⇈ / nothing / ⌄ muted
//   empty lanes                                 —                           one line each, never "0"
//   Needs you, 5 rows                           —                           3 shown, "Show all 5"; all on request
//   Done, 10 rows                               —                           6 most recent, this week's count
import { test } from "node:test";
import assert from "node:assert/strict";
import "./ui/view.js";

const V = globalThis.BoardView;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const iso = (ms) => new Date(NOW + ms).toISOString();
const MIN = 60e3, HOUR = 36e5, DAY = 864e5;

const AGENTS = {
  w: { name: "worker", state: "working", running: true },
  n: { name: "asker", state: "needs-you", running: true },
  i: { name: "idler", state: "ready", running: true },
  s: { name: "gone-quiet", state: "stopped", running: false },
};
function ctx(extra = {}) {
  const cards = extra.cards || {};
  return {
    now: NOW, failed: false, hostKnows: true,
    agent: (id) => (AGENTS[id] ? { known: true, ...AGENTS[id] } : { known: false, name: id }),
    byId: (id) => cards[id], label: (c) => c.id, ...extra,
  };
}
const card = (id, column, extra = {}) => ({ id, column, title: "card " + id, priority: "medium", labels: [], history: [], links: [], updatedAt: iso(-25 * MIN), ...extra });
const held = (agent, leftMs = 20 * MIN) => ({ assignee: { agent, since: iso(-42 * MIN), leaseUntil: iso(leftMs) } });
const linked = (ref) => ({ links: [{ kind: "agent", ref }] });

test("a claim past its lease is Claim expired, amber, first in Doing", () => {
  const s = V.stateOf(card("c1", "doing", held("w", -35 * MIN)), ctx());
  assert.deepEqual([s.k, s.icon, s.word, s.time, s.group], ["ask", "hour", "Claim expired", "35 min ago", 0]);
});

test("a working holder is Working with the spinner and how long", () => {
  const s = V.stateOf(card("c1", "doing", held("w")), ctx());
  assert.deepEqual([s.k, s.icon, s.word, s.time, s.group], ["run", "", "Working", "42 min", 2]);
});

test("a holder that needs the person is Asking you, amber", () => {
  const s = V.stateOf(card("c1", "doing", held("n")), ctx());
  assert.deepEqual([s.k, s.icon, s.word, s.group], ["ask", "ask", "Asking you", 0]);
});

test("one vocabulary: Idle and Stopped, never Answered or Not running", () => {
  const idle = V.stateOf(card("c1", "doing", held("i")), ctx());
  const stopped = V.stateOf(card("c2", "doing", held("s")), ctx());
  assert.deepEqual([idle.k, idle.icon, idle.word], ["quiet", "pause", "Idle"]);
  assert.deepEqual([stopped.k, stopped.icon, stopped.word], ["stop", "stop", "Stopped"]);
  // The same agent linked (not holding) reads the same words.
  assert.equal(V.stateOf(card("c3", "doing", linked("i")), ctx()).word, "Idle");
  assert.equal(V.stateOf(card("c4", "doing", linked("s")), ctx()).word, "Stopped");
  for (const a of Object.values(AGENTS)) {
    const w = V.liveState({ known: true, ...a }, false).word;
    assert.ok(!["Answered", "Not running", "Needs you"].includes(w), w);
  }
});

test("a holder the host does not list was removed; with the host away it is only Claimed", () => {
  assert.equal(V.stateOf(card("c1", "doing", held("zz")), ctx()).word, "Agent removed");
  const away = V.stateOf(card("c1", "doing", held("w")), ctx({ failed: true }));
  assert.deepEqual([away.word, away.group], ["Claimed", 4]);
  assert.equal(V.stateOf(card("c1", "doing", held("zz")), ctx({ hostKnows: false })).word, "Claimed");
});

test("an agent link alone shows that agent's live state", () => {
  const s = V.stateOf(card("c1", "doing", linked("w")), ctx());
  assert.deepEqual([s.k, s.word, s.group], ["run", "Working", 2]);
  // The last agent link wins, as on the drawer.
  assert.equal(V.stateOf(card("c2", "doing", { links: [{ kind: "agent", ref: "w" }, { kind: "agent", ref: "n" }] }), ctx()).word, "Asking you");
  // Linked but the page cannot see the agent: it says linked, never No agent.
  assert.equal(V.stateOf(card("c3", "doing", linked("w")), ctx({ failed: true })).word, "Linked");
  // A linked agent the host no longer lists reads as a removed holder does.
  assert.equal(V.stateOf(card("c4", "doing", linked("zz")), ctx()).word, "Agent removed");
});

test("Doing with no holder and no agent link is No agent", () => {
  const s = V.stateOf(card("c1", "doing", { links: [{ kind: "branch", ref: "b" }] }), ctx());
  assert.deepEqual([s.k, s.icon, s.word, s.group], ["none", "noagent", "No agent", 1]);
});

test("waiting on the person: Your review, Decide, Your OK, all amber", () => {
  const r = V.stateOf(card("c1", "review"), ctx());
  const d = V.stateOf(card("c2", "blocked", { labels: ["board", "decision"] }), ctx());
  const ok = V.stateOf(card("c3", "ready", { history: [{ at: iso(-5 * MIN), event: "dispatch: filed i-1" }] }), ctx());
  assert.deepEqual([r.k, r.icon, r.word, r.time], ["ask", "eye", "Your review", "25 min"]);
  assert.deepEqual([d.k, d.icon, d.word], ["ask", "split", "Decide"]);
  assert.deepEqual([ok.k, ok.icon, ok.word], ["ask", "ok", "Your OK"]);
});

test("blocked by a card: red word, the blocker's id, and what it waits for", () => {
  const cards = { c9: card("c9", "doing", { title: "Merge event door" }) };
  const c = card("c1", "blocked", { blockedBy: ["c9"] });
  const s = V.stateOf(c, ctx({ cards }));
  assert.deepEqual([s.k, s.icon, s.word, s.time, s.code], ["block", "ban", "Blocked by", "c9", true]);
  assert.equal(V.cardNote(c, s, ctx({ cards })), "Waits for: Merge event door");
  assert.equal(V.stateOf(card("c2", "blocked"), ctx()).word, "Blocked");
});

test("a quiet stage has no state row; the note shows only while an agent works", () => {
  for (const col of ["backlog", "ready", "done"]) assert.equal(V.stateOf(card("c1", col), ctx()), null, col);
  const note = { history: [{ at: iso(-9 * MIN), event: "note: 31 of 44 strings done" }] };
  const working = card("c1", "doing", { ...held("w"), ...note }), idle = card("c2", "doing", { ...held("i"), ...note });
  assert.equal(V.cardNote(working, V.stateOf(working, ctx()), ctx()), "31 of 44 strings done");
  assert.equal(V.cardNote(idle, V.stateOf(idle, ctx()), ctx()), null);
});

test("Doing sorts by attention: Needs you, No agent, Working, Idle or stopped; priority inside", () => {
  const list = [
    card("c1", "doing", held("i")),
    card("c2", "doing", { ...held("w"), priority: "low" }),
    card("c3", "doing"),
    card("c4", "doing", held("w")),
    card("c5", "doing", held("n")),
    card("c6", "doing", { priority: "high" }),
    card("c7", "doing", held("w", -1)),
    card("c8", "doing", { ...held("w"), priority: "high" }),
  ];
  const groups = V.attention(list, ctx());
  assert.deepEqual(groups.map((g) => g.name), ["Needs you", "No agent", "Working", "Idle or stopped"]);
  assert.deepEqual(groups.map((g) => g.cards.map((c) => c.id)), [["c5", "c7"], ["c6", "c3"], ["c8", "c4", "c2"], ["c1"]]);
});

test("WIP counts agents holding Doing cards against the limit", () => {
  const cards = [card("c1", "doing", held("w")), card("c2", "doing", held("n")), card("c3", "doing", held("i")), card("c4", "doing"), card("c5", "doing", held("s", -MIN)), card("c6", "review", held("w"))];
  const w = V.wip(cards, 2, NOW);
  assert.deepEqual([w.n, w.text, w.over], [3, "3 agents · limit 2", true]);
  assert.match(w.title, /stop claiming cards at 2/);
});

test("WIP within the limit, and unclaimed cards in Doing do not count", () => {
  const w = V.wip([card("c1", "doing", held("w")), card("c2", "doing"), card("c3", "doing"), card("c4", "doing", linked("i"))], 2, NOW);
  assert.deepEqual([w.n, w.text, w.over], [1, "1 agent · limit 2", false]);
});

test("WIP says cards when one agent holds two, so the number stays true", () => {
  const w = V.wip([card("c1", "doing", held("w")), card("c2", "doing", held("w"))], 2, NOW);
  assert.deepEqual([w.n, w.text, w.over], [2, "2 cards held · limit 2", false]);
});

test("priority: chevrons up for High, one down muted for Low, nothing for Medium", () => {
  assert.deepEqual(V.priority("high"), { icon: "up", cls: "", label: "High priority" });
  assert.deepEqual(V.priority("low"), { icon: "down", cls: "is-low", label: "Low priority" });
  assert.equal(V.priority("medium"), null);
  assert.equal(V.priority(undefined), null);
});

test("every empty lane says one line, never a 0", () => {
  const lines = ["backlog", "ready", "doing", "review", "blocked", "done"].map(V.emptyLine);
  assert.equal(new Set(lines).size, 6);
  for (const l of lines) { assert.ok(l.length > 0 && l.length <= 60, l); assert.doesNotMatch(l, /\b0\b/); }
  assert.equal(V.emptyLine("review"), "Cards land here when an agent finishes.");
});

test("Needs you shows three rows, then Show all N", () => {
  const rows = [1, 2, 3, 4, 5];
  assert.deepEqual(V.needsCap(rows, false), { rows: [1, 2, 3], more: 5, all: false });
  assert.deepEqual(V.needsCap(rows, true), { rows, more: 5, all: true });
  assert.deepEqual(V.needsCap([1, 2, 3], false), { rows: [1, 2, 3], more: 0, all: false });
});

test("Done shows the six most recent and counts this week", () => {
  const list = Array.from({ length: 10 }, (_, i) => card("d" + i, "done", { updatedAt: iso(-(i + 1) * DAY), history: [{ at: iso(-(i + 1) * 20 * HOUR), event: "moved to done: merge abc1234" }] }));
  const d = V.doneTrack(list, NOW);
  assert.deepEqual(d.rows.map((c) => c.id), ["d0", "d1", "d2", "d3", "d4", "d5"]);
  assert.equal(d.total, 10);
  // 20 h apart: d0..d7 moved to Done within 7 days (8 × 20 h = 160 h < 168 h).
  assert.equal(d.week, 8);
  assert.equal(V.doneTrack(list, NOW, true).rows.length, 10);
});

test("Closed cards show in Done rows by close time but never count as delivered or done this week", () => {
  const list = [
    card("d1", "done", { history: [{ at: iso(-2 * HOUR), event: "moved to done: merge abc1234" }] }),
    card("c1", "done", { closed: { reason: "abandoned", by: "lead", at: iso(-1 * HOUR) }, history: [{ at: iso(-1 * HOUR), event: "moved to done: closed: abandoned" }] }),
    card("c2", "done", { closed: { reason: "split", by: "lead", at: iso(-30 * MIN) }, history: [{ at: iso(-30 * MIN), event: "moved to done: closed: split" }] }),
    card("d2", "done", { history: [{ at: iso(-10 * DAY), event: "moved to done: done: published audit" }] }),
  ];
  assert.equal(V.isClosed(list[0]), false);
  assert.equal(V.isClosed(list[1]), true);
  const d = V.doneTrack(list, NOW);
  assert.deepEqual(d.rows.map((c) => c.id), ["c2", "c1", "d1", "d2"]);
  assert.equal(d.total, 4);
  assert.equal(d.delivered, 2);
  assert.equal(d.week, 1, "only d1 was delivered this week; c1 and c2 are closed");
  assert.equal(V.doneCount(list), "2 · 2 closed");
  assert.equal(V.doneCount([list[0], list[3]]), "2");
  assert.equal(V.doneCount([list[1], list[2]]), "2 closed", "never says 0 or counts closed cards as Done");
  assert.equal(V.doneCount([]), "");
});

test("Done prompt copy keeps literal <why>/<commit>, validates closed: before fallback, and preserves Personal/decision free text", async () => {
  const { readFileSync } = await import("node:fs");
  const boardJs = readFileSync(new URL("./ui/board.js", import.meta.url), "utf8");
  assert.match(boardJs, /<p>\$\{esc\(copy\[1\]\)\}<\/p>/, "popover help text escapes angle brackets so <why> and <commit> render as text");

  // Prompt specs carry literal <why> / <commit>.
  assert.match(V.askCopy("artifact", "001", "Personal")[1], /closed: <why>/);
  assert.match(V.askCopy("close", "001", "Personal")[1], /merge <commit>.*closed: <why>/);

  // Empty closed: is rejected on every prompt, never translated into done: closed: or decided: closed:.
  for (const kind of ["artifact", "decide", "done", "close"]) {
    const res = V.parseAsk(kind, "closed:", false);
    assert.ok(res.error, `${kind} empty closed:`);
    assert.equal(res.reason, undefined);
  }
  assert.ok(V.parseAsk("artifact", "   CLOSED:   ", false).error);

  // Branch-linked decision (or Personal card with branch) rejects closed: rather than wrapping into decided:/done:.
  const branchDecision = V.parseAsk("decide", "closed: superseded", true);
  assert.ok(branchDecision.error);
  assert.equal(branchDecision.reason, undefined);

  // Valid closed: <why> passes through on branchless cards.
  assert.equal(V.parseAsk("artifact", "closed: duplicates", false).reason, "closed: duplicates");
  assert.equal(V.parseAsk("close", "closed: obsolete", false).reason, "closed: obsolete");
  assert.equal(V.parseAsk("decide", "closed: moot", false).reason, "closed: moot");
  assert.equal(V.parseAsk("done", "closed: cancelled", false).reason, "closed: cancelled");

  // Personal and decision prompts preserve prior free-text wrapping even when text starts with "merge ".
  assert.equal(V.parseAsk("done", "merge abc1234", false).reason, "done: merge abc1234");
  assert.equal(V.parseAsk("done", "merge alternatives", false).reason, "done: merge alternatives");
  assert.equal(V.parseAsk("decide", "merge abc1234", false).reason, "decided: merge abc1234");
  assert.equal(V.parseAsk("decide", "merge alternatives", false).reason, "decided: merge alternatives");
  // Repository artifact cards keep explicit merge <rev> as a merge closure while wrapping artifact outcomes in done:.
  assert.equal(V.parseAsk("artifact", "merge abc1234", false).reason, "merge abc1234");
  assert.equal(V.parseAsk("artifact", "Published the audit", false).reason, "done: Published the audit");
});

test("optimistic move and Undo preserve closed metadata while pending and roll back on refusal", () => {
  const closedMeta = { reason: "duplicate", by: "lead", at: iso(-10 * MIN) };
  const c = card("001", "done", { closed: closedMeta, history: [{ at: iso(-10 * MIN), event: "moved to done: closed: duplicate" }] });

  // Moving closed card to ready captures closed metadata in undo token and clears closed optimistically.
  const step1 = V.optimisticMove(c, "ready", undefined, "closed: duplicate", iso(0));
  assert.equal(c.column, "ready");
  assert.equal(c.closed, undefined);
  assert.deepEqual(step1.undo, { id: "001", to: "done", reason: "closed: duplicate", closed: closedMeta });

  // Optimistic Undo back to done restores closed metadata immediately (0 delivered while pending), and rolls back to ready on refusal.
  const undoTx = V.optimisticUndo(c, step1.undo);
  assert.equal(c.column, "done");
  assert.deepEqual(c.closed, closedMeta);
  assert.equal(V.doneTrack([c], NOW).delivered, 0, "pending Undo of closed card never counts as delivered");
  assert.equal(V.doneCount([c]), "1 closed");

  undoTx.rollback();
  assert.equal(c.column, "ready");
  assert.equal(c.closed, undefined);

  // A GitHub card that was locally closed earlier, reopened upstream, and then closed upstream has no replayable local Undo reason.
  const ghCard = card("002", "done", {
    source: "github:o/r#1",
    history: [
      { kind: "moved", to: "done", reason: "closed: duplicate", event: "moved to done: closed: duplicate", at: iso(-3 * HOUR) },
      { kind: "upstream", event: "reopened upstream", at: iso(-2 * HOUR) },
      { kind: "upstream", event: "closed upstream", at: iso(-1 * HOUR) },
    ],
  });
  assert.equal(V.doneReason(ghCard), null);
  const ghStep = V.optimisticMove(ghCard, "ready", undefined, "closed: duplicate", iso(0));
  assert.equal(ghCard.column, "ready");
  assert.equal(ghStep.undo, null, "upstream-closed card offers no Undo and never resurrects stale local closed: reason");
});

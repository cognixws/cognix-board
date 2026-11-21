// Links on a card (0.11.0, plan board-cards C1). One test per row of the
// decision table in docs/plans/board-cards.md ("C1 as built"):
//
//   caller                 board's list  what                          outcome
//   any agent              empty         add a readable artifact       linked, the artifact's own title, kind "link"
//   an agent off the list  not empty     add                           linked: a link is a note, not a move
//   any                    any           an artifact the Board cannot  refused, store untouched
//                                        read (missing, or a workspace
//                                        the Board is off in)
//   any                    any           an archived artifact          refused
//   any                    any           host away (process)           refused "could not check", untouched
//   any                    any           a done card                   linked
//   any                    any           the same kind and ref again   one link, title refreshed
//   any                    any           a ref that is not its kind    refused
//   any                    any           a 51st link                   refused
//   the agent that added   not empty     remove                        removed
//   another agent off it   not empty     remove                        refused, untouched
//   a controller           not empty     remove                        removed
//   any agent              empty         remove                        removed
//   the person (page)      not empty     remove                        removed
//   any                    any           remove a link that is not     refused
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { load, save, LINKS_MAX } from "./rules.mjs";
import { closeAll } from "./store.mjs";
import { runTool } from "./tools.mjs";
import { createHandler } from "./process.mjs";

const made = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "board-links-")); made.push(dir); return dir; };
after(() => { closeAll(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const NOW = "2026-11-20T12:00:00.000Z";
const WS = "ws-picode";
const BOSS = "admin-1", HAND = "worker-1", OTHER = "worker-2";

function seeded(controllers = []) {
  const dir = tmp();
  const card = (id, column) => ({ id, title: `card ${id}`, body: "", source: null, labels: [], priority: "medium", column, assignee: null, blockedBy: [], updatedAt: NOW, history: [] });
  save(dir, {
    boards: { [WS]: { id: WS, name: "PiCode", workspace: WS, seq: 2, settings: { github_repo: "", controllers, wip_limit: 2, dispatch_template: "" }, cards: { "001": card("001", "doing"), "002": card("002", "done") } } },
    settingsMoved: { at: NOW, from: "install", copied: [] },
  });
  return dir;
}
const REPORT = { title: "Visual review, desktop and phone", archived: false };
function link(dir, args, agent, found = REPORT) {
  const store = load(dir);
  const req = { protocol: "picode-tools/1", capability: "board", tool: "link", arguments: args, context: { dataDir: dir, agent, workspace: WS } };
  const { result, write } = runTool(store, req, undefined, found);
  if (write) save(dir, store);
  return { text: result.content[0].text, refused: !!result.isError, card: result.structuredContent?.card };
}
const cardOf = (dir, id = "001") => load(dir).boards[WS].cards[id];
const snap = (dir) => JSON.stringify(load(dir));

test("row: any agent links a readable artifact; it keeps the artifact's own title and the activity says link", () => {
  const dir = seeded();
  const r = link(dir, { card: "001", kind: "artifact", ref: "visual-review-1a2b", title: "ignored" }, HAND);
  assert.equal(r.refused, false, r.text);
  assert.equal(r.text, "Linked to 001; it has 1 link.");
  const c = cardOf(dir);
  assert.deepEqual(c.links.map(({ kind, ref, title, by }) => ({ kind, ref, title, by })), [{ kind: "artifact", ref: "visual-review-1a2b", title: REPORT.title, by: HAND }]);
  assert.deepEqual([c.history.at(-1).kind, c.history.at(-1).event], ["link", `linked artifact: ${REPORT.title}`]);
  assert.deepEqual(r.card.links, [{ kind: "artifact", ref: "visual-review-1a2b", title: REPORT.title }]);
});

test("row: an agent off the board's list may still link, as it may write a note", () => {
  const dir = seeded([BOSS]);
  assert.equal(link(dir, { card: "001", kind: "branch", ref: "board-cards-c1" }, HAND).refused, false);
  assert.equal(cardOf(dir).links[0].title, "board-cards-c1");
});

test("row: an artifact the Board cannot read is refused and nothing changes", () => {
  const dir = seeded();
  const before = snap(dir);
  const r = link(dir, { card: "001", kind: "artifact", ref: "elsewhere-9" }, HAND, null);
  assert.equal(r.refused, true);
  assert.match(r.text, /no artifact elsewhere-9 the Board can read/);
  assert.equal(snap(dir), before);
});

test("row: an archived artifact is refused", () => {
  const dir = seeded();
  const r = link(dir, { card: "001", kind: "artifact", ref: "old-1" }, HAND, { title: "Old", archived: true });
  assert.equal(r.refused, true);
  assert.match(r.text, /archived/);
});

test("row: a done card takes a link (the report that came after the merge)", () => {
  const dir = seeded();
  assert.equal(link(dir, { card: "002", kind: "merge", ref: "621950FBB" }, HAND).refused, false);
  assert.equal(cardOf(dir, "002").links[0].ref, "621950fbb");
  assert.equal(link(dir, { card: "002", kind: "merge", ref: "621950fbb0c4d2e1a9b7" }, HAND).card.links[1].title, "621950fbb0c4");
});

test("row: the same kind and ref again keeps one link with the new title", () => {
  const dir = seeded();
  link(dir, { card: "001", kind: "url", ref: "https://example.com/run/1", title: "First" }, HAND);
  const r = link(dir, { card: "001", kind: "url", ref: "https://example.com/run/1", title: "CI run" }, OTHER);
  assert.equal(r.text, "Linked to 001; it has 1 link.");
  assert.deepEqual(cardOf(dir).links.map((l) => [l.title, l.by]), [["CI run", HAND]]);
});

test("row: a ref that is not its kind is refused", () => {
  const dir = seeded();
  for (const [kind, ref] of [["artifact", "a/b"], ["artifact", ""], ["branch", "a..b"], ["branch", "/x"], ["merge", "xyz"], ["merge", "abc12"], ["url", "javascript:alert(1)"], ["url", "file:///etc/passwd"], ["url", "not a url"], ["note", "x"]]) {
    const r = link(dir, { card: "001", kind, ref }, HAND);
    assert.equal(r.refused, true, `${kind} ${ref}`);
  }
  assert.equal(cardOf(dir).links, undefined);
});

test(`row: a card holds at most ${LINKS_MAX} links`, () => {
  const dir = seeded();
  const store = load(dir);
  store.boards[WS].cards["001"].links = Array.from({ length: LINKS_MAX }, (_, i) => ({ kind: "branch", ref: `b${i}`, title: `b${i}`, by: HAND, at: NOW }));
  save(dir, store);
  const r = link(dir, { card: "001", kind: "branch", ref: "one-more" }, HAND);
  assert.equal(r.refused, true);
  assert.match(r.text, /already has 50 links/);
});

test("rows: who removes a link", () => {
  const dir = seeded([BOSS]);
  link(dir, { card: "001", kind: "branch", ref: "mine" }, HAND);
  link(dir, { card: "001", kind: "branch", ref: "theirs" }, OTHER);
  link(dir, { card: "001", kind: "branch", ref: "for-boss" }, OTHER);
  // Another agent off the list may not take away what it did not add.
  const before = snap(dir);
  const no = link(dir, { card: "001", kind: "branch", ref: "mine", remove: true }, OTHER);
  assert.equal(no.refused, true);
  assert.match(no.text, /Only the agent that added this link, admin-1 or the person/);
  assert.equal(snap(dir), before);
  // The agent that added it may.
  assert.equal(link(dir, { card: "001", kind: "branch", ref: "mine", remove: true }, HAND).text, "Removed the link from 001; it has 2 links.");
  // A controller may.
  assert.equal(link(dir, { card: "001", kind: "branch", ref: "for-boss", remove: true }, BOSS).refused, false);
  assert.deepEqual(cardOf(dir).links.map((l) => l.ref), ["theirs"]);
  assert.deepEqual([cardOf(dir).history.at(-1).kind, cardOf(dir).history.at(-1).event], ["unlink", "unlinked branch: for-boss"]);
  // A link that is not there.
  assert.match(link(dir, { card: "001", kind: "branch", ref: "never", remove: true }, BOSS).text, /has no such link/);
});

test("row: on a board with no list, any agent removes a link", () => {
  const dir = seeded();
  link(dir, { card: "001", kind: "branch", ref: "x" }, HAND);
  assert.equal(link(dir, { card: "001", kind: "branch", ref: "x", remove: true }, OTHER).refused, false);
});

async function serve(t, dir, artifact) {
  const server = http.createServer(createHandler({ dataDir: dir, secret: "", toolKey: "k", onSync: async () => {}, artifact }));
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}
const call = (base, args, agent = HAND) => fetch(base + "/tool", { method: "POST", headers: { "x-board-tool-key": "k" }, body: JSON.stringify({ protocol: "picode-tools/1", capability: "board", tool: "link", arguments: args, context: { agent, workspace: WS } }) }).then((r) => r.json());

test("row: the process reads the artifact through the host before it links, and refuses when the host is away", async (t) => {
  const dir = seeded();
  const asked = [];
  const base = await serve(t, dir, async (id) => { asked.push(id); if (id === "away-1") throw new Error("down"); return id === "report-1" ? { title: "Report", archived: false } : null; });
  assert.equal((await call(base, { card: "001", kind: "artifact", ref: "report-1" })).content[0].text, "Linked to 001; it has 1 link.");
  const before = snap(dir);
  const away = await call(base, { card: "001", kind: "artifact", ref: "away-1" });
  assert.deepEqual([away.isError, /could not check artifact away-1/.test(away.content[0].text)], [true, true]);
  const missing = await call(base, { card: "001", kind: "artifact", ref: "gone-1" });
  assert.equal(missing.isError, true);
  assert.equal(snap(dir), before);
  // A branch, or removing a link, asks the host nothing.
  await call(base, { card: "001", kind: "branch", ref: "b" });
  await call(base, { card: "001", kind: "artifact", ref: "report-1", remove: true });
  assert.deepEqual(asked, ["report-1", "away-1", "gone-1"]);
});

test("row: the person removes any link from the page", async (t) => {
  const dir = seeded([BOSS]);
  link(dir, { card: "001", kind: "branch", ref: "b" }, HAND);
  const base = await serve(t, dir, async () => null);
  const r = await fetch(base + "/unlink", { method: "POST", body: JSON.stringify({ board: WS, card: "001", kind: "branch", ref: "b" }) });
  assert.equal(r.status, 200);
  assert.deepEqual(cardOf(dir).links, []);
  assert.equal(cardOf(dir).history.at(-1).by, "owner (page)");
  const bad = await fetch(base + "/unlink", { method: "POST", body: JSON.stringify({ board: WS, card: "001" }) });
  assert.equal(bad.status, 400);
});

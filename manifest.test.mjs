// The daemon refuses a manifest past its limits (picode internal/extensions:
// maxName 80, maxDescription 300 per capability, 32 tools, a tool's
// description 1000). 0.15.0 shipped a 303-character capability description
// and could not be installed; this pins the limits here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const m = JSON.parse(readFileSync(new URL("./picode-extension.json", import.meta.url)));

test("the manifest stays inside the daemon's limits", () => {
  const caps = m.agent?.capabilities || [];
  assert.ok(caps.length >= 1 && caps.length <= 16, "1–16 capabilities");
  const ids = new Set();
  for (const c of caps) {
    assert.ok(!ids.has(c.id), `duplicate capability ${c.id}`); ids.add(c.id);
    assert.ok(c.label?.trim() && c.label.length <= 80, `${c.id}: label 1–80`);
    assert.ok(c.description.length <= 300, `${c.id}: description ${c.description.length} > 300`);
    assert.ok(c.tools.length >= 1 && c.tools.length <= 32, `${c.id}: 1–32 tools`);
    for (const t of c.tools) assert.ok(t.description?.trim() && t.description.length <= 1000, `${c.id}.${t.id}: description ${t.description?.length} > 1000`);
  }
});

test("the work door needs apiVersion 28 and the two read permissions it serves", () => {
  assert.ok(m.apiVersion >= 28, "work.mjs reads GET /api/ext/v1/work (door R)");
  for (const p of ["merge:read", "agents:read"]) assert.ok(m.permissions.includes(p), p);
});


test("the shortcut (door S) needs apiVersion 29, one of its own pages and a count badge", () => {
  assert.ok(m.apiVersion >= 29, "ui.shortcuts is door S");
  const s = m.ui.shortcuts;
  assert.ok(Array.isArray(s) && s.length >= 1 && s.length <= 3, "1–3 shortcuts");
  for (const x of s) {
    assert.ok(m.ui.pages.some((p) => p.id === x.page), `${x.id}: page is one of its own`);
    assert.equal(x.badge, "count");
  }
  assert.equal(m.version, "0.25.0");
});

test("the Board workspace page keeps its Apps tile and asks for artifacts:read for thumbnails", () => {
  assert.ok(m.apiVersion >= 32, "ui.pages[].apps needs apiVersion 32");
  assert.deepEqual(m.contributes?.workspace, { title: "Board", page: "board" });
  const page = m.ui.pages.find((p) => p.id === "board");
  assert.equal(page?.apps, true, "the standalone Board tab keeps its Apps tile");
  assert.ok(m.permissions.includes("artifacts:read"), "door V needs artifacts:read");
  assert.equal(m.ui.attach, true, "door Q accepts a dropped HTML page");
});

test("move documents merge, done: for linked artifacts and Personal, and closed: without a branch", () => {
  const tools = Object.fromEntries(m.agent.capabilities.flatMap((c) => c.tools).map((t) => [t.id, t]));
  assert.match(tools.move.description, /done: <outcome>/);
  assert.match(tools.move.description, /closed: <why>/);
  assert.match(tools.move.inputSchema.properties.reason.description, /done: <outcome>/);
  assert.match(tools.move.inputSchema.properties.reason.description, /closed: <why>/);
});

test("edit takes priority, labels and blockedBy; create and link describe work-ref linking", () => {
  const tools = Object.fromEntries(m.agent.capabilities.flatMap((c) => c.tools).map((t) => [t.id, t]));
  for (const key of ["priority", "labels", "blockedBy"]) assert.ok(tools.edit.inputSchema.properties[key], `edit schema has ${key}`);
  assert.match(tools.edit.description, /priority, labels, or blockers/);
  for (const id of ["create", "link"]) assert.match(tools[id].description, /work ref/, `${id} documents work-ref linking`);
  assert.match(tools.list.description, /a ref the Board would link \(creator passes, room on the card\) is not listed/, "list states the ref hiding rule");
});

test("unlinked work nudges use the extension message permission", () => {
  assert.ok(m.permissions.includes("messages:send"));
});

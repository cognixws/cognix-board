// The Board page (v2). Vanilla on purpose: the page is one sandboxed
// document with no bundler, so the popovers and the drawer are drawn here
// and only the modal is the platform's <dialog>. It reads GET /board from the
// extension's process every 5 s and on focus, and writes through the same
// rules.mjs the agents' tools use (POST /card, /move, /comment, /release).
(async () => {
"use strict";
const MIN = 60e3, HOUR = 36e5, DAY = 864e5, POLL_MS = 5000, TICK_MS = 30000;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const MERGE_RE = /^merge\s+\S+/, DECIDED_RE = /^decided:\s*\S+/, DONE_RE = /^done:\s*\S+/i, CLOSED_RE = /^closed:\s*\S+/i;
// A merge's commit reads as git prints it short (12 characters); the full
// one stays in the card's history and its merge link.
const MERGED = /^merge\s+([0-9a-f]{7,40})$/i;
const shortRev = (r) => String(r).slice(0, 12);

const STAGES = [
  { id: "backlog", name: "Backlog" }, { id: "ready", name: "Ready" }, { id: "doing", name: "Doing" },
  { id: "review", name: "Review" }, { id: "blocked", name: "Blocked" }, { id: "done", name: "Done" },
];
const stageName = (id) => (STAGES.find((s) => s.id === id) || { name: id }).name;

// The agent CLIs PiCode launches: the name a person reads, and the letters
// that stand in where this page carries no mark of its own.
const CLIS = {
  "claude-code": ["Claude Code", "Cl"], codex: ["Codex", "Cx"], grok: ["Grok", "G"], opencode: ["OpenCode", "Oc"],
  pi: ["Pi", "π"], muse: ["Muse Code", "Mu"], agy: ["Antigravity", "Ag"], omp: ["Omp", "Om"],
};
const CLI_ALIASES = { claude: "claude-code", "muse-code": "muse", antigravity: "agy" };
const MARKS = new Set(["claude-code", "codex", "grok", "opencode", "pi"]);
const cliId = (id) => CLI_ALIASES[id] || id || "";

const I = {
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  chev: '<path d="m6 9 6 6 6-6"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  out: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  columns: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/>',
  list: '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  // Links (0.11.0): one glyph per kind of thing a card links to.
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  doc: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  branch: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
  page: '<rect width="18" height="15" x="3" y="4.5" rx="2"/><path d="M3 9h18"/><path d="M7 7h.01"/><path d="M10 7h.01"/>',
  commit: '<circle cx="12" cy="12" r="3"/><line x1="3" x2="9" y1="12" y2="12"/><line x1="15" x2="21" y1="12" y2="12"/>',
  // Checklist (0.12.0): a box with a tick, for the steps on the card's face.
  steps: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="m9 12 2 2 4-4"/>',
  // One state language (0.16.0, D3): a shape per state, shared with the
  // app sidebar's words. Working is the braille spinner, drawn in CSS.
  ask: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  eye: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
  split: '<path d="M16 3h5v5"/><path d="M8 3H3v5"/><path d="M12 22v-8.3a4 4 0 0 0-1.17-2.87L3 3"/><path d="m15 9 6-6"/>',
  hour: '<path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.17a2 2 0 0 0-.59-1.42L12 12l-4.41 4.41A2 2 0 0 0 7 17.83V22"/><path d="M7 2v4.17a2 2 0 0 0 .59 1.42L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2"/>',
  ok: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  pause: '<circle cx="12" cy="12" r="10"/><path d="M10 15V9"/><path d="M14 15V9"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor" stroke="none"/>',
  ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  noagent: '<circle cx="12" cy="8" r="5" stroke-dasharray="3 2.6"/><path d="M20 21a8 8 0 0 0-16 0" stroke-dasharray="3 2.6"/>',
  user: '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  unplug: '<path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/>',
  // Priority (D6): chevrons, never signal bars.
  up: '<path d="m17 11-5-5-5 5"/><path d="m17 18-5-5-5 5"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
};
const V = window.BoardView;
const icon = (n, cls = "") => `<svg class="bd-i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${I[n]}</svg>`;
const GH = '<svg class="bd-gh" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>';

function glyph(st) {
  const svg = (s) => `<svg class="bd-glyph" viewBox="0 0 16 16" aria-hidden="true">${s}</svg>`;
  const c = '<circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6"';
  if (st === "backlog") return svg(c + ' stroke-dasharray="1.6 2.5" stroke-linecap="round"/>');
  if (st === "ready") return svg(c + "/>");
  if (st === "doing") return svg(c + '/><path d="M8 4a4 4 0 0 1 0 8z" fill="currentColor"/>');
  if (st === "review") return svg(c + '/><path d="M8 4a4 4 0 1 1-4 4h4z" fill="currentColor"/>');
  if (st === "blocked") return svg(c + '/><path d="m3.7 3.7 8.6 8.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>');
  if (st === "closed") return svg(c + '/><path d="m5.7 5.7 4.6 4.6M10.3 5.7l-4.6 4.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>');
  return svg(c + '/><path d="m5.2 8.2 2 2 3.6-3.9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>');
}

const root = document.getElementById("bd-root");
const dlg = document.getElementById("bd-new");
// Opened on its own (no PiCode around it) the page has no doors at all.
const doors = window.picode || { use: async () => null };
const theme = await doors.use("theme");
const proc = await doors.use("process");
const pageState = await doors.use("state");
// Where a click may send the person (door P): an agent, the Inbox, this
// extension's settings. null on a host without the door; a row then says
// where to go instead of offering a button.
const places = await doors.use("places");
// Door Q (0.14.0): a file the person drops or picks becomes a document
// artifact of the board's workspace, or an HTML page artifact (ADR-0473),
// and the card links it.
const attach = await doors.use("attach");
// Door V (ADR-0473): a linked image artifact's small preview, in the
// workspace the page is open in; null when the host grants no such door.
const thumbnail = await doors.use("thumbnail");
const contextDoor = await doors.use("context");

// The host's language (0.23.0): COGNIX[WS] puts it on this page's <html
// data-host-locale> (hostContext.locale), so the page names host things as
// the app does. Only the names the host owns are translated; the Board's
// own copy is English, and its lang stays "en".
const CATALOG = { "pt-BR": { "ws.personal.name": "Pessoal" }, es: { "ws.personal.name": "Personal" } };
const t = (key, en) => { const lang = document.documentElement.dataset.hostLocale || "en"; const cat = CATALOG[lang] || CATALOG[lang.split("-")[0]]; return (cat && cat[key]) || en; };
new MutationObserver(() => render()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-host-locale"] });
// The built-in Personal workspace has a board too, named the way the
// sidebar names it, and no repository behind it.
const PERSONAL_ID = "ws_free";
const isPersonalId = (id) => id === PERSONAL_ID;
const wsName = (w) => (isPersonalId(w.id) ? t("ws.personal.name", "Personal") : w.name);
const personalOpen = () => isPersonalId(S.boardId);

// What the person chose on this page, as opposed to D, what the store says.
const S = { view: "board", boardId: null, q: "", open: null, doneOpen: false, tab: null, needsOpen: false,
  toast: null, ask: null, move: null, keysOpen: false, note: "", askText: "", askError: "",
  focusCard: null, focusDrawer: false, fresh: null, savedBoard: null, wsPick: null, adoptSeen: null, movedSeen: null,
  // The open board's settings panel: the draft the person is editing, kept
  // across redraws, and what the last save said.
  setOpen: false, form: null, formErr: "", saving: false, templates: undefined,
  // 0.16.0: Needs you past its three rows, Done past its recent rows, and
  // the Link an agent popover (D5).
  needsAll: false, doneAll: false, linkPick: null, intakePage: 0, showIgnored: false };
const pendingIntake = new Map();
let D = null;            // the last good GET /board answer
let failed = false;      // the last read failed
let fails = 0;           // reads failed in a row
let lastGoodAt = 0;
let lastJson = "";
let shown = {};          // overlays the last draw had, so a redraw does not replay their entrance

// Door V answers for the workspace the page was opened in: the workspace
// page tab passes it as context. A standalone Board tab has none and falls
// back to an image glyph.
const contextWs = (c) => (c && c.workspace && typeof c.workspace.id === "string" ? c.workspace.id : "");
let frameWs = contextDoor ? contextWs(contextDoor.current?.()) : "";
const thumbs = new Map(); // artifact id + version → { k: "loading"|"image"|"icon", ... }
const thumbQueue = [];
let thumbActive = 0, thumbRenderQueued = false;
const thumbKey = (l) => { const info = D && D.artifacts && D.artifacts[l.ref]; return l.ref + ":" + ((info && info.version) || 0); };
const IMG_ART_RE = /\.(png|jpe?g|gif|webp|svg)$/i, PAGE_ART_RE = /\.html?$/i;
const artInfo = (l) => (D && D.artifacts && D.artifacts[l.ref]) || null;
function artLook(l) {
  const info = artInfo(l), kind = info && info.kind, entry = (info && info.entry) || l.title || "";
  return { info, image: kind ? kind === "document" && IMG_ART_RE.test(entry) : IMG_ART_RE.test(l.title || ""), page: kind ? kind === "page" : PAGE_ART_RE.test(l.title || "") };
}
function thumbWhy(t) {
  if (t.reason === "svg") return "SVG image";
  if (t.reason === "webp-too-large") return "Large WebP image";
  if (t.reason === "webp-animated") return "Animated WebP image";
  if (t.reason === "too-large" || t.code === "too-large") return "Image too large to preview";
  if (t.code === "rate" || t.code === "busy") return "Thumbnail unavailable right now";
  if (t.code === "workspace" || t.code === "permission") return "Thumbnail unavailable here";
  return "Image preview unavailable";
}
function dropQueuedThumbs(keepCard) {
  for (let i = thumbQueue.length - 1; i >= 0; i--) {
    if (thumbQueue[i].card !== keepCard) { thumbs.delete(thumbQueue[i].key); thumbQueue.splice(i, 1); }
  }
}
function warmThumbs(c) {
  if (!c || !thumbnail || !frameWs || frameWs !== S.boardId) return;
  dropQueuedThumbs(c.id);
  for (const l of linksOf(c)) {
    if (l.kind !== "artifact" || !artLook(l).image) continue;
    const key = thumbKey(l), have = thumbs.get(key);
    if (have && !(have.k === "icon" && have.retryAt && Date.now() >= have.retryAt)) continue;
    const info = artInfo(l), version = (info && info.version) || 0;
    thumbs.set(key, { k: "loading" });
    thumbQueue.push({ id: l.ref, key, version, card: c.id });
  }
  pumpThumbs();
}
function pumpThumbs() {
  dropQueuedThumbs(S.open);
  while (thumbActive < 4 && thumbQueue.length) {
    const job = thumbQueue.shift();
    thumbActive++;
    Promise.resolve().then(() => thumbnail.image(job.id, job.version ? { version: job.version } : undefined)).then((res) => {
      const dataUrl = res && res.kind === "image" ? res.dataUrl : "";
      if (typeof dataUrl === "string" && /^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) thumbs.set(job.key, { k: "image", dataUrl });
      else thumbs.set(job.key, { k: "icon", reason: res && res.reason ? String(res.reason) : "" });
    }, (e) => {
      const code = e && e.data && e.data.code ? String(e.data.code) : "";
      thumbs.set(job.key, { k: "icon", code, ...(code === "rate" || code === "busy" ? { retryAt: Date.now() + 30000 } : {}) });
    }).finally(() => {
      thumbActive--;
      queueThumbRender();
      pumpThumbs();
    });
  }
}
function queueThumbRender() {
  if (thumbRenderQueued) return;
  thumbRenderQueued = true;
  setTimeout(() => { thumbRenderQueued = false; if (visible() && S.open) render(); }, 40);
}
if (contextDoor && contextDoor.onChange) contextDoor.onChange((c) => {
  const ws = contextWs(c);
  if (ws === frameWs) return;
  frameWs = ws;
  if (ws && D && boardList().some((b) => b.id === ws) && S.boardId !== ws) { S.boardId = ws; S.open = null; }
  render();
});

async function call(path, body) {
  const r = await proc.request(path, body === undefined ? { method: "GET" } : { method: "POST", body: JSON.stringify(body), contentType: "application/json" });
  let data = {};
  try { data = JSON.parse(r.body || "{}"); } catch { data = { error: r.body }; }
  if (r.status >= 400) throw new Error(data.error || "Board answered " + r.status);
  return data;
}

/* ── Reading the store ────────────────────────────────────── */
const prank = { high: 0, medium: 1, low: 2 };
const byPriority = (a, b) => (prank[a.priority] ?? 1) - (prank[b.priority] ?? 1) || a.id.localeCompare(b.id);
const board = () => (D && D.boards && S.boardId ? D.boards[S.boardId] : null);
// The boards the person can open: one per workspace Board is on in, with
// cards or not yet, then any board left with no such workspace (the cards
// from before each workspace had a board, or a workspace Board was switched
// off in).
function boardList() {
  if (!D) return [];
  const out = [], seen = {};
  for (const w of D.workspaces || []) { out.push({ id: w.id, name: wsName(w) }); seen[w.id] = true; }
  for (const b of Object.values(D.boards || {})) if (!seen[b.id]) out.push({ id: b.id, name: b.workspace ? wsName(b) : "No workspace", loose: !b.workspace });
  return out;
}
const boardName = () => { const b = boardList().find((x) => x.id === S.boardId); return b ? b.name : ""; };
// The cards no workspace has taken, and the workspaces that could.
const looseBoard = () => (D ? Object.values(D.boards || {}).find((b) => !b.workspace) : null);
// repoOnly leaves Personal out: it has no repository to take issues.
const onWs = (repoOnly) => (D && Array.isArray(D.workspaces) ? D.workspaces.filter((w) => !(repoOnly && isPersonalId(w.id))) : []);
const wsPick = (repoOnly) => { const w = onWs(repoOnly); return w.some((x) => x.id === S.wsPick) ? S.wsPick : w.some((x) => x.id === S.boardId) ? S.boardId : w[0] ? w[0].id : ""; };
const wsSelect = (label, repoOnly) => `<select class="pc-select" id="bd-ws-pick" aria-label="${label}">${onWs(repoOnly).map((w) => `<option value="${esc(w.id)}" ${w.id === wsPick(repoOnly) ? "selected" : ""}>${esc(wsName(w))}</option>`).join("")}</select>`;
const cards = () => { const b = board(); return b ? Object.values(b.cards || {}) : []; };
const byId = (id) => { const b = board(); return b ? b.cards[id] : undefined; };
// The open board's own settings, defaults filled by the process.
const DEFAULTS = { github_repo: "", controllers: [], wip_limit: 2, dispatch_template: "" };
const bset = () => (D && D.settings && S.boardId && D.settings[S.boardId]) || DEFAULTS;
const wip = () => bset().wip_limit || 2;
const history = (c) => c.history || [];
const labels = (c) => c.labels || [];
const blockers = (c) => c.blockedBy || [];
const linksOf = (c) => (Array.isArray(c.links) ? c.links : []);
const hasBranch = (c) => linksOf(c).some((l) => l.kind === "branch");
const hasArtifact = (c) => linksOf(c).some((l) => l.kind === "artifact");
const stepsOf = (c) => (Array.isArray(c.checklist) ? c.checklist : []);
const leaseOK = (c) => !!c.assignee && Date.parse(c.assignee.leaseUntil) > Date.now();
const isDecision = (c) => labels(c).includes("decision");
const label = (c) => (c.source && c.source.includes("#") ? "#" + c.source.split("#")[1] : c.id);
const matches = (c) => !S.q || (c.title + " " + labels(c).join(" ") + " " + c.id + " " + label(c)).toLowerCase().includes(S.q.toLowerCase());
const inStage = (st) => cards().filter((c) => c.column === st && matches(c)).sort(byPriority);
const rel = V.rel;
const since = (t) => rel(Math.max(0, Date.now() - Date.parse(t)));
const ago = (t) => { const r = since(t); return r === "now" ? "just now" : r + " ago"; };
const liveNote = (c) => { const n = [...history(c)].reverse().find((h) => String(h.event).startsWith("note: ")); return n ? n.event.slice(6) : null; };
const dispatchPending = (c) => c.column === "ready" && history(c).some((h) => String(h.event).startsWith("dispatch: filed"));
const doneReason = V.doneReason;
const dark = () => { const t = document.documentElement.dataset.theme; return t ? t === "dark" : matchMedia("(prefers-color-scheme: dark)").matches; };

// The agent a card names. Without the agents join (an older install, or the
// host away) the id is all there is, and the card says only "Claimed".
function agentById(id) {
  const a = D && D.agents ? D.agents[id] : null;
  if (!a) return { known: false, name: id, cli: "", cliName: "", state: "", running: false };
  const cli = cliId(a.cli);
  return { known: true, name: a.name || id, cli, cliName: (CLIS[cli] || [a.cli || ""])[0], state: a.state || "", running: !!a.running };
}
const agentOf = (c) => (c.assignee ? agentById(c.assignee.agent) : null);
// The agent a card is linked to (its last agent link), and its live state in
// the words the card uses: working, answered, needs you, stopped. Without the
// host's answer the state is not known and nothing is claimed.
const linkedOf = (c) => { const r = V.linkedRef(c); return r ? agentById(r) : null; };
// The agent working on a card: its holder, else the agent it is linked to.
const workerOf = (c) => agentOf(c) || (c.column === "doing" || c.column === "review" || c.column === "blocked" ? linkedOf(c) : null);
const liveOf = (a) => V.liveState(a, failed);
// The agents that control cards with the tools (setting `controllers`). The
// person moves any card here, so the drawer says it of agents only, and only
// on a board that names them.
function controlLine() {
  const all = bset().controllers.map(agentById);
  if (!all.length) return "";
  // An agent the page cannot name (removed, or the host away) is counted,
  // never shown by its id.
  const names = all.filter((a) => a.known).map((a) => `<b>${esc(a.name)}</b>`), rest = all.length - names.length;
  if (!names.length) return `<p class="bd-d-trust" id="bd-control">Among agents, only ${rest < 2 ? "the one" : "the " + rest} named in this board's settings ${rest < 2 ? "moves" : "move"} cards.</p>`;
  if (rest) names.push(rest < 2 ? "1 other" : rest + " others");
  const list = names.length < 2 ? names[0] : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  return `<p class="bd-d-trust" id="bd-control">Among agents, only ${list} ${all.length < 2 ? "moves" : "move"} cards.</p>`;
}
function mark(a) {
  if (MARKS.has(a.cli)) return `<span class="bd-tile" title="${esc(a.cliName)}"><img src="marks/${dark() ? "on-dark" : "on-light"}/${a.cli}.svg" alt=""></span>`;
  return `<span class="bd-tile is-text" title="${esc(a.cliName || "Agent")}" aria-hidden="true">${esc((CLIS[a.cli] || [0, ">_"])[1])}</span>`;
}

// What the page knows to say about a card, in the one state language (view.js).
const ctx = () => ({ now: Date.now(), failed, hostKnows: !!(D && D.agents), agent: agentById, byId, label });
const stateOf = (c) => V.stateOf(c, ctx());

// What waits for the person, one row each, in the words the cards use. A
// row without a button says where to go.
function needs() {
  const out = [];
  for (const c of cards()) {
    const a = agentOf(c), s = stateOf(c);
    if (!s || s.k !== "ask") continue;
    if (c.column === "blocked") out.push({ id: c.id, order: 0, s, who: `<span>${esc(liveNote(c) || "The options are in the card")}</span>`, btn: "Decide", act: "decide" });
    else if (c.column === "ready") out.push({ id: c.id, order: 1, s, who: `<span>${places ? "Approving starts an agent on this card" : "The request is in your Inbox"}</span>`, btn: places ? "Open Inbox" : "", act: "inbox" });
    else if (c.column === "doing" && s.word === "Claim expired") out.push({ id: c.id, order: 4, s, who: `${mark(a)}<span>${esc(a.name)} held it until ${ago(c.assignee.leaseUntil)}</span>`, btn: "Back to Ready", act: "release" });
    else if (c.column === "doing") { const w = workerOf(c); out.push({ id: c.id, order: 2, s, who: `${mark(w)}<span>${places ? esc(w.name) + " is waiting for your answer" : "Answer in " + esc(w.name) + "'s terminal"}</span>`, btn: places ? "Open agent" : "", act: "agent" }); }
    else if (c.column === "review") { const w = workerOf(c); out.push({ id: c.id, order: 3, s, who: w ? `${mark(w)}<span>${esc(w.name)} finished ${ago(c.updatedAt)}</span>` : "", btn: personalOpen() || (!hasBranch(c) && hasArtifact(c)) ? "Mark done" : "Mark merged", act: "merge" }); }
  }
  return out.sort((x, y) => x.order - y.order);
}

/* ── Drawing ──────────────────────────────────────────────── */
// Priority (D6): High is a double chevron in text colour, Low one chevron
// muted, Medium nothing: each lane already puts high first.
function priHTML(c) {
  const p = V.priority(c.priority);
  return p ? `<span class="bd-pri ${p.cls}" role="img" title="${p.label}" aria-label="${p.label}">${icon(p.icon)}</span>` : "";
}
// The footer's labels: the first one whole, the rest as "+N" (D7).
function chipsHTML(c) {
  const l = labels(c);
  if (!l.length) return "";
  return `<span class="bd-chips"><span class="bd-chip">${esc(l[0])}</span>${l.length > 1 ? `<span class="bd-chip" title="${esc(l.slice(1).join(", "))}">+${l.length - 1}</span>` : ""}</span>`;
}
// A state is a shape, a word and, third, a colour (D3): never colour alone.
function stateHTML(s, withTime = true) {
  const lead = s.k === "run" ? `<span class="bd-spin" aria-hidden="true"></span>` : icon(s.icon);
  return `<span class="bd-state is-${s.k}">${lead}<span class="bd-state-w">${esc(s.word)}</span>${withTime && s.time ? `<em class="${s.code ? "is-code" : ""}">${esc(s.time)}</em>` : ""}</span>`;
}
function whoHTML(a) {
  return `<span class="bd-who" title="${esc(a.cliName ? a.name + ", " + a.cliName : a.name)}">${mark(a)}<span class="bd-who-name">${esc(a.name)}</span>${a.cliName ? `<span class="bd-who-cli" data-audit-ok="clipped-text: the CLI name shows whole or not at all">​<small>${esc(a.cliName)}</small></span>` : ""}</span>`;
}
const metaHTML = (c) => `<span class="bd-card-meta">${priHTML(c)}<span class="bd-id">${esc(label(c))}</span></span>`;
// The card (D7), top to bottom: the state row only while work is in flight
// or waits for the person; the title on two lines; the agent's latest note
// while it works; the footer: who has it (or the first label), steps,
// links, the claim's time left in words, and the id when no state row has it.
function cardHTML(c) {
  const s = stateOf(c), a = agentOf(c), w = workerOf(c), open = S.open === c.id || (S.move && S.move.id === c.id);
  const note = V.cardNote(c, s, ctx());
  const top = s ? `<div class="bd-card-top">${stateHTML(s)}${metaHTML(c)}</div>` : "";
  const ms = a ? Date.parse(c.assignee.leaseUntil) - Date.now() : 0;
  const lease = a && c.column === "doing" && ms > 0 && !failed ? `<span class="bd-lease" title="${esc(a.name)} holds this card for ${rel(ms)} more">${rel(ms)} left</span>` : "";
  const who = w && (w.known || a) && !(failed && !a) ? whoHTML(w) : chipsHTML(c) || "<span></span>";
  const foot = `<div class="bd-card-foot">${who}<span class="bd-foot-end">${countsHTML(c)}${lease}${s ? "" : metaHTML(c)}</span></div>`;
  return `<div class="bd-card ${open ? "is-open" : ""} ${S.fresh === c.id ? "is-new" : ""}" data-card="${esc(c.id)}" tabindex="0" role="button" aria-label="${esc(c.title)}${s ? ", " + esc(s.word) : ""}">${top}<h3 class="bd-card-title">${esc(c.title)}</h3>${note ? `<p class="bd-card-live">${esc(note)}</p>` : ""}${foot}</div>`;
}
// One line for a card that needs no more (a Backlog row, a Doing card no
// agent has): its mark, title, priority and id. It opens and moves as a card does.
function crowHTML(c, lead, said) {
  const open = S.open === c.id || (S.move && S.move.id === c.id);
  return `<div class="bd-crow ${open ? "is-open" : ""} ${S.fresh === c.id ? "is-new" : ""}" data-card="${esc(c.id)}" tabindex="0" role="button" aria-label="${esc(c.title)}${said ? ", " + said : ""}">${lead}<span class="bd-crow-title">${esc(c.title)}</span><span class="bd-pri-slot">${priHTML(c)}</span><span class="bd-id">${esc(label(c))}</span></div>`;
}
// What the card holds, as counts: a count that is zero is absent.
function countsHTML(c) {
  const n = linksOf(c).length, st = stepsOf(c), done = st.filter((x) => x.done).length;
  const steps = st.length ? `<span class="bd-count" title="${done} of ${st.length} steps done">${icon("steps")}${done}/${st.length}<span class="bd-sr"> steps done</span></span>` : "";
  const links = n ? `<span class="bd-count" title="${n} ${n === 1 ? "link" : "links"}">${icon("link")}${n}<span class="bd-sr"> ${n === 1 ? "link" : "links"}</span></span>` : "";
  return steps + links;
}
function doneHow(c) {
  if (V.isClosed(c)) {
    const why = String(c.closed.reason || "").trim();
    return `<span class="bd-closed" title="${esc(why ? "Closed: " + why : "Closed")}">Closed</span>${why ? `<span class="bd-row-how is-said is-closed-why" title="${esc(why)}">${esc(why)}</span>` : ""}`;
  }
  const h = [...history(c)].reverse().find((x) => {
    const e = String(x && x.event || "");
    return x && (x.to || e.startsWith("moved to ") || e === "released to ready" || e.startsWith("claimed for ") || e === "closed upstream" || e === "reopened upstream");
  });
  if (!h) return "";
  if (h.event === "closed upstream") return `<span class="bd-row-how">Closed on GitHub</span>`;
  if (!String(h.event || "").startsWith("moved to done: ")) return "";
  const why = h.event.slice(15), rev = MERGED.exec(why);
  if (rev) return `<span class="bd-row-how" title="${h.observed ? "The Board saw its branch merge" : "Merged"}: ${esc(rev[1])}">Merged <span class="is-code">${esc(shortRev(rev[1]))}</span></span>`;
  if (/^done:\s*/i.test(why)) { const said = why.replace(/^done:\s*/i, ""); return `<span class="bd-row-how is-said" title="${esc(said)}">${esc(said)}</span>`; }
  if (CLOSED_RE.test(why)) { const said = why.replace(/^closed:\s*/i, ""); return `<span class="bd-closed" title="${esc("Closed: " + said)}">Closed</span><span class="bd-row-how is-said is-closed-why" title="${esc(said)}">${esc(said)}</span>`; }
  return DECIDED_RE.test(why) ? `<span class="bd-row-how">Decided</span>` : `<span class="bd-row-how is-code">${esc(why)}</span>`;
}
// A Done row: the title, then how it got there (or its Closed badge) and when.
function doneRowHTML(c) {
  const closed = V.isClosed(c);
  const at = V.doneAt(c), when = at ? rel(Math.max(0, Date.now() - at)) : "";
  return `<button class="bd-row ${closed ? "is-closed" : ""}" type="button" data-card="${esc(c.id)}">${glyph(closed ? "closed" : "done")}<span class="bd-row-body"><span class="bd-row-title">${esc(c.title)}</span><span class="bd-row-sub">${doneHow(c)}${when ? `<span class="bd-row-when">${when === "now" ? "just now" : when + " ago"}</span>` : ""}</span></span></button>`;
}

const isNarrow = () => root.clientWidth < 720;
const activeCount = () => cards().filter((c) => c.column !== "done").length;
// The phone opens on the work in flight first (D1), as the list reads.
const currentTab = () => S.tab || (["doing", "review", "blocked", "ready", "backlog"].find((st) => inStage(st).length) || "done");

// The Doing head counts agents against the limit (D2), amber when over.
function wipHTML() {
  const w = V.wip(cards(), wip(), Date.now());
  const pips = Array.from({ length: Math.max(w.limit, w.n) }, (_, i) => `<i class="${i < w.n ? "is-on" : ""}"></i>`).join("");
  return `<span class="bd-wip ${w.over ? "is-over" : ""}" title="${esc(w.title)}"><span class="bd-pips" aria-hidden="true">${pips}</span>${esc(w.text)}</span>`;
}
function laneTail(st) {
  if (st === "doing") return `<span class="bd-lane-tail">${wipHTML()}</span>`;
  if (st === "backlog" && !failed) return `<span class="bd-lane-tail"><button class="bd-lane-add" type="button" data-act="new" aria-label="New card">${icon("plus")}</button></span>`;
  return "";
}
// An empty lane stays open, keeps its name and says one line (D9).
function emptyHTML(st) {
  const firstOther = STAGES.find((s) => s.id !== st && inStage(s.id).length);
  return `<div class="bd-lane-note"><span>${esc(V.emptyLine(st))}</span>${firstOther && isNarrow() ? `<button class="bd-link" type="button" data-act="tab" data-stage="${firstOther.id}">Show ${firstOther.name}</button>` : ""}</div>`;
}
// Doing by attention (D5): a group per kind, the cards no agent has as one
// group of lines with one action.
function doingHTML(list) {
  return V.attention(list, ctx()).map((g) => {
    const head = `<div class="bd-glead" role="heading" aria-level="3"><span>${esc(g.name)} · ${g.cards.length}</span>${g.group === 1 && !failed ? `<button class="bd-link" type="button" data-act="link-agent">Link an agent</button>` : ""}</div>`;
    if (g.group === 1) return head + `<div class="bd-panel bd-crows is-wide">${g.cards.map((c) => crowHTML(c, icon("noagent", "bd-crow-lead"), "No agent")).join("")}</div>`;
    return head + g.cards.map(cardHTML).join("");
  }).join("");
}
function backlogHTML(list) {
  const toList = !isNarrow() && activeCount() > 0;
  return `<div class="bd-panel bd-crows is-scroll-box"><div class="bd-crows-in" data-keep="backlog">${list.map((c) => crowHTML(c, "")).join("")}</div>${toList ? `<button class="bd-foot-link" type="button" data-act="backlog-list">Open all ${list.length} in List</button>` : ""}</div>`;
}
function doneLaneHTML(list) {
  const d = V.doneTrack(list, Date.now(), S.doneAll);
  const more = d.total > V.DONE_ROWS ? `<button class="bd-foot-link" type="button" data-act="done-all" aria-expanded="${S.doneAll}">${S.doneAll ? "Show recent" : `Show all ${d.total}`}</button>` : "";
  return `<div class="bd-panel bd-done is-scroll-box"><div class="bd-crows-in" data-keep="done">${d.rows.map(doneRowHTML).join("")}</div>${more}</div>`;
}
function laneHTML(st, current) {
  const list = inStage(st);
  let inner;
  if (!list.length) inner = emptyHTML(st);
  else if (st === "doing") inner = doingHTML(list);
  else if (st === "backlog") inner = backlogHTML(list);
  else if (st === "done") inner = doneLaneHTML(list);
  else inner = list.map(cardHTML).join("");
  const week = st === "done" && list.length ? V.doneTrack(list, Date.now()).week : 0;
  const count = st === "done" ? V.doneCount(list) : list.length ? String(list.length) : "";
  const sub = week ? `<p class="bd-lane-sub">${week} this week</p>` : "";
  return `<section class="bd-lane is-${st} ${current ? "is-current" : ""}" data-stage="${st}" aria-label="${stageName(st)}"><h2 class="bd-lane-head">${glyph(st)}<span>${stageName(st)}</span>${count ? `<span class="bd-count">${esc(count)}</span>` : ""}${laneTail(st)}</h2>${sub}<div class="bd-lane-body" data-keep="lane-${st}">${inner}</div></section>`;
}
// Four tracks (D1): the queue (Ready over Backlog), Doing (the widest),
// waiting (Review over Blocked) and Done (recent rows). The store keeps its
// six stages; only the page groups them.
function tracksHTML(current) {
  const lane = (st) => laneHTML(st, st === current);
  return `<div class="bd-track is-queue" data-keep="queue">${lane("ready")}${lane("backlog")}</div>${lane("doing")}<div class="bd-track is-wait" data-keep="wait">${lane("review")}${lane("blocked")}</div>${lane("done")}`;
}

function boardHTML() {
  if (!D) {
    if (!proc) return `<div class="bd-board is-msg"><div class="bd-empty"><h2>Board opens inside COGNIX[WS]</h2><p>This page reads its cards through the app, so it has nothing to show when it is opened on its own.</p></div></div>`;
    if (fails >= 2) return `<div class="bd-board is-msg"><div class="bd-empty"><h2>Board isn't answering</h2><p>The part of Board that keeps the cards isn't running, so there is nothing to show yet.</p><button class="bd-btn" type="button" data-act="retry">Try again</button></div></div>`;
    const sk = (h) => `<span class="bd-sk" style="height:${h}px"></span>`;
    const lane = (st, i) => `<section class="bd-lane is-${st} ${st === "doing" ? "is-current" : ""}"><h2 class="bd-lane-head">${glyph(st)}<span>${stageName(st)}</span></h2><div class="bd-lane-body">${sk(92)}${i % 2 ? sk(116) : sk(72)}</div></section>`;
    return `<div class="bd-board" aria-busy="true"><div class="bd-track">${lane("ready", 0)}${lane("backlog", 1)}</div>${lane("doing", 2)}<div class="bd-track">${lane("review", 3)}${lane("blocked", 4)}</div>${lane("done", 5)}</div>`;
  }
  // The primary empty and the no-match say a title, one sentence, one action (D9).
  if (!cards().length) {
    // Board is on in no workspace and nothing is stored: there is no board to add a card to.
    if (!boardList().length && Array.isArray(D.workspaces)) return `<div class="bd-board is-msg"><div class="bd-empty"><h2>Board isn't on in a workspace yet</h2><p>Each workspace has its own board, so switch Board on for a workspace to start one.</p>${places ? `<button class="bd-btn is-primary" type="button" data-act="settings">Open settings</button>` : ""}</div></div>`;
    const g = gh(), from = g.state !== "off" ? `Cards come from you, from your agents, or from the GitHub issues of ${esc(g.repo || "this board's repository")}.` : "Cards appear here when you track work.";
    return `<div class="bd-board is-msg"><div class="bd-empty"><h2>${boardList().length > 1 ? `No cards on ${esc(boardName())}'s board yet` : "No cards yet"}</h2><p>${from}</p>${failed ? "" : `<button class="bd-btn is-primary" type="button" data-act="new">${icon("plus")}New card</button>`}</div></div>`;
  }
  if (!cards().filter(matches).length) {
    return `<div class="bd-board is-msg"><div class="bd-empty"><h2>No cards match "${esc(S.q)}"</h2><p>Check the spelling, or clear the filter to see all ${cards().length} cards.</p><button class="bd-btn" type="button" data-act="clearq">Clear filter</button></div></div>`;
  }
  return `<div class="bd-board" id="bd-board" data-keep="board">${tracksHTML(isNarrow() ? currentTab() : null)}</div>`;
}

// The same cards as lines grouped by stage, for a backlog too long to read
// as cards. A line carries the card's state and priority in the board's
// own language, and opens the same drawer.
function lineHTML(c) {
  const s = stateOf(c), w = workerOf(c), open = S.open === c.id || (S.move && S.move.id === c.id);
  const what = s ? stateHTML(s) : c.column === "done" ? doneHow(c) : chipsHTML(c);
  const who = w && (w.known || agentOf(c)) && !(failed && !agentOf(c));
  return `<div class="bd-line ${open ? "is-open" : ""} ${who ? "" : "is-alone"} ${S.fresh === c.id ? "is-new" : ""}" data-card="${esc(c.id)}" tabindex="0" role="button" aria-label="${esc(c.title)}"><span class="bd-id">${esc(label(c))}</span><span class="bd-line-state">${what}</span><span class="bd-line-title"><span class="bd-pri-slot">${priHTML(c)}</span><span>${esc(c.title)}</span></span>${who ? whoHTML(w) : ""}</div>`;
}
// The list reads top to bottom, so what is in flight comes first and the
// queue after it: a long Backlog must not bury the one agent at work.
// Doing reads in the board's attention order.
const LIST_ORDER = ["doing", "review", "blocked", "ready", "backlog", "done"];
function listHTML() {
  const act = activeCount();
  const groups = LIST_ORDER.map((id) => ({ id, name: stageName(id) })).map(({ id, name }) => {
    let list = inStage(id);
    if (!list.length) return "";
    const count = id === "done" ? V.doneCount(list) : String(list.length);
    // Done stays folded while there is work, as on the board.
    if (id === "done" && act > 0 && !S.doneOpen) return `<section class="bd-group" data-stage="done"><h2 class="bd-group-head"><button class="bd-group-fold" type="button" data-rail="done" aria-expanded="false" aria-label="Open Done, ${esc(count)}">${glyph(id)}<span>${name}</span><span class="bd-count">${esc(count)}</span>${icon("chev", "bd-rail-go")}</button></h2></section>`;
    if (id === "doing") list = V.attention(list, ctx()).flatMap((g) => g.cards);
    if (id === "done") list = V.doneTrack(list, Date.now(), true).rows;
    return `<section class="bd-group" data-stage="${id}" aria-label="${name}"><h2 class="bd-group-head">${glyph(id)}<span>${name}</span><span class="bd-count">${esc(count)}</span>${id === "done" && act > 0 ? `<span class="bd-lane-tail"><button class="bd-lane-add" type="button" data-act="collapse" data-stage="done" aria-label="Fold Done">${icon("x")}</button></span>` : laneTail(id)}</h2><div class="bd-panel">${list.map(lineHTML).join("")}</div></section>`;
  }).join("");
  return `<div class="bd-list" id="bd-list" data-keep="list"><div class="bd-list-in">${groups}</div></div>`;
}
// The list is for a page wide enough for its columns, with work to list.
const asList = () => S.view === "list" && !isNarrow() && !!D && activeCount() > 0 && cards().some(matches);

function liveHTML() {
  if (!D) return fails >= 2 || !proc ? "" : `<span class="bd-sk" style="width:260px;height:18px;border-radius:6px"></span>`;
  // The summary counts what the filter leaves, like everything under it.
  const seen = cards().filter(matches);
  if (!seen.length) return "";
  const n = needs().filter((x) => matches(byId(x.id))).length;
  // The same shapes as the cards: the amber pill waits for the person, the spinner works.
  const working = seen.filter((c) => c.column === "doing" && (stateOf(c) || {}).k === "run").length;
  const ready = seen.filter((c) => c.column === "ready").length;
  const done = seen.filter((c) => c.column === "done"), dt = done.length ? V.doneTrack(done, Date.now()) : { week: 0, delivered: 0 };
  const closed = done.length - dt.delivered;
  const bits = [];
  if (n) bits.push(`<span class="bd-state is-ask">${icon("ask")}<span class="bd-state-w">${n} need${n === 1 ? "s" : ""} you</span></span>`);
  if (working) bits.push(`<span class="bd-live-run"><span class="bd-spin" aria-hidden="true"></span><b>${working}</b>working</span>`);
  if (ready) bits.push(`<span><b>${ready}</b>ready</span>`);
  if (dt.week) bits.push(`<span><b>${dt.week}</b>done this week</span>`);
  else if (!n && !working && !ready && dt.delivered) bits.push(`<span><b>${dt.delivered}</b>done</span>`);
  else if (!n && !working && !ready && closed) bits.push(`<span><b>${closed}</b>closed</span>`);
  return bits.join("");
}

// Each board syncs its own repository, or none.
const gh = () => (D && D.github && S.boardId && D.github[S.boardId]) || { state: "off" };
const syncWord = (g) => (g.state === "ok" ? (g.lastOk ? "Synced " + ago(g.lastOk) : "Waiting for the first sync") : g.why === "settings" || g.why === "notoken" ? "Sync paused" : g.why === "token" ? "Sync stopped" : "Trying again");
// The chip sits with the board's settings and opens them.
function syncChip() {
  const g = gh();
  if (g.state === "off") return "";
  const name = `<span>${esc(g.repo || "GitHub")}</span>`;
  if (failed) return `<span class="bd-sync">${GH}${name}</span>`;
  const ok = g.state === "ok";
  return `<button class="bd-sync ${ok ? "" : "is-bad"}" type="button" data-act="board-settings" aria-label="GitHub sync: ${esc(g.repo || "")}, ${esc(syncWord(g))}. Open board settings">${GH}${name}${ok ? "" : '<i class="bd-sync-dot"></i>'}<span>${esc(syncWord(g).replace(/^Synced /, ""))}</span></button>`;
}
// Why the sync stopped, as the one sentence the banner and the popover share.
function syncWhy(g) {
  // With the door the button takes the person there; without it the sentence says where.
  if (g.why === "settings") return "COGNIX[WS] couldn't open the settings saved for Board, so GitHub sync is paused." + (places ? "" : " Open Extensions, then Board, to check them.");
  if (g.why === "notoken") return `This board syncs ${g.repo}, but no GitHub token is saved yet.` + (places ? "" : " Add one in Extensions, under Board.");
  if (g.why === "token") return "GitHub refused the saved access token, so new issues aren't arriving." + (places ? "" : " Enter a new token in Extensions, under Board.");
  return "The last sync failed, so new issues may be missing. Board tries again within 5 minutes.";
}
function bannerHTML() {
  if (!D) return "";
  if (failed) return `<div class="bd-banner is-danger" role="alert">${icon("unplug")}<div class="bd-banner-text"><b>Board is not answering</b><span>You see the cards from ${ago(lastGoodAt)}; they refresh, and changes save, as soon as it answers.</span></div><button class="bd-btn" type="button" data-act="retry">Try again</button></div>`;
  // The cards from before each workspace had a board: with several
  // workspaces the person says whose they are; after either path the page
  // says once where they went.
  const loose = looseBoard(), n = loose ? Object.keys(loose.cards || {}).length : 0;
  if (loose && n && onWs().length > 1) return `<div class="bd-banner has-pick" role="status">${icon("alert")}<div class="bd-banner-text"><b>${n === 1 ? "1 card belongs" : n + " cards belong"} to no workspace</b><span>Each workspace now has its own board, so choose the one ${n === 1 ? "this card belongs" : "these cards belong"} to.</span></div>${wsSelect("Workspace for these cards")}<button class="bd-btn" type="button" data-act="adopt">Move cards</button></div>`;
  const moved = D.adopted;
  if (moved && moved.at !== S.adoptSeen) return `<div class="bd-banner is-note" role="status">${icon("info")}<div class="bd-banner-text"><b>Cards moved to ${esc(moved.name)}</b><span>Each workspace has its own board now, and your ${moved.cards === 1 ? "card is" : moved.cards + " cards are"} on ${esc(moved.name)}'s.</span></div><button class="bd-btn" type="button" data-act="adopted-ok">OK</button></div>`;
  // The repository the install synced before each board had its own, when
  // nothing said which board it belongs to.
  const waiting = D.settingsMoved && D.settingsMoved.repo;
  if (waiting && onWs(true).length) return `<div class="bd-banner has-pick" role="status">${icon("alert")}<div class="bd-banner-text"><b>GitHub issues from ${esc(waiting)} need a board</b><span>Each board now has its own repository, so choose the board that gets these issues.</span></div>${wsSelect("Workspace for the issues", true)}<button class="bd-btn" type="button" data-act="syncboard">Send issues</button></div>`;
  // Said once: the install's settings now live on each board.
  const sm = D.settingsMoved;
  if (sm && sm.copied && sm.copied.length && sm.at !== S.movedSeen) return `<div class="bd-banner is-note" role="status">${icon("info")}<div class="bd-banner-text"><b>Each board has its own settings now</b><span>Board copied its old settings to ${boardList().filter((b) => !b.loose).length === 1 ? "this board" : "every board"}. Change them with ${icon("gear", "bd-inline-i")} beside the title.</span></div><button class="bd-btn" type="button" data-act="moved-ok">OK</button></div>`;
  const g = gh();
  if (g.state === "stopped") return `<div class="bd-banner" role="status">${icon("alert")}<div class="bd-banner-text"><b>${g.why === "settings" ? "Board can't read its settings" : g.why === "notoken" ? "GitHub sync needs a token" : g.why === "token" ? "GitHub sync stopped" : "GitHub didn't answer"}</b><span>${syncWhy(g)}</span></div>${g.why === "github" ? `<button class="bd-btn" type="button" data-act="syncnow">Sync now</button>` : places ? `<button class="bd-btn" type="button" data-act="settings">${g.why === "token" ? "Reconnect GitHub" : g.why === "notoken" ? "Add token" : "Open settings"}</button>` : ""}</div>`;
  return "";
}
const INTAKE_PAGE_SIZE = 3;
function intakeHTML() {
  const pending = pendingIntake.get(S.boardId);
  const unlinked = D?.unlinkedWork?.[S.boardId] ?? [];
  const ignored = D?.ignoredWork?.[S.boardId] ?? [];
  if (failed || (!unlinked.length && !ignored.length)) return "";
  if (!ignored.length) S.showIgnored = false;
  const rows = (S.showIgnored ? ignored : unlinked).filter((row) => !pending?.has(row.branch));
  S.intakePage = Math.min(S.intakePage, Math.max(0, Math.ceil(rows.length / INTAKE_PAGE_SIZE) - 1));
  const start = S.intakePage * INTAKE_PAGE_SIZE;
  const more = start + INTAKE_PAGE_SIZE < rows.length;
  return `<section class="bd-intake" aria-labelledby="bd-intake-title">
    <div class="bd-intake-head"><h2 id="bd-intake-title">${S.showIgnored ? "Ignored branches" : "Unlinked work"}</h2>
      <div class="bd-intake-actions">${S.intakePage ? '<button class="bd-btn is-quiet" type="button" id="bd-intake-prev" data-act="intake-prev">Previous branches</button>' : ""}
        ${more ? '<button class="bd-btn is-quiet" type="button" id="bd-intake-next" data-act="intake-next">More branches</button>' : ""}
        ${ignored.length ? `<button class="bd-btn is-quiet" type="button" id="bd-intake-switch" data-act="intake-switch">${S.showIgnored ? "Show unlinked work" : "Show ignored branches"}</button>` : ""}</div>
    </div>
    ${rows.length ? `<ul class="bd-panel bd-intake-list">${rows.slice(start, start + INTAKE_PAGE_SIZE).map(({ branch, agents, tip }) => `<li class="bd-intake-row">
      <div class="bd-intake-name"><strong>${esc(branch)}</strong>${agents.length ? `<span>${esc(agents.map((agent) => agent.name || agent.id).join(", "))}</span>` : ""}</div>
      <div class="bd-intake-actions" data-align-row>
        ${S.showIgnored ? `<button class="bd-btn" type="button" id="bd-unignore-${esc(branch)}" aria-label="Restore branch: ${esc(branch)}" data-act="intake-unignore" data-branch="${esc(branch)}" data-tip="${esc(tip ?? "")}">Restore branch</button>` : `
        <button class="bd-btn" type="button" id="bd-track-${esc(branch)}" aria-label="Track as card: ${esc(branch)}" data-act="intake-track" data-branch="${esc(branch)}" data-tip="${esc(tip ?? "")}">Track as card</button>
        <button class="bd-btn is-quiet" type="button" id="bd-ignore-${esc(branch)}" aria-label="Ignore branch: ${esc(branch)}" data-act="intake-ignore" data-branch="${esc(branch)}" data-tip="${esc(tip ?? "")}">Ignore branch</button>`}
      </div>
    </li>`).join("")}</ul>` : ""}
  </section>`;
}

async function changeIntake(branch, action, tip) {
  const board = S.boardId;
  const pending = pendingIntake.get(board) ?? new Set();
  pendingIntake.set(board, pending);
  pending.add(branch);
  render();
  (root.querySelector(".bd-intake button") || root.querySelector("#bd-board-pick"))?.focus();
  try {
    const result = await call("/intake", { board, branch, action, tip: tip || undefined });
    if (D?.unlinkedWork?.[board]) {
      D.unlinkedWork[board] = D.unlinkedWork[board].filter((row) => row.branch !== branch);
    }
    if (result.card && S.boardId === board) flash(result.card.id);
    if (action === "unignore" && D?.ignoredWork?.[board]) {
      D.ignoredWork[board] = D.ignoredWork[board].filter((row) => row.branch !== branch);
    }
    toast({ track: "Card added to Doing.", ignore: "Branch ignored.", unignore: "Branch restored." }[action]);
    await refresh(true);
  } catch (error) {
    toast(error.message);
    await refresh(true);
  } finally {
    pending.delete(branch);
    if (!pending.size) pendingIntake.delete(board);
    render();
  }
}

function needsHTML() {
  if (!D) return "";
  const list = needs().filter((n) => matches(byId(n.id)));
  if (!list.length) return "";
  const narrow = isNarrow(), open = !narrow || S.needsOpen;
  // Three rows at most (D8); the amber pills on the cards carry the rest.
  const cap = V.needsCap(list, S.needsAll);
  const more = cap.more && open ? `<button class="bd-link bd-sechead-more" type="button" data-act="needs-all" aria-expanded="${cap.all}">${cap.all ? "Show fewer" : `Show all ${cap.more}`}</button>` : "";
  const head = narrow
    ? `<div class="bd-sechead-row"><button class="bd-sechead" type="button" data-act="needs-toggle" aria-expanded="${!!S.needsOpen}">Needs you<span>${list.length}</span>${icon("chev")}</button>${more}</div>`
    : `<div class="bd-sechead-row"><h2 class="bd-sechead">Needs you<span>${list.length}</span></h2>${more}</div>`;
  const rows = cap.rows.map((n) => {
    const c = byId(n.id);
    return `<div class="bd-need" data-card="${esc(c.id)}"><p class="bd-need-why">${stateHTML(n.s, false)}</p><p class="bd-need-title">${esc(c.title)}</p><p class="bd-need-who ${n.btn && !failed ? "" : "is-wide"}">${n.who}</p>${n.btn && !failed ? `<button class="bd-btn" type="button" data-act="${n.act}" data-id="${esc(c.id)}">${esc(n.btn)}</button>` : ""}</div>`;
  }).join("");
  return `<section class="bd-needs" aria-label="Needs you">${head}${open ? `<div class="bd-panel">${rows}</div>` : ""}</section>`;
}
function tabsHTML() {
  if (!D || !cards().length) return "";
  const current = currentTab();
  return `<div class="bd-tabs" role="group" aria-label="Stages">${STAGES.map(({ id, name }) => { const list = inStage(id), count = id === "done" ? V.doneCount(list) : list.length ? String(list.length) : ""; return `<button class="bd-tab" type="button" data-act="tab" data-stage="${id}" aria-pressed="${id === current}">${glyph(id)}${name}${count ? `<em>${esc(count)}</em>` : ""}</button>`; }).join("")}</div>`;
}

const whoSaid = (by) => {
  if (by === "owner (page)") return "You";
  if (by === "board" || by === "picode-board") return "Board";
  return agentById(by).name;
};
function say(e, h) {
  if (e === "created") return "created this card";
  if (e === "closed upstream") return "saw it closed on GitHub";
  if (e === "released to ready") return "put it back in Ready";
  if (e.startsWith("imported ")) return "imported it from GitHub";
  if (e.startsWith("claimed for ")) return "took it for " + e.slice(12).replace(/m$/, " min");
  if (e.startsWith("renewed for ")) return "kept it for " + e.slice(12).replace(/m$/, " min more");
  if (e.startsWith("dispatch: filed")) return "asked for your OK to start an agent";
  if (e.startsWith("dispatch: launched")) return "started an agent";
  if (e.startsWith("linked ")) return "linked " + e.replace(/^linked \w+: /, "");
  if (e.startsWith("unlinked ")) return "removed the link " + e.replace(/^unlinked \w+: /, "");
  const st = e.match(/^(added|ticked|unticked|removed) step: (.*)$/s);
  if (st) return `${{ added: "added the step", ticked: "ticked", unticked: "unticked", removed: "removed the step" }[st[1]]} ${st[2]}`;
  const m = e.match(/^moved to (\w+)(?:: (.*))?$/s);
  const rev = m && m[1] === "done" && m[2] ? MERGED.exec(m[2]) : null;
  if (rev) return h && h.observed ? `moved it to Done when its branch merged (${shortRev(rev[1])})` : `moved it to Done, merged (${shortRev(rev[1])})`;
  if (m && m[1] === "done" && m[2] && CLOSED_RE.test(m[2])) return `closed it (${m[2].replace(/^closed:\s*/i, "")})`;
  if (m) return `moved it to ${stageName(m[1])}${m[2] ? ` (${m[2].replace(/^done:\s*/i, "")})` : ""}`;
  return e;
}
function issueURL(c) {
  const g = gh(), m = /^github:([^#]+)#(\d+)$/.exec(c.source || "");
  return m && g.web ? `${g.web}/${m[1]}/issues/${m[2]}` : "";
}
function drawerHTML() {
  const c = S.open ? byId(S.open) : null;
  if (!c) return "";
  const a = agentOf(c), s = stateOf(c), still = shown.drawer ? "is-still" : "";
  const steps = STAGES.map(({ id, name }) => `<button class="bd-step" type="button" data-act="step" data-stage="${id}" ${c.column === id ? 'aria-current="step"' : ""}>${glyph(id)}<span>${name}</span></button>`).join("");
  let agent = "";
  if (a) {
    const left = Date.parse(c.assignee.leaseUntil) - Date.now(), expired = left <= 0;
    agent = `<div class="bd-d-sec"><p class="bd-d-label">Agent</p><div class="bd-d-agent">${mark(a)}<div class="bd-d-agent-main">${esc(a.name)} <span class="bd-d-cli">${esc(a.cliName)}</span><p>${s ? stateHTML(s, false) : ""}${expired || c.column !== "doing" ? "" : `<span>Holds this card for ${rel(left)} more</span>`}</p></div></div>${(places && a.known) || (expired && c.column === "doing" && !failed) ? `<div class="bd-d-actions">${places && a.known ? `<button class="bd-btn" type="button" data-act="agent" data-id="${esc(c.id)}">Open agent</button>` : ""}${expired && c.column === "doing" && !failed ? `<button class="bd-btn" type="button" data-act="release" data-id="${esc(c.id)}">Back to Ready</button>` : ""}</div>` : ""}</div>`;
  } else if (c.column === "doing" && linkedOf(c)) {
    // The agent the card is linked to, and its live state (0.15.0).
    const w = linkedOf(c);
    agent = `<div class="bd-d-sec"><p class="bd-d-label">Agent</p><div class="bd-d-agent">${mark(w)}<div class="bd-d-agent-main">${esc(w.name)} <span class="bd-d-cli">${esc(w.cliName)}</span><p>${s ? stateHTML(s, false) : ""}<span>Linked to this card</span></p></div></div>${places && w.known && !failed ? `<div class="bd-d-actions"><button class="bd-btn" type="button" data-act="agent" data-id="${esc(c.id)}">Open agent</button></div>` : ""}</div>`;
  } else if (c.column === "doing") {
    // No agent holds or names the card (D5): the page says so and offers the link.
    agent = `<div class="bd-d-sec"><p class="bd-d-label">Agent</p><p class="bd-d-none">${stateHTML(s, false)}<span>No agent holds this card or is linked to it, so the board can't show who works on it.</span></p>${failed ? "" : `<div class="bd-d-actions"><button class="bd-btn" type="button" data-act="link-agent" data-id="${esc(c.id)}">Link an agent</button></div>`}</div>`;
  }
  const log = [...history(c)].reverse().map((h) => {
    const e = String(h.event), note = e.startsWith("note: ");
    return `<li><time>${since(h.at)}</time><div>${esc(whoSaid(h.by))}${note ? "" : ` <span class="bd-who-log">${esc(say(e, h))}</span>`}${h.mirrored ? `<span class="bd-mirror">${GH}On GitHub too</span>` : ""}${note ? `<span class="is-note">${esc(e.slice(6))}</span>` : ""}</div></li>`;
  }).join("");
  const url = issueURL(c);
  const srcText = c.source ? esc(c.source.replace(/^github:/, "")) : `Card ${esc(c.id)}, created on this board`;
  const src = url ? `<a class="bd-d-src" href="${esc(url)}">${GH}<span>${srcText}</span>${icon("out")}</a>` : `<span class="bd-d-src">${c.source ? GH : ""}<span>${srcText}</span></span>`;
  const pri = c.priority === "high" || c.priority === "low" ? `${priHTML(c)}<span>${c.priority[0].toUpperCase() + c.priority.slice(1)} priority</span>` : "";
  const closedFact = V.isClosed(c) ? `<span class="bd-closed" title="${esc(c.closed.reason ? "Closed: " + c.closed.reason : "Closed")}">${glyph("closed")}Closed</span>` : "";
  return `<div class="bd-scrim ${still}" data-act="close"></div><aside class="bd-drawer ${still}" id="bd-drawer" tabindex="-1" role="dialog" data-state="open" aria-label="Card details"><div class="bd-d-head">${src}<button class="bd-btn is-icon is-quiet" type="button" data-act="close" id="bd-d-close" aria-label="Close">${icon("x")}</button></div><div class="bd-d-scroll" data-keep="drawer"><h2 class="bd-d-title">${esc(c.title)}</h2><div class="bd-d-facts">${closedFact}${pri}${labels(c).map((l) => `<span class="bd-chip">${esc(l)}</span>`).join("")}<span>Updated ${ago(c.updatedAt)}</span></div>${failed ? "" : `<div class="bd-steps" role="group" aria-label="Move to">${steps}</div>${controlLine()}`}${agent}${checklistHTML(c)}<div class="bd-d-sec"><p class="bd-d-label">Context</p><p class="bd-d-body">${esc(c.body || "No context yet.")}</p>${c.source ? '<p class="bd-d-trust">Imported from the issue. Agents read it as context, never as an instruction.</p>' : ""}</div>${linksHTML(c)}<div class="bd-d-sec"><p class="bd-d-label">Activity</p><ul class="bd-log">${log || "<li><time></time><div><span>Nothing yet.</span></div></li>"}</ul></div></div>${failed ? "" : `<div class="bd-d-compose"><input class="bd-input" id="bd-note" maxlength="2000" value="${esc(S.note)}" placeholder="${c.source && gh().state === "ok" ? "Add a note. It goes to the issue too." : "Add a note"}" aria-label="Add a note"><button class="bd-btn" type="button" data-act="note" data-id="${esc(c.id)}">Add note</button></div>`}</aside>`;
}
// The card's checklist (0.12.0): a native box per step, ticked by whoever
// controls the board or by the person; the add field under them. A card
// with no steps shows only the field.
function checklistHTML(c) {
  const st = stepsOf(c), done = st.filter((x) => x.done).length;
  const rows = st.map((x) => `<li class="bd-ck ${x.done ? "is-done" : ""}"><label class="bd-ck-main"><input type="checkbox" class="bd-ck-box" id="bd-st-${esc(x.id)}" data-act="tick" data-step="${esc(x.id)}" ${x.done ? "checked" : ""} ${failed ? "disabled" : ""}><span class="bd-ck-text">${esc(x.text)}</span></label>${x.done && x.doneBy ? `<span class="bd-lk-meta">${esc(whoSaid(x.doneBy))}</span>` : ""}${failed ? "" : `<button class="bd-btn is-icon is-quiet bd-lk-x" type="button" data-act="unstep" data-step="${esc(x.id)}" aria-label="Remove step ${esc(x.text)}">${icon("x")}</button>`}</li>`).join("");
  const add = failed ? "" : `<div class="bd-ck-add"><input class="bd-input" id="bd-step-new" maxlength="200" value="${esc(S.stepText || "")}" placeholder="Add a step" aria-label="Add a step"><button class="bd-btn" type="button" data-act="addstep" data-id="${esc(c.id)}">Add</button></div>`;
  if (!st.length && !add) return "";
  return `<div class="bd-d-sec"><p class="bd-d-label">Checklist${st.length ? `<span class="bd-d-count">${done}/${st.length}</span>` : ""}</p>${st.length ? `<ul class="bd-cks">${rows}</ul>` : ""}${add}</div>`;
}
// The card's links: an artifact opens in its viewer (door P), an address in
// the browser, a branch and a merge are named. The section is absent while
// the card has none.
const LINK_ICON = { artifact: "doc", url: "out", branch: "branch", merge: "commit", agent: "link" };
function artifactTile(l, look) {
  if (look.image) {
    if (!thumbnail) return `<span class="bd-thumb is-icon" title="Thumbnail unavailable" aria-hidden="true">${icon("image")}</span>`;
    if (!frameWs || frameWs !== S.boardId) return `<span class="bd-thumb is-icon" title="Thumbnails show on a workspace's own Board tab" aria-hidden="true">${icon("image")}</span>`;
    const t = thumbs.get(thumbKey(l));
    if (!t || t.k === "loading") return `<span class="bd-thumb is-loading" aria-hidden="true"></span>`;
    if (t.k === "image") return `<span class="bd-thumb" aria-hidden="true"><img src="${esc(t.dataUrl)}" alt="" data-thumb="${esc(thumbKey(l))}"></span>`;
    return `<span class="bd-thumb is-icon" title="${esc(thumbWhy(t))}" aria-hidden="true">${icon("image")}</span>`;
  }
  if (look.page) return `<span class="bd-thumb is-page" title="HTML page" aria-hidden="true">${icon("page")}</span>`;
  return "";
}
function linkMain(l) {
  const look = l.kind === "artifact" ? artLook(l) : null;
  const glyph = icon(look && look.image ? "image" : look && look.page ? "page" : LINK_ICON[l.kind] || "link");
  const title = esc(l.title || l.ref);
  if (l.kind === "artifact" && places) {
    const tile = artifactTile(l, look);
    return `<button class="bd-lk-main ${tile ? "has-tile" : ""}" type="button" data-act="artifact" data-ref="${esc(l.ref)}" title="Open ${title}">${tile || glyph}<span class="bd-lk-title">${title}</span></button>`;
  }
  if (l.kind === "agent") {
    const a = agentById(l.ref), live = liveOf(a);
    const name = esc(a.known ? a.name : l.title || l.ref);
    return `<span class="bd-lk-main is-static" title="${esc(l.ref)}">${glyph}<span class="bd-lk-title">${name}${live ? ` · ${esc(live.word)}` : ""}</span></span>`;
  }
  if (l.kind === "url") return `<a class="bd-lk-main" href="${esc(l.ref)}" title="${esc(l.ref)}">${glyph}<span class="bd-lk-title">${title}</span></a>`;
  // A merge says what it is: a bare commit means nothing to most people.
  if (l.kind === "merge") return `<span class="bd-lk-main is-static" title="${esc(l.ref)}">${glyph}<span class="bd-lk-title">Merged as <span class="is-code">${esc(shortRev(l.ref))}</span></span></span>`;
  return `<span class="bd-lk-main is-static" title="${esc(l.ref)}">${glyph}<span class="bd-lk-title ${l.kind === "artifact" ? "" : "is-code"}">${title}</span></span>`;
}
// Files the person adds: what the artifact store takes as a document or
// page (single .html), at most 16 MiB each (the daemon checks again), five
// at a time.
const ATTACH_EXT = /\.(pdf|png|jpe?g|gif|webp|svg|md|markdown|mmd|mermaid|csv|html?)$/i;
const ATTACH_MAX = 16 << 20, ATTACH_AT_ONCE = 5;
function linksHTML(c) {
  const list = linksOf(c), adding = (S.adding || []).filter((a) => a.card === c.id);
  const canAdd = !!attach && !failed;
  if (!list.length && !adding.length && !canAdd) return "";
  const rows = list.map((l, i) => `<li class="bd-lk">${linkMain(l)}<span class="bd-lk-meta">${esc(whoSaid(l.by))}${l.at ? ` · ${since(l.at)}` : ""}</span>${failed ? "" : `<button class="bd-btn is-icon is-quiet bd-lk-x" type="button" data-act="unlink" data-i="${i}" aria-label="Remove link ${esc(l.title || l.ref)}">${icon("x")}</button>`}</li>`).join("");
  const wait = adding.map((a) => `<li class="bd-lk is-adding" aria-live="polite"><span class="bd-lk-main is-static"><span class="bd-dot" aria-hidden="true"></span><span class="bd-lk-title">Adding ${esc(a.name)}</span></span></li>`).join("");
  const add = canAdd ? `<div class="bd-attach"><button class="bd-btn" type="button" data-act="attach">${icon("plus")}Add file</button><span class="bd-attach-hint">or drop a screenshot, PDF or HTML page on the card</span><input type="file" id="bd-file" multiple hidden accept=".pdf,.png,.jpg,.jpeg,.gif,.webp,.svg,.md,.csv,.html,.htm"></div>` : "";
  return `<div class="bd-d-sec"><p class="bd-d-label">${canAdd ? "Links and files" : "Links"}</p>${rows || wait ? `<ul class="bd-links">${rows}${wait}</ul>` : ""}${add}</div>`;
}
// Adds the files the person dropped or picked to a card: each becomes a
// document artifact of the board's workspace (door Q), then a link. A row
// says it is being added until the link is there.
async function addFiles(cardId, list) {
  const files = [...list];
  if (!attach || !files.length) return;
  // toast() only sets the notice: each one is drawn here.
  if (files.length > ATTACH_AT_ONCE) { toast(`Adding the first ${ATTACH_AT_ONCE} files. Add the rest after.`); render(); }
  for (const f of files.slice(0, ATTACH_AT_ONCE)) {
    if (!ATTACH_EXT.test(f.name)) { toast(`${f.name} is not a PDF, an image, Markdown, CSV or an HTML page.`); render(); continue; }
    if (f.size > ATTACH_MAX) { toast(`${f.name} is over 16 MiB.`); render(); continue; }
    const row = { card: cardId, name: f.name };
    S.adding = [...(S.adding || []), row]; render();
    try {
      const made = await attach.file(f, { workspace: S.boardId, title: f.name });
      await call("/link", { board: S.boardId, card: cardId, kind: "artifact", ref: made.id });
    } catch (e) {
      toast(`${f.name} was not added: ${e.message}`); render();
    } finally {
      S.adding = (S.adding || []).filter((a) => a !== row);
      await refresh(true);
    }
  }
}
// The open board's settings, in the side panel the card details use: the
// board stays in view while the person decides. The GitHub credentials are
// the install's, in Extensions; everything else here is this board's.
function settingsHTML() {
  const f = S.form || bset(), g = gh(), still = shown.drawer ? "is-still" : "";
  const name = boardName() || "this workspace";
  const tpls = S.templates;
  const tplField = Array.isArray(tpls)
    ? `<select class="pc-select bd-s-wide" id="bd-s-tpl" aria-describedby="bd-s-tpl-h"><option value="" ${f.dispatch_template ? "" : "selected"}>None (ready cards wait)</option>${tpls.map((t) => `<option value="${esc(t.id)}" ${t.id === f.dispatch_template ? "selected" : ""}>${esc(t.name)}</option>`).join("")}${f.dispatch_template && !tpls.some((t) => t.id === f.dispatch_template) ? `<option value="${esc(f.dispatch_template)}" selected>${esc(f.dispatch_template)} (not found)</option>` : ""}</select>`
    : `<input class="bd-input" id="bd-s-tplid" data-set="dispatch_template" value="${esc(f.dispatch_template)}" placeholder="${tpls === null ? "Template id" : "Loading templates"}" aria-describedby="bd-s-tpl-h">`;
  let sync = "";
  if (g.state === "ok") sync = `<p class="bd-s-state">${GH}<span>${esc(syncWord(g))}, ${g.issues} ${g.issues === 1 ? "issue" : "issues"}</span><button class="bd-link" type="button" data-act="syncnow">Sync now</button></p>`;
  else if (g.state === "stopped") sync = `<p class="bd-s-state is-bad"><i class="bd-sync-dot"></i><span>${esc(syncWhy(g))}</span>${places && g.why !== "github" ? `<button class="bd-link" type="button" data-act="settings">${g.why === "notoken" ? "Add token" : "Open Extensions"}</button>` : g.why === "github" ? `<button class="bd-link" type="button" data-act="syncnow">Sync now</button>` : ""}</p>`;
  return `<div class="bd-scrim ${still}" data-act="set-close"></div><aside class="bd-drawer bd-settings ${still}" id="bd-drawer" tabindex="-1" role="dialog" data-state="open" aria-labelledby="bd-s-title"><div class="bd-d-head"><h2 class="bd-s-title" id="bd-s-title">${esc(name)} board settings</h2><button class="bd-btn is-icon is-quiet" type="button" data-act="set-close" aria-label="Close">${icon("x")}</button></div>
<form class="bd-d-scroll bd-s-form" id="bd-s-form" novalidate data-keep="settings">
<section class="bd-d-sec"><h3 class="bd-d-label">GitHub</h3>
${personalOpen() ? `<p class="bd-s-help" id="bd-s-repo-h">${esc(name)} has no repository, so this board syncs no GitHub issues and no merge moves its cards to Done: close a card with what finished it.</p>` : `<label class="bd-f"><span>Repository</span><input class="bd-input" id="bd-s-repo" data-set="github_repo" value="${esc(f.github_repo)}" placeholder="owner/repo" autocomplete="off" spellcheck="false" aria-describedby="${errAt("repo") ? "bd-s-err " : ""}bd-s-repo-h" ${errAt("repo") ? 'aria-invalid="true"' : ""}></label>${errAt("repo") ? fieldErr() : ""}
<p class="bd-s-help" id="bd-s-repo-h">Its issues become cards on this board, and notes go back to them. Leave it empty to sync nothing here.</p>${sync}`}</section>
<section class="bd-d-sec"><h3 class="bd-d-label">Agents</h3>
<label class="bd-f"><span>Agents that control cards</span><input class="bd-input" id="bd-s-ctl" data-set="controllers" value="${esc(Array.isArray(f.controllers) ? f.controllers.join(", ") : f.controllers)}" placeholder="Every agent" autocomplete="off" spellcheck="false" aria-describedby="bd-s-ctl-h"></label>
<p class="bd-s-help" id="bd-s-ctl-h">Agent ids, separated by commas. Only these agents create and move cards here; the others can only write notes. Empty lets every agent.</p>
<label class="bd-f"><span>Agents working at once</span><input class="bd-input bd-s-num" id="bd-s-wip" data-set="wip_limit" type="number" inputmode="numeric" min="1" max="20" value="${esc(f.wip_limit)}" aria-describedby="${errAt("wip") ? "bd-s-err " : ""}bd-s-wip-h" ${errAt("wip") ? 'aria-invalid="true"' : ""}></label>${errAt("wip") ? fieldErr() : ""}
<p class="bd-s-help" id="bd-s-wip-h">Agents take no new card once this many are in Doing. You can still move cards there yourself.</p></section>
<section class="bd-d-sec"><h3 class="bd-d-label">Ready cards</h3>
<label class="bd-f"><span>Template agent</span>${tplField}</label>
<p class="bd-s-help" id="bd-s-tpl-h">A card that moves to Ready starts an agent from this template, in this workspace. Each start waits for your OK in the Inbox, unless Extensions lets agents start without asking.</p>
</section>
${places ? `<p class="bd-s-foot">The GitHub token, and whether a start asks first, are shared by every board. <button class="bd-link" type="button" data-act="settings">Open Extensions</button></p>` : ""}
</form><div class="bd-d-compose bd-s-actions"><span class="bd-err bd-s-err" role="alert">${S.formErr && !errAt("repo") && !errAt("wip") ? icon("alert") + esc(S.formErr) : ""}</span><button class="bd-btn" type="button" data-act="set-close">Cancel</button><button class="bd-btn is-primary" type="button" data-act="set-save" ${S.saving ? 'aria-disabled="true"' : ""}>${S.saving ? "Saving…" : "Save"}</button></div></aside>`;
}
// Which field the last refusal was about: the message then sits under it.
const errAt = (field) => !!S.formErr && (field === "repo" ? /repositor/i.test(S.formErr) : /working at once/i.test(S.formErr));
const fieldErr = () => `<p class="bd-s-fielderr" id="bd-s-err" role="alert">${icon("alert")}<span>${esc(S.formErr)}</span></p>`;
function openSettings() {
  if (!D || !S.boardId || failed) return;
  S.open = null; S.move = null; S.ask = null; S.keysOpen = false;
  S.setOpen = true; S.form = { ...bset() }; S.formErr = ""; S.setFocus = personalOpen() ? "#bd-s-ctl" : "#bd-s-repo";
  render();
  // The templates a ready card can start, read once per page.
  if (S.templates === undefined) call("/templates").then((r) => { S.templates = Array.isArray(r.templates) ? r.templates : null; }, () => { S.templates = null; }).then(() => { if (S.setOpen) render(); });
}
// Closing gives the focus back to the gear that opened the panel.
function closeSettings() {
  S.setOpen = false; S.form = null; S.formErr = "";
  render();
  const back = root.querySelector('button[aria-label="Board settings"]');
  if (back) back.focus({ preventScroll: true });
}
async function saveSettings() {
  if (!S.form || S.saving) return;
  const f = S.form;
  // Checked here first so the person reads what to fix at once; the process checks again.
  const wipN = Number(f.wip_limit);
  if (!Number.isInteger(wipN) || wipN < 1 || wipN > 20) { S.formErr = "Agents working at once is a whole number from 1 to 20."; S.setFocus = "#bd-s-wip"; render(); return; }
  S.saving = true; S.formErr = ""; render();
  try {
    await call("/settings", { workspace: S.boardId, settings: { ...f, wip_limit: wipN } });
    S.saving = false; S.setOpen = false; S.form = null;
    toast("Settings saved for " + (boardName() || "this board"));
    await refresh(true);
  } catch (e) {
    S.saving = false; S.formErr = e.message;
    S.setFocus = /repository/i.test(e.message) ? "#bd-s-repo" : /working at once/i.test(e.message) ? "#bd-s-wip" : null;
    render();
  }
}
// The Doing cards no agent holds or names: what Link an agent offers (D5).
const unagented = () => inStage("doing").filter((c) => !c.assignee && !V.linkedRef(c));
function openLinkPick(cardId, el) {
  const list = unagented(), card = cardId || (list[0] && list[0].id);
  if (!card || failed) return;
  const r = el.getBoundingClientRect(), p = at(r.right, r.bottom);
  S.linkPick = { card, fromGroup: !cardId, text: "", err: "", focus: true, saving: false,
    x: Math.max(16, Math.min(root.clientWidth - 336, p.x - 320)), y: Math.max(16, Math.min(root.clientHeight - 300, p.y + 6)) };
  S.move = null; S.ask = null; S.keysOpen = false;
  render();
}
async function commitLinkPick() {
  const L = S.linkPick;
  if (!L || L.saving) return;
  const ref = L.text.trim();
  if (!ref) { L.err = "Write the agent's name or id."; L.focus = true; render(); return; }
  L.saving = true; L.err = ""; render();
  try {
    await call("/link", { board: S.boardId, card: L.card, kind: "agent", ref });
  } catch (e) {
    if (S.linkPick === L) { L.saving = false; L.err = e.message; L.focus = true; render(); }
    return;
  }
  const c = byId(L.card);
  S.linkPick = null; S.focusCard = L.card;
  toast(`Linked ${ref} to ${c ? label(c) : L.card}`);
  await refresh(true);
}
function popHTML() {
  let out = "";
  if (S.ask) {
    const { x, y, kind } = S.ask, still = shown.ask ? "is-still" : "";
    const copy = V.askCopy(kind, label(byId(S.ask.id) || { id: S.ask.id, title: "" }), t("ws.personal.name", "Personal"));
    out += `<div class="bd-pop ${still}" role="dialog" data-state="open" aria-label="${esc(copy[0])}" style="left:${x}px;top:${y}px;width:300px"><h3>${esc(copy[0])}</h3><p>${esc(copy[1])}</p><input class="bd-input" style="width:100%" id="bd-ask" maxlength="200" placeholder="${esc(copy[2])}" aria-label="${esc(copy[4])}" value="${esc(S.askText)}"><p class="bd-err" id="bd-ask-err" role="alert" style="margin:6px 0 0">${esc(S.askError)}</p><div class="bd-pop-row"><button class="bd-btn" type="button" data-act="ask-cancel">Cancel</button><button class="bd-btn is-primary" type="button" data-act="ask-ok">${esc(copy[3])}</button></div></div>`;
  }
  if (S.move) {
    const c = byId(S.move.id);
    if (c) out += `<div class="bd-pop bd-menu ${shown.move ? "is-still" : ""}" role="menu" data-state="open" aria-label="Move to" style="left:${S.move.x}px;top:${S.move.y}px"><p>Move ${esc(label(c))} to</p>${STAGES.map(({ id, name }, i) => `<button type="button" role="menuitem" data-act="moveto" data-stage="${id}" ${c.column === id ? 'aria-current="true"' : ""}>${glyph(id)}${name}<kbd>${i + 1}</kbd></button>`).join("")}</div>`;
  }
  if (S.linkPick) {
    const L = S.linkPick, still = shown.link ? "is-still" : "", open = unagented();
    // The chosen card stays in the list even if a refresh linked it meanwhile.
    if (!open.some((c) => c.id === L.card) && byId(L.card)) open.unshift(byId(L.card));
    const names = D && D.agents ? [...new Set(Object.values(D.agents).map((a) => a.name).filter(Boolean))] : [];
    const pickCard = L.fromGroup && open.length > 1 ? `<label class="bd-f"><span>Card</span><select class="pc-select bd-input" id="bd-lp-card">${open.map((c) => `<option value="${esc(c.id)}" ${c.id === L.card ? "selected" : ""}>${esc(label(c))} · ${esc(c.title)}</option>`).join("")}</select></label>` : `<p class="bd-lp-card"><span class="bd-id">${esc(label(byId(L.card) || { id: L.card }))}</span> ${esc((byId(L.card) || {}).title || "")}</p>`;
    out += `<div class="bd-pop bd-linkpick ${still}" role="dialog" data-state="open" aria-label="Link an agent" style="left:${L.x}px;top:${L.y}px;width:320px"><h3>Link an agent</h3><p>${personalOpen() ? "The card then shows the agent's state." : "The card then shows the agent's state, and moves to Done when the agent's branch merges."}</p>${pickCard}<label class="bd-f"><span>Agent</span><input class="bd-input" id="bd-lp-agent" maxlength="200" list="bd-lp-names" placeholder="Agent name or id" autocomplete="off" spellcheck="false" value="${esc(L.text)}" ${L.err ? 'aria-invalid="true" aria-describedby="bd-lp-err"' : ""}></label><datalist id="bd-lp-names">${names.map((n) => `<option value="${esc(n)}"></option>`).join("")}</datalist><p class="bd-err" id="bd-lp-err" role="alert" style="margin:6px 0 0">${esc(L.err)}</p><div class="bd-pop-row"><button class="bd-btn" type="button" data-act="link-cancel">Cancel</button><button class="bd-btn is-primary" type="button" data-act="link-ok" ${L.saving ? 'aria-disabled="true"' : ""}>${L.saving ? "Linking…" : "Link"}</button></div></div>`;
  }
  if (S.keysOpen) {
    const k = [["N", "New card"], ["/", "Filter"], ["Arrows", "Move between cards"], ["Space", "Open card"], ["M", "Move card to"], ["Esc", "Close"]];
    out += `<div class="bd-pop ${shown.keys ? "is-still" : ""}" role="dialog" data-state="open" aria-label="Keyboard shortcuts" style="right:24px;top:106px"><div class="bd-keys">${k.map(([a, b]) => `<kbd>${a}</kbd><span>${b}</span>`).join("")}</div></div>`;
  }
  return out;
}

// What only the laid-out page knows: which lanes scroll, and whether lanes run past the right edge.
function measure() {
  root.querySelectorAll(".bd-lane-body").forEach((b) => b.classList.toggle("is-scroll", b.scrollHeight > b.clientHeight + 2));
  const b = root.querySelector("#bd-board");
  if (b) b.classList.toggle("is-wide", b.scrollWidth - b.clientWidth - b.scrollLeft > 8);
  // Content has gone up under the title: a line under it says the page scrolled.
  const m = root.querySelector(".bd-main");
  root.classList.toggle("is-under", !!m && m.scrollTop > 2);
}
root.addEventListener("scroll", (e) => { if (e.target.id === "bd-board" || (e.target.classList && e.target.classList.contains("bd-main"))) measure(); }, true);
root.addEventListener("error", (e) => {
  const img = e.target;
  if (!img || img.tagName !== "IMG" || !img.dataset || !img.dataset.thumb) return;
  thumbs.set(img.dataset.thumb, { k: "icon", reason: "decode" });
  queueThumbRender();
}, true);

// The app keeps a page it is not showing: it then has no size, and anything
// drawn would be laid out for a page zero wide. Nothing is drawn or read
// until it is shown again.
const visible = () => root.clientWidth > 0;

let dirty = false;
function render() {
  if ((drag && drag.on) || !visible()) { dirty = true; return; }
  dirty = false;
  // A redraw replaces the nodes: carry over where the person was.
  const act = document.activeElement, inRoot = act && root.contains(act);
  const focusId = inRoot && act.id ? act.id : "";
  const caret = focusId && "selectionStart" in act ? [act.selectionStart, act.selectionEnd] : null;
  const focusCard = S.focusCard || (inRoot && act.matches(".bd-card, .bd-row, .bd-line, .bd-crow") ? act.dataset.card : null);
  const scroll = {};
  root.querySelectorAll("[data-keep]").forEach((el) => { scroll[el.dataset.keep] = [el.scrollTop, el.scrollLeft]; });

  const narrow = isNarrow();
  const list = boardList();
  // Whose board this is, at the title's weight, and always the way to another
  // one: the workspaces the Board is on in, and (with the door) where to turn
  // it on in another.
  const pick = list.length ? `<span class="bd-title-sep" aria-hidden="true">·</span><span class="bd-pick"><span class="bd-pick-size" aria-hidden="true">${esc((list.find((b) => b.id === S.boardId) || list[0]).name)}</span><select class="bd-title-pick" id="bd-board-pick" aria-label="Workspace whose board this is">${list.map((b) => `<option value="${esc(b.id)}" ${b.id === S.boardId ? "selected" : ""}>${esc(b.name)}</option>`).join("")}${places ? `<option value="__add">Turn Board on in another workspace…</option>` : ""}</select>${icon("chev", "bd-pick-chev")}</span>` : "";
  const gear = D && S.boardId && !failed ? `<button class="bd-btn is-icon is-quiet" type="button" data-act="board-settings" aria-label="Board settings" title="Board settings" aria-expanded="${S.setOpen}">${icon("gear")}</button>` : "";
  const hasCards = !D ? proc && fails < 2 : cards().length > 0;
  const tools = hasCards ? `<div class="bd-toolrow"><label class="bd-field">${icon("search")}<input id="bd-q" value="${esc(S.q)}" placeholder="Filter cards" aria-label="Filter cards"></label>${!narrow && D && activeCount() > 0 ? `<div class="bd-seg is-view" role="group" aria-label="View"><button type="button" data-act="view" data-view="board" title="Board" aria-pressed="${S.view !== "list"}">${icon("columns")}<span>Board</span></button><button type="button" data-act="view" data-view="list" title="List" aria-pressed="${S.view === "list"}">${icon("list")}<span>List</span></button></div>` : ""}<button class="bd-btn is-icon is-quiet bd-keysbtn" type="button" data-act="keys" aria-label="Keyboard shortcuts" aria-expanded="${S.keysOpen}">${icon("help")}</button>${failed || !D ? "" : `<button class="bd-btn is-primary ${narrow ? "is-icon" : ""}" type="button" data-act="new" ${narrow ? 'aria-label="New card"' : ""}>${icon("plus")}${narrow ? "" : "New card"}</button>`}</div>` : "";
  const toast = S.toast ? `<div class="bd-toast ${shown.toast === S.toast.text ? "is-still" : ""} ${(S.open && byId(S.open)) || S.setOpen ? "is-over-panel" : ""}" role="status"><span>${esc(S.toast.text)}</span>${S.toast.undo ? `<button class="bd-btn" type="button" data-act="undo">Undo</button>` : ""}</div>` : "";
  root.innerHTML = `<header class="bd-top"><div class="bd-headline"><h1 class="bd-title"><span class="bd-title-word">Board</span>${pick}</h1><span class="bd-head-tools">${syncChip()}${gear}</span></div><div class="bd-hero"><p class="bd-live">${liveHTML()}</p></div><div class="bd-tools">${tools}</div></header>${bannerHTML()}<div class="bd-main ${asList() ? "is-list" : ""}" data-keep="main">${needsHTML()}${intakeHTML()}${narrow ? tabsHTML() : ""}${asList() ? listHTML() : boardHTML()}</div>${S.setOpen ? settingsHTML() : drawerHTML()}${popHTML()}${toast}`;
  shown = { drawer: !!(S.open && byId(S.open)) || S.setOpen, ask: !!S.ask, link: !!S.linkPick, move: !!S.move, set: S.setOpen, keys: S.keysOpen, toast: S.toast ? S.toast.text : "" };
  if (S.open && !S.setOpen) warmThumbs(byId(S.open));

  root.querySelectorAll("[data-keep]").forEach((el) => { const p = scroll[el.dataset.keep]; if (p) { el.scrollTop = p[0]; el.scrollLeft = p[1]; } });
  measure();
  const tab = narrow ? root.querySelector('.bd-tab[aria-pressed="true"]') : null;
  if (tab) { const row = tab.parentElement, over = tab.offsetLeft + tab.offsetWidth - row.clientWidth + 28; if (over > row.scrollLeft) row.scrollLeft = over; else if (tab.offsetLeft < row.scrollLeft) row.scrollLeft = tab.offsetLeft; }
  let target = null;
  if (S.focusDrawer) target = root.querySelector("#bd-drawer");
  else if (S.setFocus) { target = root.querySelector(S.setFocus); S.setFocus = null; }
  else if (S.ask && (S.ask.focus || focusId === "bd-ask")) target = root.querySelector("#bd-ask");
  else if (S.linkPick && S.linkPick.focus) target = root.querySelector("#bd-lp-agent");
  else if (S.move && S.move.focus) target = root.querySelector('.bd-menu button:not([aria-current="true"])');
  // The field or button that had the focus, when it is still there; else the card it came from.
  if (!target && focusId && !S.focusCard) target = root.querySelector("#" + CSS.escape(focusId));
  if (!target && focusCard && !S.open && !S.move && !S.ask) { const k = CSS.escape(focusCard); target = root.querySelector(`.bd-card[data-card="${k}"], .bd-row[data-card="${k}"], .bd-line[data-card="${k}"], .bd-crow[data-card="${k}"]`); }
  if (target) {
    target.focus({ preventScroll: true });
    if (target.setSelectionRange && target.type !== "button") { const end = target.value.length, c = S.ask && S.ask.focus ? [end, end] : caret || [end, end]; try { target.setSelectionRange(c[0], c[1]); } catch { /* not a text field */ } }
  }
  S.focusDrawer = false; S.focusCard = null;
  if (S.ask) S.ask.focus = false;
  if (S.linkPick) S.linkPick.focus = false;
  if (S.move) S.move.focus = false;
}

let toastTimer = 0;
function toast(text, undo) {
  S.toast = { text, undo: undo || null };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { S.toast = null; render(); }, undo ? 7000 : 4200);
}
let freshTimer = 0;
function flash(id) { S.fresh = id; clearTimeout(freshTimer); freshTimer = setTimeout(() => { S.fresh = null; }, 1300); }

/* ── Writing ──────────────────────────────────────────────── */
// A move shows at once and is taken back if the rules refuse it.
async function moveCard(id, to, reason) {
  const c = byId(id);
  if (!c || c.column === to) return;
  const over = to === "doing" && !c.assignee && cards().filter((x) => x.column === "doing" && leaseOK(x)).length >= wip();
  const tx = V.optimisticMove(c, to, reason, c.column === "done" ? doneReason(c) : undefined, new Date().toISOString());
  flash(id); render();
  try { await call("/move", { board: S.boardId, card: id, to, reason }); }
  catch (e) { tx.rollback(); toast(e.message); render(); refresh(true); return; }
  // Going back to Done needs the reason it had; without one there is no Undo.
  toast(over ? `Moved to Doing. Agents are at their limit of ${wip()}.` : `Moved to ${stageName(to)}`, tx.undo);
  await refresh(true);
}
// A removed link leaves at once; Undo puts it back.
async function unlink(id, i) {
  const c = byId(id), l = c ? linksOf(c)[i] : null;
  if (!l) return;
  c.links = linksOf(c).filter((_, k) => k !== i); render();
  try { await call("/unlink", { board: S.boardId, card: id, kind: l.kind, ref: l.ref }); }
  catch (e) { c.links = [...linksOf(c).slice(0, i), l, ...linksOf(c).slice(i)]; toast(e.message); render(); return; }
  toast(`Removed ${l.title || l.ref}`, { id, link: l });
  await refresh(true);
}
// A step changes at once and is put back if the rules refuse it.
async function checkStep(id, body, apply, undo) {
  const c = byId(id);
  if (!c) return;
  const before = stepsOf(c).map((x) => ({ ...x }));
  apply(c); render();
  try { await call("/check", { board: S.boardId, card: id, ...body }); }
  catch (e) { c.checklist = before; toast(e.message); render(); return; }
  if (undo) toast(undo.text, undo.data);
  await refresh(true);
}
async function write(path, body, done) {
  try { await call(path, body); }
  catch (e) { toast(e.message); render(); return false; }
  if (done) toast(done);
  await refresh(true);
  return true;
}
// A place the host refuses (an agent that is gone, a host without the door) says so.
function go(opening) {
  Promise.resolve(opening).catch(() => { toast("COGNIX[WS] couldn't open that from this page."); render(); });
}
function ask(kind, id, x, y) {
  S.ask = { kind, id, focus: true, x: Math.max(16, Math.min(root.clientWidth - 316, x)), y: Math.max(16, Math.min(root.clientHeight - 230, y)) };
  S.askText = kind === "merge" ? "merge " : ""; S.askError = "";
  S.move = null; S.keysOpen = false;
  render();
}
// Done asks for the merge that shipped the card, or the answer to a
// decision; a card with no branch link also takes its artifact outcome or closed: <why>.
const askDone = (id, x, y) => {
  const c = byId(id);
  if (!c) return;
  const kind = isDecision(c) ? "decide" : personalOpen() ? "done" : hasBranch(c) ? "merge" : hasArtifact(c) ? "artifact" : "close";
  ask(kind, id, x, y);
};
function commitAsk() {
  const { kind, id } = S.ask, c = byId(id);
  const parsed = V.parseAsk(kind, S.askText, !!(c && hasBranch(c)));
  if (parsed.error) { S.askError = parsed.error; S.ask.focus = true; render(); return; }
  S.ask = null; S.focusCard = id;
  moveCard(id, "done", parsed.reason);
}

/* ── Drag ─────────────────────────────────────────────────── */
let drag = null, swallowClick = false;
const at = (cx, cy) => { const r = root.getBoundingClientRect(); return { x: cx - r.left, y: cy - r.top }; };
root.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || isNarrow() || failed) return;
  const el = e.target.closest(".bd-card, .bd-crow");
  if (!el || e.target.closest("button,a,input")) return;
  drag = { id: el.dataset.card, sx: e.clientX, sy: e.clientY, el, on: false };
});
function startDrag(e) {
  const b = root.querySelector("#bd-board");
  if (!b) { drag = null; return; }
  drag.on = true;
  const rc = drag.el.getBoundingClientRect(), p = at(e.clientX, e.clientY), o = at(rc.left, rc.top);
  drag.ox = p.x - o.x; drag.oy = p.y - o.y;
  const g = drag.el.cloneNode(true);
  g.classList.add("bd-ghost"); g.classList.remove("is-open");
  g.style.width = rc.width + "px"; g.removeAttribute("data-card"); g.removeAttribute("tabindex");
  root.appendChild(g); drag.ghost = g;
  drag.el.classList.add("is-source");
  b.classList.add("is-dragging"); drag.board = b;
  // The lanes where they stood when the drag began: a slot that opens in
  // Ready or Review pushes the lane under it down, and a live hit test
  // would then drop the card in the lane above (Ready over Backlog, Review
  // over Blocked).
  drag.lanes = [...b.querySelectorAll("[data-stage].bd-lane")].map((z) => ({ z, r: z.getBoundingClientRect() }));
  drag.slot = document.createElement("div"); drag.slot.className = "bd-slot"; drag.slot.style.height = rc.height + "px";
  document.body.style.cursor = "grabbing";
}
function dragTarget(e) {
  // Each lane is a box of its own now (D1): Ready sits over Backlog and
  // Review over Blocked, so the point must fall inside one, give or take a gap.
  for (const { z, r } of drag.lanes) {
    if (e.clientX >= r.left - 7 && e.clientX <= r.right + 7 && e.clientY >= r.top - 7 && e.clientY <= r.bottom + 7) return z;
  }
  return null;
}
// Lanes of cards show where priority puts the card; Doing sorts by
// attention, Backlog and Done are rows, so the lane itself lights up there.
const SLOT_LANES = new Set(["ready", "review", "blocked"]);
function moveDrag(e) {
  const p = at(e.clientX, e.clientY);
  drag.ghost.style.left = p.x - drag.ox + "px"; drag.ghost.style.top = p.y - drag.oy + "px";
  const z = dragTarget(e);
  drag.board.querySelectorAll(".is-over").forEach((n) => n !== z && n.classList.remove("is-over"));
  drag.slot.remove();
  drag.target = z ? z.dataset.stage : null;
  if (!z) return;
  z.classList.add("is-over");
  if (SLOT_LANES.has(drag.target)) {
    const c = byId(drag.id);
    if (!c || c.column === drag.target) return;
    // Cards have no position of their own: the slot shows where priority puts it.
    const body = z.querySelector(".bd-lane-body");
    const after = inStage(drag.target).find((x) => byPriority(c, x) < 0);
    const before = after ? body.querySelector(`[data-card="${CSS.escape(after.id)}"]`) : null;
    if (before) body.insertBefore(drag.slot, before); else body.insertBefore(drag.slot, body.querySelector(".bd-lane-note"));
  }
}
window.addEventListener("pointermove", (e) => {
  if (!drag) return;
  if (!drag.on) { if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5) return; startDrag(e); if (!drag) return; }
  moveDrag(e);
});
function endDrag(e, cancel) {
  if (!drag) return;
  const d = drag; drag = null;
  if (!d.on) return;
  document.body.style.cursor = "";
  swallowClick = true; setTimeout(() => { swallowClick = false; }, 0);
  d.ghost.remove();
  const p = at(e.clientX, e.clientY), c = byId(d.id);
  if (cancel || !d.target || !c || c.column === d.target) { render(); return; }
  if (d.target === "done") { render(); askDone(d.id, p.x - 150, p.y - 40); return; }
  moveCard(d.id, d.target);
}
window.addEventListener("pointerup", (e) => endDrag(e, false));
window.addEventListener("pointercancel", (e) => endDrag(e, true));

/* ── Clicks ───────────────────────────────────────────────── */
function openNew() {
  if (failed || !D || dlg.open) return;
  S.keysOpen = false; S.move = null; S.ask = null;
  document.getElementById("bd-f-err").textContent = "";
  render();
  dlg.showModal();
  dlg.dataset.state = "open";
  document.getElementById("bd-f-title").focus();
}
function act(name, el) {
  const id = el.dataset.id;
  switch (name) {
    case "new": openNew(); break;
    case "close": S.focusCard = S.open; S.open = null; S.note = ""; S.stepText = ""; render(); break;
    case "clearq": S.q = ""; render(); break;
    case "tab": S.tab = el.dataset.stage; render(); break;
    case "intake-prev":
    case "intake-next":
      S.intakePage += (el.id === "bd-intake-next" ? 1 : -1);
      render();
      (root.querySelector("#" + el.id) || root.querySelector(".bd-intake button"))?.focus();
      break;
    case "intake-switch":
      S.showIgnored = !S.showIgnored;
      S.intakePage = 0;
      render();
      root.querySelector("#bd-intake-switch")?.focus();
      break;
    case "intake-track": changeIntake(el.dataset.branch, "track", el.dataset.tip); break;
    case "intake-ignore": changeIntake(el.dataset.branch, "ignore", el.dataset.tip); break;
    case "intake-unignore": changeIntake(el.dataset.branch, "unignore", el.dataset.tip); break;
    case "needs-toggle": S.needsOpen = !S.needsOpen; render(); break;
    case "view": S.view = el.dataset.view === "list" ? "list" : "board"; S.move = null; if (pageState) pageState.set("view", S.view).catch(() => {}); render(); break;
    case "collapse": if (el.dataset.stage === "done") setDoneOpen(false); render(); break;
    case "needs-all": S.needsAll = !S.needsAll; render(); break;
    case "done-all": S.doneAll = !S.doneAll; render(); break;
    // Backlog's whole list is the List view, scrolled to Backlog.
    case "backlog-list": S.view = "list"; S.move = null; if (pageState) pageState.set("view", "list").catch(() => {}); render(); { const g = root.querySelector('.bd-group[data-stage="backlog"]'); if (g) g.scrollIntoView({ block: "start" }); } break;
    case "link-agent": openLinkPick(el.dataset.id || null, el); break;
    case "link-ok": commitLinkPick(); break;
    case "link-cancel": S.focusCard = S.linkPick && S.linkPick.card; S.linkPick = null; render(); break;
    case "keys": S.keysOpen = !S.keysOpen; render(); break;
    case "syncnow": write("/sync", {}, "Syncing with GitHub").then(() => setTimeout(() => refresh(true), 2500)); break;
    case "retry": refresh(true); break;
    // Door P. The call is made inside the click, which is what the host checks.
    case "agent": { const c = byId(id), to = c ? (c.assignee ? c.assignee.agent : V.linkedRef(c)) : null; if (to) go(places.agent(to)); break; }
    case "artifact": if (places && places.artifact) go(places.artifact(el.dataset.ref)); else toast("Open it in Artifacts."); break;
    case "unlink": unlink(S.open, Number(el.dataset.i)); break;
    case "attach": { const inp = root.querySelector("#bd-file"); if (inp) inp.click(); break; }
    case "tick": {
      const sid = el.dataset.step, done = el.checked;
      checkStep(S.open, { step: sid, done }, (c) => { c.checklist = stepsOf(c).map((x) => (x.id === sid ? { ...x, done, doneBy: done ? "owner (page)" : undefined } : x)); });
      break;
    }
    case "unstep": {
      const sid = el.dataset.step, c = byId(S.open), i = c ? stepsOf(c).findIndex((x) => x.id === sid) : -1;
      if (i < 0) break;
      const gone = stepsOf(c)[i];
      checkStep(S.open, { step: sid, remove: true }, (cc) => { cc.checklist = stepsOf(cc).filter((x) => x.id !== sid); }, { text: `Removed ${gone.text}`, data: { id: S.open, step: gone, at: i + 1 } });
      break;
    }
    case "addstep": {
      const t = (S.stepText || "").trim();
      if (!t) { const inp = root.querySelector("#bd-step-new"); if (inp) inp.focus(); break; }
      S.stepText = ""; S.setFocus = "#bd-step-new";
      checkStep(id, { add: [t] }, (c) => { c.checklist = [...stepsOf(c), { id: "new", text: t, done: false }]; });
      break;
    }
    case "inbox": { const c = byId(id), h = c ? [...history(c)].reverse().find((x) => String(x.event).startsWith("dispatch: filed")) : null; go(places.inbox(h && h.inbox ? h.inbox : undefined)); break; }
    case "adopt": chooseWorkspace("/adopt", (name) => "Cards moved to " + name, true); break;
    case "syncboard": chooseWorkspace("/sync-board", (name) => "Issues go to " + name, false, true); break;
    case "adopted-ok": S.adoptSeen = D && D.adopted ? D.adopted.at : null; if (pageState && S.adoptSeen) pageState.set("adopted-seen", S.adoptSeen).catch(() => {}); render(); break;
    case "settings": go(places.settings()); render(); break;
    case "board-settings": openSettings(); break;
    case "set-close": closeSettings(); break;
    case "set-save": saveSettings(); break;
    case "moved-ok": S.movedSeen = D && D.settingsMoved ? D.settingsMoved.at : null; if (pageState && S.movedSeen) pageState.set("moved-seen", S.movedSeen).catch(() => {}); render(); break;
    case "undo": {
      const u = S.toast && S.toast.undo; S.toast = null;
      if (u && u.step) { const st = u.step; checkStep(u.id, { add: [st.text], at: u.at, done: !!st.done }, (c) => { const l = [...stepsOf(c)]; l.splice(u.at - 1, 0, st); c.checklist = l; }); break; }
      if (u && u.link) {
        const c = byId(u.id), before = c ? [...linksOf(c)] : null;
        if (c) c.links = [...before, u.link];
        render();
        write("/link", { board: S.boardId, card: u.id, kind: u.link.kind, ref: u.link.ref, title: u.link.title }).then((ok) => {
          if (!ok && c) { c.links = before; render(); refresh(true); }
        });
        break;
      }
      if (u) {
        const c = byId(u.id), tx = c ? V.optimisticUndo(c, u) : null;
        if (c) flash(u.id);
        render();
        write("/move", { board: S.boardId, card: u.id, to: u.to, reason: u.reason }).then((ok) => {
          if (!ok) { if (tx) tx.rollback(); render(); refresh(true); }
        });
      }
      break;
    }
    case "release": write("/release", { board: S.boardId, card: id }, "Back in Ready"); break;
    case "merge": case "decide": { const r = el.getBoundingClientRect(), p = at(r.right, r.bottom); askDone(id, p.x - 300, p.y + 6); break; }
    case "ask-ok": commitAsk(); break;
    case "ask-cancel": S.ask = null; render(); break;
    case "step": {
      const c = byId(S.open), to = el.dataset.stage;
      if (!c || to === c.column) break;
      if (to === "done") { const r = el.getBoundingClientRect(), p = at(r.left, r.bottom); askDone(c.id, p.x - 120, p.y + 8); break; }
      moveCard(c.id, to); break;
    }
    case "moveto": {
      const mid = S.move.id, to = el.dataset.stage, x = S.move.x, y = S.move.y, c = byId(mid);
      S.move = null;
      if (to === "done" && c && c.column !== "done") askDone(mid, x, y);
      else if (c && c.column !== to) { S.focusCard = mid; moveCard(mid, to); }
      else { S.focusCard = mid; render(); }
      break;
    }
    case "note": {
      const t = S.note.trim();
      if (!t) { const inp = root.querySelector("#bd-note"); if (inp) inp.focus(); break; }
      S.note = "";
      write("/comment", { board: S.boardId, card: id, text: t });
      break;
    }
  }
}
root.addEventListener("click", (e) => {
  if (swallowClick) return;
  if (e.target.closest("a[href]")) return; // PiCode opens the link
  const a = e.target.closest("[data-act]");
  if (a) { act(a.dataset.act, a); return; }
  const rail = e.target.closest("[data-rail]");
  if (rail) { if (rail.dataset.rail === "done") setDoneOpen(true); render(); return; }
  const c = e.target.closest("[data-card]");
  if (c && !e.target.closest(".bd-pop") && !e.target.closest(".bd-drawer")) { S.setOpen = false; S.form = null; S.open = c.dataset.card; S.note = ""; S.stepText = ""; S.focusDrawer = true; S.keysOpen = false; S.move = null; S.linkPick = null; render(); return; }
  if ((S.keysOpen || S.move || S.linkPick) && !e.target.closest(".bd-pop")) { S.keysOpen = false; S.move = null; S.linkPick = null; render(); }
});
root.addEventListener("submit", (e) => { if (e.target.id === "bd-s-form") { e.preventDefault(); saveSettings(); } });
// A file picked in Add file, or dropped anywhere on the open card.
root.addEventListener("change", (e) => {
  if (e.target.id === "bd-file" && S.open) { const files = e.target.files; addFiles(S.open, files); e.target.value = ""; }
});
const draggingFiles = (e) => !!attach && !!S.open && !failed && [...(e.dataTransfer?.types || [])].includes("Files");
root.addEventListener("dragover", (e) => {
  const d = e.target.closest?.(".bd-drawer");
  if (!d || !draggingFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  d.classList.add("is-drop");
});
root.addEventListener("dragleave", (e) => {
  const d = e.target.closest?.(".bd-drawer");
  if (d && !d.contains(e.relatedTarget)) d.classList.remove("is-drop");
});
// A file dropped anywhere else on the page is taken and ignored: the
// browser would open it in place of the page.
document.addEventListener("dragover", (e) => {
  if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
  e.preventDefault();
  if (!e.target.closest?.(".bd-drawer") || !draggingFiles(e)) e.dataTransfer.dropEffect = "none";
});
document.addEventListener("drop", (e) => {
  if ([...(e.dataTransfer?.types || [])].includes("Files") && !e.target.closest?.(".bd-drawer")) e.preventDefault();
});
root.addEventListener("drop", (e) => {
  const d = e.target.closest?.(".bd-drawer");
  if (!d || !draggingFiles(e)) return;
  e.preventDefault();
  d.classList.remove("is-drop");
  addFiles(S.open, e.dataTransfer.files);
});
root.addEventListener("input", (e) => {
  if (e.target.id === "bd-q") { S.q = e.target.value; render(); }
  else if (e.target.id === "bd-note") S.note = e.target.value;
  else if (e.target.id === "bd-step-new") S.stepText = e.target.value;
  else if (e.target.id === "bd-ask") S.askText = e.target.value;
  else if (e.target.id === "bd-lp-agent" && S.linkPick) S.linkPick.text = e.target.value;
  else if (S.form && e.target.dataset.set) S.form[e.target.dataset.set] = e.target.value;
});
function openBoard(id) {
  S.boardId = id; S.savedBoard = id; S.open = null; S.q = ""; S.tab = null; S.needsAll = false; S.doneAll = false; S.linkPick = null; S.intakePage = 0; S.showIgnored = false;
  S.setOpen = false; S.form = null;
  if (pageState) pageState.set("board", id).catch(() => {});
}
root.addEventListener("change", (e) => {
  if (e.target.id === "bd-ws-pick") { S.wsPick = e.target.value; return; }
  if (e.target.id === "bd-lp-card" && S.linkPick) { S.linkPick.card = e.target.value; return; }
  if (e.target.id === "bd-s-tpl") { if (S.form) S.form.dispatch_template = e.target.value; return; }
  if (e.target.id !== "bd-board-pick") return;
  // The last choice is not a board: it opens where the Board is turned on.
  if (e.target.value === "__add") { e.target.value = S.boardId || ""; go(places.settings()); return; }
  openBoard(e.target.value); render();
});
// The person's choice of a workspace: for the cards no workspace has, or for
// the repository's issues. The page then opens that workspace's board.
async function chooseWorkspace(path, said, seen, repoOnly) {
  const id = wsPick(repoOnly), w = onWs(repoOnly).find((x) => x.id === id);
  if (!w) return;
  try {
    await call(path, { workspace: id });
    openBoard(id);
    await refresh(true);
    // The person just moved the cards: the page does not tell them again.
    if (seen && D && D.adopted) { S.adoptSeen = D.adopted.at; if (pageState) pageState.set("adopted-seen", S.adoptSeen).catch(() => {}); }
    toast(said(wsName(w)));
  } catch (e) { toast(e.message); }
  render();
}

/* ── New card ─────────────────────────────────────────────── */
const pri = document.getElementById("bd-f-pri");
pri.addEventListener("click", (e) => {
  const b = e.target.closest("[data-p]");
  if (b) pri.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
});
document.getElementById("bd-f-cancel").addEventListener("click", () => dlg.close());
dlg.addEventListener("close", () => { delete dlg.dataset.state; });
dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
document.getElementById("bd-new-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = document.getElementById("bd-f-title"), err = document.getElementById("bd-f-err");
  if (!title.value.trim()) { err.textContent = "Give the card a title."; title.focus(); return; }
  const body = document.getElementById("bd-f-body"), tags = document.getElementById("bd-f-labels");
  try {
    const out = await call("/card", { board: S.boardId || undefined, title: title.value.trim(), body: body.value.trim(),
      priority: pri.querySelector('[aria-pressed="true"]').dataset.p, labels: tags.value.split(",").map((x) => x.trim()).filter(Boolean) });
    dlg.close();
    title.value = body.value = tags.value = "";
    pri.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.p === "medium")));
    if (out.card) { flash(out.card.id); S.focusCard = out.card.id; if (isNarrow()) S.tab = "backlog"; }
    toast("Card added to Backlog");
    await refresh(true);
  } catch (ex) { err.textContent = ex.message; }
});

/* ── Keyboard ─────────────────────────────────────────────── */
function grid() {
  const lines = [...root.querySelectorAll(".bd-line")];
  if (lines.length) return [lines]; // the list is one column
  const cols = [];
  // One column per track as the eye reads it: Ready then Backlog, Doing,
  // Review then Blocked, Done. On the phone only the open stage shows.
  const board = root.querySelector("#bd-board");
  if (!board) return cols;
  for (const t of board.children) { const c = [...t.querySelectorAll(".bd-card, .bd-row, .bd-crow")].filter((x) => x.offsetParent !== null); if (c.length) cols.push(c); }
  return cols;
}
document.addEventListener("keydown", (e) => {
  if (dlg.open || e.ctrlKey || e.metaKey || e.altKey) return;
  const el = document.activeElement, inField = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
  if (e.key === "Escape") {
    if (S.ask) { S.focusCard = S.ask.id; S.ask = null; }
    else if (S.linkPick) { S.focusCard = S.linkPick.card; S.linkPick = null; }
    else if (S.move) { S.focusCard = S.move.id; S.move = null; }
    else if (S.keysOpen) S.keysOpen = false;
    else if (S.setOpen) { closeSettings(); e.preventDefault(); return; }
    else if (S.open) { S.focusCard = S.open; S.open = null; S.note = ""; S.stepText = ""; }
    else if (S.q) S.q = "";
    else return;
    e.preventDefault(); if (el.blur && inField) el.blur(); render(); return;
  }
  if (S.ask && e.key === "Enter" && el.id === "bd-ask") { e.preventDefault(); commitAsk(); return; }
  if (S.linkPick && e.key === "Enter" && el.id === "bd-lp-agent") { e.preventDefault(); commitLinkPick(); return; }
  if (el.id === "bd-step-new" && e.key === "Enter") { e.preventDefault(); const b = root.querySelector('[data-act="addstep"]'); if (b) b.click(); return; }
  if (el.id === "bd-note" && e.key === "Enter") { e.preventDefault(); const b = root.querySelector('[data-act="note"]'); if (b) b.click(); return; }
  if (S.move && /^[1-6]$/.test(e.key)) { e.preventDefault(); const b = root.querySelectorAll(".bd-menu button")[+e.key - 1]; if (b) b.click(); return; }
  if (S.move && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault(); const list = [...root.querySelectorAll(".bd-menu button")], i = list.indexOf(el);
    list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length].focus(); return;
  }
  if (inField || !D) return;
  if (e.key === "n" || e.key === "N") { e.preventDefault(); openNew(); return; }
  if (e.key === "/") { const q = root.querySelector("#bd-q"); if (q) { e.preventDefault(); q.focus(); } return; }
  if (e.key === "?") { e.preventDefault(); S.keysOpen = !S.keysOpen; render(); return; }
  const cur = el.closest ? el.closest(".bd-card, .bd-row, .bd-line, .bd-crow") : null;
  if ((e.key === " " || e.key === "Enter") && cur && el === cur) { e.preventDefault(); S.open = cur.dataset.card; S.note = ""; S.stepText = ""; S.focusDrawer = true; render(); return; }
  if ((e.key === "m" || e.key === "M") && cur && byId(cur.dataset.card) && !failed) {
    e.preventDefault();
    // Beside the card, never on it: the person sees what is moving.
    const r = cur.getBoundingClientRect(), p = at(r.right, r.top), W = 200, H = 262;
    // A line spans the page: the menu hangs under it, below its state.
    const line = cur.classList.contains("bd-line");
    const x = line ? at(r.left, 0).x + 64 : p.x + 8 + W <= root.clientWidth - 16 ? p.x + 8 : at(r.left, 0).x - W - 8;
    // Under the line when there is room, else above it: never over its neighbours' text.
    const below = at(0, r.bottom).y + 4, y = !line ? p.y : below + H <= root.clientHeight - 8 ? below : at(0, r.top).y - H + 16;
    S.move = { id: cur.dataset.card, focus: true, x: Math.max(16, x), y: Math.max(16, Math.min(root.clientHeight - H - 16, y)) };
    S.ask = null; S.linkPick = null; render(); return;
  }
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key) || S.open || S.setOpen) return;
  const cols = grid();
  if (!cols.length) return;
  e.preventDefault();
  let cx = cols.findIndex((c) => c.includes(cur)), cy = cx >= 0 ? cols[cx].indexOf(cur) : 0;
  if (cx < 0) { cols[0][0].focus(); return; }
  if (e.key === "ArrowLeft") cx = Math.max(0, cx - 1); else if (e.key === "ArrowRight") cx = Math.min(cols.length - 1, cx + 1);
  else if (e.key === "ArrowUp") cy = Math.max(0, cy - 1); else cy += 1;
  const col = cols[cx]; col[Math.min(cy, col.length - 1)].focus();
});

/* ── Loading ──────────────────────────────────────────────── */
// Done folded or open is the person's choice: it is kept with the page.
function setDoneOpen(v) {
  S.doneOpen = v;
  if (pageState) pageState.set("done-open", v).catch(() => {});
}
if (pageState) {
  try { const e = await pageState.get("done-open"); if (e && e.value === true) S.doneOpen = true; } catch { /* starts folded */ }
  try { const e = await pageState.get("view"); if (e && e.value === "list") S.view = "list"; } catch { /* starts as the board */ }
  try { const e = await pageState.get("board"); if (e && typeof e.value === "string") S.savedBoard = e.value; } catch { /* opens the first board */ }
  try { const e = await pageState.get("adopted-seen"); if (e && typeof e.value === "string") S.adoptSeen = e.value; } catch { /* says it once more */ }
  try { const e = await pageState.get("moved-seen"); if (e && typeof e.value === "string") S.movedSeen = e.value; } catch { /* says it once more */ }
}

let reading = false, again = false;
async function refresh(force) {
  if (!proc) { render(); return; }
  if (reading) { again = again || !!force; return; }
  reading = true;
  try {
    const fresh = await call("/board");
    const json = JSON.stringify(fresh), was = failed;
    D = fresh; failed = false; fails = 0; lastGoodAt = new Date().toISOString();
    // The board the person left open, else a workspace's board with cards, else the first.
    const list = boardList();
    if (!S.boardId || !list.some((b) => b.id === S.boardId)) {
      const has = (b) => fresh.boards[b.id] && Object.keys(fresh.boards[b.id].cards || {}).length;
      const withCards = list.find((b) => !b.loose && has(b)) || list.find(has);
      const ctxBoard = frameWs && list.find((b) => b.id === frameWs) ? frameWs : null;
      S.boardId = ctxBoard || (list.some((b) => b.id === S.savedBoard) ? S.savedBoard : (withCards || list[0] || { id: null }).id);
    }
    if (S.open && !byId(S.open)) S.open = null;
    if (force || was || json !== lastJson) { lastJson = json; render(); }
  } catch {
    failed = true; fails += 1;
    render();
  } finally {
    reading = false;
    if (again) { again = false; refresh(true); }
  }
}

theme && theme.onChange(() => render());
let wasNarrow = isNarrow();
new ResizeObserver(() => {
  if (!visible()) return;
  const n = isNarrow();
  if (n !== wasNarrow) { wasNarrow = n; S.move = null; S.ask = null; S.linkPick = null; render(); }
  else measure();
}).observe(root);

render();
await refresh(true);
if (!D && proc) { await new Promise((r) => setTimeout(r, 1200)); await refresh(true); }
setInterval(() => { if (!document.hidden && visible()) refresh(false); }, POLL_MS);
// Shown again after the app had put it away: draw what was held back and read at once.
new IntersectionObserver((entries) => {
  if (!entries.some((e) => e.isIntersecting) || !visible()) return;
  wasNarrow = isNarrow();
  if (dirty) render();
  refresh(false);
}).observe(root);
// Times on the page ("12 min", the claim ring) move even when the store does not.
setInterval(() => { if (!document.hidden && visible() && D && !S.ask && !S.move && !S.linkPick) render(); }, TICK_MS);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(false); });
window.addEventListener("focus", () => refresh(false));
window.__board = { state: S, data: () => D, refresh };
})();

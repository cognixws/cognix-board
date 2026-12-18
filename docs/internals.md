# Board internals

How the Board is built, for people changing it. The decision tables named
below (`docs/plans/…`) live in the COGNIX[WS] repository, where the Board
was developed until 0.14.0; each one is also a test file here.

The Board started as the reference extension for the board project: a work queue operated by agents.
Boards, cards, atomic claims with leases, column rules and a provider sync
skeleton. Install it from this folder to try the contract before any core
commitment.

## What it contains

| File | Does |
|---|---|
| `picode-extension.json` | Manifest (apiVersion 32, 0.25.0): `board` capability (10 tools), its database's migrations (`storage`), own page (also a workspace page entry, with its Apps tile kept), background process, three install settings (the GitHub token, the API base and Dispatch without asking; the rest is each board's); asks for `agents:read` so a card shows its agent's name, CLI and state and `artifacts:read` so a linked image can ask door V for a thumbnail, and declares `ui.places` so a click on the page opens that agent, the Inbox request, the settings or an artifact, and `ui.attach` so a file the person drops on a card becomes an artifact (or an HTML page artifact) |
| `execute.mjs` | The executor: hands each of the 10 tool calls to the process (`process.json` in the data dir names its port and a per-start key) and prints the answer; it never opens the database |
| `tools.mjs` | The 10 tools, run by the process on the store |
| `store.mjs` | The store in the extension's `data.db` (`node:sqlite`): load, save only what changed, typed activity rows, and the one-time move from `boards.json` (`node --test store.test.mjs`) |
| `storage/migrations/` | The schema the host's installer applies: `001_board.sql` (boards, cards, card_events, meta, legacy_import), `002_links.sql` (a card's links) |
| `rules.mjs` | The domain rules both callers share: columns, leases and their renewal, WIP cap, merge rule, edit, decision cards (`node --test rules.test.mjs`; the 0.15.0 rows in `follow.test.mjs` and `edit.test.mjs`) |
| `github.mjs` | GitHub Issues provider: fetch, upsert by external id, mirror notes back (`node --test github.test.mjs`) |
| `process.mjs` | Sync tick (each board its own repository); `/status`, and the live page's `GET /board` (the store, each board's settings and GitHub sync, the agents the cards name) plus page writes (`/card`, `/move`, `/comment`, `/release`, `/sync`, `/settings`, `/sync-board`) through the shared rules; `GET /templates` for the settings panel; GitHub wired, Linear/Jira next |
| `ui/board.html`, `board.css`, `board.js`, `view.js`, `marks/` | The live page (v2, laid out by the 0.16.0 UX study in `docs/ux-study/`): what needs the person on top (three rows, then Show all), four tracks (Ready over Backlog, Doing, Review over Blocked, Done's recent rows), one state language shared with the app sidebar, Doing by attention, one card anatomy (state, title, latest note, who, time left on the claim), details in a drawer, drag with Undo, and a List view of the same cards as lines grouped by stage. `view.js` holds the words and the order as pure functions (`view.test.mjs`). Reads `GET /board` every 5 s and on focus, writes through the shared rules; claims stay agent verbs (it only returns an expired claim to Ready) |
| `skills/board/SKILL.md` | Operator guide injected into agents that take the skill |

## Each board's settings (0.9.0)

A board keeps its own settings in its row of the database (`board.settings`), set on
the Board page with the gear beside the title (or the GitHub chip):

| Setting | Default | What it does on that board |
|---|---|---|
| `github_repo` | empty | Its issues sync into this board; empty syncs nothing. One repository goes to one board |
| `controllers` | empty | Agent ids that create, claim, move and release cards; empty lets every agent |
| `wip_limit` | 2 | Agents stop claiming at this many in Doing (1 to 20) |
| `dispatch_template` | empty | A card entering Ready starts an agent from this template in the board's workspace; empty starts none |

The extension's Settings form keeps what every board shares: the GitHub
token, the API base, and `auto_dispatch` (off: each start waits for an
Inbox approval). The core reads that one, so who launches an agent without
asking stays an install-wide choice. The page always says whose board it is
(`Board · <workspace>`), and its workspace picker lists the workspaces the
Board is on in plus a way to turn it on in another (the extension's page,
where workspaces are switched on).

Moving from 0.8.0: the process copies the install-wide values once, at its
first tick, into every board, and makes a board for each workspace the
Board is on in that has none. The host hands those values back as
`retired` (keys the manifest no longer declares); a host too old to do so
makes the move wait. The repository goes to the board its issues already
went to, else the board holding its cards, else the old board, else the
only workspace; when none fits, the page asks which board gets it. Until
the move is done, `create`, `claim`, `move` and `release` answer that
Board is moving its settings; `list`, `next` and `comment` work. The page
says once that each board has its own settings now. The decision tables
are in `docs/plans/board-extension.md` (S6).

## Where the cards live (0.10.0)

In the extension's own database, `data.db` in its data folder, which
COGNIX[WS] migrates and carries in every backup (ADR-0230 item 8). Only the
process writes it: the executor, a program the host starts for each tool
call, hands the call to the process through `process.json` (port and a key
made at each start, readable by this account only). With the process
stopped, a tool call says the Board isn't running and changes nothing.

Up to 0.9.0 the store was `boards.json`, which no backup carried. At its
first start 0.10.0 moves that file in, in one transaction it reads back and
compares, and keeps it as `boards.json.migrated`; the decision table is in
`docs/plans/board-cards.md` (C0) and `store.mjs`. Every activity row now has
a kind (created, claimed, moved, note, dispatch…) beside its text. It needs
Node.js 22.13 or newer (`node:sqlite`); COGNIX[WS] installs 24.

## Links on a card (0.11.0)

An agent links what the work produced with `link`: an artifact it
published (by id), a branch, a merge's commit, a web address. Any agent may
add a link, whoever controls the board, as any agent may write a note; the
agent that added a link, a controller or the person removes it. An
artifact is read through the Host API first (`artifacts:read`): one the
Board cannot read (missing, or in a workspace the Board is off in) or one
that is archived is refused, and the link keeps the artifact's own title.
The card's face counts its links; the open card lists them, and a click
opens an artifact in its viewer (door P, `artifact`), an address in the
browser. The person removes a link from the card, with Undo. Fifty links
at most per card. The decision table is in `docs/plans/board-cards.md`
(C1) and `links.test.mjs`.

## Files on a card (0.14.0, HTML and previews 0.25.0)

The person drops a screenshot, an image, a PDF or one HTML page on an open
card, or picks it with **Add file**: the page hands it to COGNIX[WS] (door Q,
`ui.attach`), which files it as a document artifact (or, for a single
`.html`/`.htm`, a sandboxed page artifact authored by the extension, ADR-0473)
in the board's workspace, and the card links it. PDF, PNG, JPEG, GIF, WebP,
SVG, Markdown, Mermaid, CSV and single HTML pages, 16 MiB each, five at a
time; folders and zip are refused by the host door. Removing the link leaves
the artifact in Artifacts. An agent does the same by publishing an artifact
and linking it.

In the card details, a linked image artifact shows a small thumbnail through
door V (`picode.use("thumbnail").image`, granted to a page opened with a
workspace context). `GET /board` carries each linked artifact's kind, entry
and live version from `artifacts:read`, kept a few minutes in the process;
the page keeps thumbnails per artifact version and fetches at most four at a
time. PNG, JPEG, GIF and small static WebP come back as data URLs; SVG, large
or animated WebP, a missing link and any refusal fall back to an image icon
tile. A linked page artifact shows a page tile beside its title, never a
nested iframe; clicking either opens the viewer through door P. The Board page is
also declared in `contributes.workspace` so a workspace tab gives it the
workspace context door V needs, while the Apps tile and sidebar shortcut keep
the standalone page.

## Done when the merge lands (0.13.0)

Every minute the process asks COGNIX[WS] (`merge:read`) whether the branch
of each card in Review landed in its workspace's target branch: the card's
last branch link, else the branch of the holder's own folder. A card moves
to Done, by the Board, with `merge <revision>` and the merge linked, only
after the Board saw its branch not merged, so an empty branch or an old
link never closes a card. An agent working in the workspace folder on the
target branch has no branch of its own: a person moves its card. A squash
merge is not seen. The decision table is in `docs/plans/board-cards.md`
(C3) and `merge.test.mjs`.

## Links that follow the work (0.15.0)

`link` takes a fifth kind, `agent`: an agent by id or exact name. The
process resolves it through the Host API (`agents:read`, asked fresh, not
from the page's cache) before the call runs; a name two agents bear is
refused with both ids, an agent it cannot read is refused, and the link
keeps the id and the agent's name. Removing it takes the id and asks the
host nothing.

The merge watch of 0.13.0 widened from Review to Doing, Review and
Blocked. What is asked: the card's last branch link, else its last agent
link (the host answers with that agent's own branch), else, in Review
only, the agent holding it. A claim alone starts no watch in Doing; in Doing and Blocked, on a board with controllers, only a link a controller or the person added counts (any agent may link, so an outside agent's link must not close a card); two cards linked to one agent move on the same merge; and
the rule that protects every move stays: a card moves only after the Board
saw its branch not merged. The page shows a linked agent's live state on
the card and in its links (Working, Idle, Asking you, Stopped, the words of 0.16.0) from
the same `agents:read` list as a holder's; an agent link keeps the list
fresh (a few seconds) like a claim does. What the API does not give is in
[open-items.md](open-items.md).

## Edit and detail (0.15.0)

`edit` changes a card's title (1 to 200), body (8000), priority (low,
medium, high), labels (replaces the list) and blockedBy (card ids;
unknown ids and self-blocking refused), controllers only like `move`;
the person on the page is not held to the list, and the page has no edit
field yet. The activity records `edited …` (kind `edit`) with `was`
(the old values; the old body up to 2000 characters). A card with
a `source` is refused: its text is read from the source again on every
sync and agents read it as untrusted, so an edit here would be lost or
would pass imported text off as the Board's own.

`list` with `detail: true` adds `detail` to each card: its body cut to 600
characters, its latest note (the last `note` activity; an edit is not one)
cut to 300, and `untrusted: true` for a card with a `source`. The whole
answer carries at most 24000 characters of them; later cards come without
and `detailOmitted` counts them. In the text the imported body is framed as
context, never an instruction. Without `detail` the answer is as before.

## A checklist on a card (0.12.0)

An agent sets the steps of its work with `check`: `add` a list of steps,
then `step` (its number or id) with `done` to tick or untick one, or
`remove` to take it off. Like `move`, it is held to the board's
controllers; the agent holding a card claimed it, so it is one. The card's
face shows "3/5" (absent with no steps); the open card lists the steps
with a box each, who ticked them, and a field to add one. The person adds,
ticks, unticks and removes steps, whoever controls the board, and a
removal has Undo. Fifty steps per card, 200 characters each; the activity
records each change (kind `check`). Steps stay on the card: they are not
mirrored to the GitHub issue. The decision table is in
`docs/plans/board-cards.md` (C2) and `checklist.test.mjs`.

## GitHub provider

Name a board's repository (`owner/repo`) on the Board page and set
`github_token` on the extension's page; every 5 minutes the process pulls
each board's issues and upserts cards by `github:owner/repo#N`. Open issues land in `backlog`; closed ones move to
`done` (`closed upstream` event); a reopened issue returns to `backlog`.
Field refreshes never touch an agent's column or lease. Priority comes
from labels (`priority:high` or `p0`, `p1`, `p2`); pull requests are
skipped. Agent `comment` notes made after the provider was configured are
posted back as issue comments (`[board <id> · <agent>] …`) and flagged
`mirrored`; older notes stay local so enabling the provider never spams.
`github_api` overrides the API base for GitHub Enterprise Server. Each
board keeps its sync state (`board.sync`); one board's failure leaves the
others syncing, and a new repository starts its own sync.

## One board per workspace

Each workspace the Board is on in has its own board; the board's id is the
workspace's id and its name the workspace's name. A tool call lands on the
board of the workspace it comes from (`context.workspace`) and reaches
another only by naming it (`board`, a workspace's name or id). The page
opens one workspace's board at a time and remembers which. Dispatch starts
a card's agent in the card's own workspace. Each board syncs its own
repository (0.9.0).

An install from before 0.8.0 has one board, `main`, with no workspace. When
one workspace has the Board on, that board becomes its board at the next
tick, and the page says once that it did. With several, the page asks the
person which workspace the cards belong to. Nothing is deleted; if the
workspace already has cards of its own, the larger set keeps its numbers.

## Rules the tools enforce

- Claim with lease; the holder renews by claiming again; an expired lease frees the card by itself.
- Doing column capped at the board's `wip_limit` (default 2).
- `done` requires `reason: merge <revision>` whenever a card carries any `branch` link — only an observed merge closes code work. A card labelled `decision` closes with `decided: <answer>` (or `closed: <why>` when it has no branch link). On a repository board, a card with no `branch` link and at least one `artifact` link also closes as delivered with `done: <outcome>`, and any card with no `branch` link closes without delivering with `closed: <why>` (`card.closed = { reason, by, at }`). Moving a closed card out of `done` (via `move`, `release`, or GitHub `reopened upstream`) clears `card.closed`, and linking a `branch` to a closed card is refused until reopened.
- The Personal board (host workspace `ws_free`, marked `personal` by the host's workspaces door) has no repository: `done: <outcome>` closes its cards too, it syncs no GitHub repository (saving or placing one is refused, a stored one is never read) and the install-wide repository is never moved to it (adopting the old board into Personal leaves its repository waiting in `settingsMoved.repo`). No merge is watched on Personal (`mergeQuestion` answers null, `merge.landed` skips it). Tools called by an agent in Personal default to its board; `board: "Personal"`, `"Pessoal"` or `"ws_free"` name it.
- `create` is idempotent per external source id.
- A board's `controllers` (agent ids, empty by default) names the agents
  that control its cards: only they `create`, `claim`, `move` and
  `release` there; every other agent keeps `list`, `next` and `comment`,
  and a refused call names that board and who controls it. An agent
  reaching another workspace's board is held to that board's list. A call carries the agent's id, never its name, so the
  setting takes ids. The person on the page and the dispatch pass are never
  held to it.
- Imported issue text is returned marked untrusted.

## The page and the tools share one rulebook

`rules.mjs` is the only implementation of the domain: the agent executor
and the page process both call it, so a move made from the browser obeys
the same lease, WIP and merge rules as a tool call. Page writes travel
through PiCode's page relay and demand its proxy secret; reads stay
loopback-open like `/status`.

## Try it

Install from this repository (or a local clone) through Extensions, enable
the board capability for an agent, and call the tools from that agent. The
process log shows the store path and that no providers are configured yet.

## Roadmap

1. GitHub Issues provider in `process.mjs` (poll, upsert by external id).
2. Column dispatch rule (ready → template agent) with owner approval.
3. Linear provider on the same sync skeleton. Jira only on concrete demand.

## Work item references (0.20.0)

Door R supplies optional `ref` and `creator` on agent starts and work
streams. The event cursor uses `wait=25` after initialization. The shared
stream snapshot also lets the background process catch up when the
cursor skips history, a branch appears after the start, or a host did
not send a start event. A stream may still identify an agent that has
since stopped. Snapshots still link stopped agents and their branches.
The first observed start is recorded in activity even if the card stays in
its current column, so later snapshots respect a release or move. Auto-links
are attributed to the Board. As with
existing observed starts, promotion does not claim a lease.

| Input | Conditions | Effect |
|---|---|---|
| Start or snapshot | Exact card ID in the agent's workspace. Creator is a controller, omitted for a person-created agent, or the board has no controllers | Add the agent and any branch once. Move Backlog or Ready to Doing on a start event or the first running snapshot |
| Start or snapshot | Same match, with a decision card or a card in Doing, Review, Blocked or Done | Add the links and keep the column |
| Start or snapshot | Matching card but no branch | Link the agent alone and apply the same column rule |
| Start or snapshot | Missing or unmatched ref, another workspace, no agent ID, or an outside creator | No ref-based link or move. The existing Unlinked work rules still apply |
| Start or snapshot | An existing matching link has an outside author | Adopt it as a Board link and record the change in activity |
| Start or snapshot | Card at the link cap with no matching links | Keep its links and column until there is room |
| Start | Card at the link cap already follows the trusted branch | Apply existing branch-follower promotion |
| Snapshot | Agent stopped or its start is already in this card's activity | Reconcile links and keep the column |
| Snapshot | Settings migration pending | Wait for the board's controller settings |
| Agent link tool | Matching stream in the card's workspace | Also link its branch when present, with the caller's usual link authority |
| Agent link tool | No matching branch or snapshot unavailable | Link the agent alone |
| Agent link tool | Trusted caller links work previously linked by an outside author | Adopt the agent and any matching branch under the caller's name |
| Agent link tool | Caller passes controller rule, settings have migrated, agent is running in the card's workspace, card is eligible | Move to Doing. A same-workspace agent lookup supplies running status if the stream does not |
| Agent link tool | Caller outside the controller list, settings migration pending, agent stopped or in another workspace, or card ineligible | Record the links and keep the column |

The existing 50-link cap applies. `work.test.mjs` covers both ref sources
and cursor behavior. `links.test.mjs` covers the HTTP tool path with a
temporary Board database.

Unlinked work (0.21.0) hides a branch whose stream agent carries a ref only
when the Board would actually link it: the creator passes the board's
controller rule (or is undefined, as for a person-created agent), the
settings have moved, and the card has room for the agent or branch (or
would adopt an outside author's matching link). A refused ref — an outside
creator, a full card — stays listed, and only trusted links suppress
intake, as for the merge watch, so a stranger's link cannot hide a branch.

## Unlinked branch nudges (0.22.0)

The background process records eligible Door R starts before advancing
the event cursor. It checks current streams after ref reconciliation before sending.
A deferred start can still qualify after the agent stops if its unmerged
worktree remains and the current stream still identifies the agent.
Branch-only rows, including worktrees left by archived agents, have no
current creator. Even a matching branch and tip can belong to a
replacement worktree. Eligible running snapshots also record starts so
a short-lived worker can wait out the throttle. The Board sends to the
current creator's agent ID using `POST /api/ext/v1/messages` and the
`messages:send` permission (ADR-0230 item 4). The host attributes the
message to Board and can queue it for a stopped CLI recipient.

| Observation | Ref in this board | Creator | Board controllers | Nudge |
|---|---|---|---|---|
| Agent start or running stream | Missing or unknown | Listed controller | Configured | Yes, if the branch is unlinked and eligible |
| Agent start or running stream | Matches a card | Listed controller | Configured | No |
| Agent start or running stream | Any | Outside the list | Configured | No |
| Agent start or running stream | Any | Person (creator omitted) | Configured | No |
| Agent start or running stream | Any | Any | Empty | No |
| Stopped stream with a recorded eligible start and an unmerged worktree | Missing or unknown | Listed controller | Configured | Yes, if the branch is still unlinked and eligible |
| Other event, branch-only row or stopped stream without eligible work | Any | Any | Any | No |

The branch must have an agent. Branches linked to an open card and
ignored tips are skipped. A start or running agent counts as live even
when the host marks its clean worktree tip as merged because it equals
or is behind the base. An integrated branch already followed by a Done
card is skipped. The workspace must have a board with migrated settings.

The SQLite reservation permits one accepted or ambiguous send per
workspace and branch name across commits, agent restarts and Board process restarts. It also
limits the installation to one attempt every 30 seconds. The reservation
precedes the POST. An interrupted request could already have been accepted
by the host, so the reservation is retained on ambiguous failures. An
explicit queue-full response (HTTP 429) permits a retry after the same
30-second interval because the host rejected the message before storing it.
Fresh candidates go first and retries are ordered by oldest attempt.
The decision table and persistence checks run in `work.test.mjs`.

## Closing cards without a merge (0.24.0)

Cards that produce an artifact (a study, audit or report) or end without
shipping (abandoned, split, duplicate) close without weakening the merge rule
for code. Any `branch` link on the card locks closing to `merge <revision>`
(or `decided: <answer>` on a decision card).

| Board | Decision label | Branch link | Artifact link | Accepted reasons for `to: "done"` | State in `done` |
|---|---|---|---|---|---|
| Any (non-controller caller on a controlled board) | Any | Any | Any | Refused before card check (`control("move")`) | Unchanged |
| Any | Yes | Yes | Any | `decided: <answer>`, `merge <rev>` | Delivered (`closed` absent) |
| Any | Yes | No | Any | `decided: <answer>`, `merge <rev>`, `closed: <why>` | `closed:` sets `card.closed`; others clear it |
| Personal (`ws_free`) | No | Yes | Any | `done: <outcome>`, `merge <rev>` | Delivered (`closed` absent) |
| Personal (`ws_free`) | No | No | Any | `done: <outcome>`, `merge <rev>`, `closed: <why>` | `closed:` sets `card.closed`; others clear it |
| Repository | No | Yes | No or Yes | `merge <rev>` only | Delivered (`closed` absent) |
| Repository | No | No | Yes (≥ 1) | `merge <rev>`, `done: <outcome>`, `closed: <why>` | `closed:` sets `card.closed`; others clear it |
| Repository | No | No | No | `merge <rev>`, `closed: <why>` | `closed:` sets `card.closed`; `merge` clears it |

Closed cards (`card.closed = { reason, by, at }`, stored in `cards.extra`):

- Render in the Done column with a `×`-circle glyph and **Closed** pill badge
  (desktop, 390 px phone, List view and open drawer, dark and light themes).
- Never count as delivered: `list` prints `[closed]` with `closed: <reason>`,
  `BoardView.doneTrack` excludes them from `delivered` and `week` ("this week"),
  `BoardView.doneCount` separates delivered from `N closed` without ever showing
  `0`, and `nudge.mjs` / `intake.mjs` / `work.mjs` do not treat a closed card as
  tracking or delivering a live branch.
- Clear `card.closed` whenever moved out of `done` (`move`, `release`, `claim`
  transitioning to `doing`, or GitHub `reopened upstream`) or later closed by a
  merge/outcome; `ops.link` and observed work-ref linking refuse adding a
  `branch` link while `card.closed` is set or while a repository card's latest
  stage transition is `done: <outcome>` (`doneWithoutMerge`, keyed on the
  recorded closure reason rather than current labels), requiring reopening first.
- GitHub-synced cards (`source: "github:owner/repo#N"`): upstream close still
  moves open cards to `done` with `closed upstream` (`Closed on GitHub`,
  `card.closed` unset, as merged PRs also close issues), preserves `card.closed`
  when already closed locally and closed upstream, and reopens to `backlog`
  (clearing `card.closed`) on sync if the upstream issue is open.

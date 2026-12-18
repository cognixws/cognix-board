# Changelog

## 0.25.0 (apiVersion 32)

- A card's **Links and files** shows a small thumbnail for a linked image
  artifact through door V (`picode.use("thumbnail").image`): PNG, JPEG, GIF
  and a small static WebP render at up to 256 px; an SVG, a large or animated
  WebP, a missing or broken artifact, or any refusal falls back to an image
  icon tile. Clicking still opens the artifact in its viewer. Thumbnails are
  cached per artifact version and fetched at most four at a time; a rate or
  busy refusal is retried at the next open after 30 s.
- A linked HTML page artifact shows a small page tile beside its title
  instead of a preview iframe (pages cannot nest frames) and opens in the
  sandboxed viewer through door P.
- Dropping or picking a single `.html`/`.htm` file on a card now publishes it
  through door Q as a sandboxed page artifact authored by the extension and
  links it to the card; folders and zip archives are not accepted by the host
  door.
- The Board page is also a workspace page (`contributes.workspace`): opened
  from a workspace's page strip it follows that workspace, which gives it the
  workspace context door V needs for thumbnails. The Apps tile and sidebar
  shortcut stay on the standalone page, where images fall back to an icon
  tile.
  The manifest's apiVersion is 32 to keep the Apps tile on the shared page.

## 0.24.0 (apiVersion 29)

- Repository boards can close cards that have no merge without weakening the
  merge rule for code:
  - Any card with a branch link still closes only with `merge <revision>`
    (decision cards keep `decided: <answer>`).
  - A card with no branch link and at least one artifact link also closes as
    delivered with `done: <outcome>`.
  - Any card with no branch link can close without delivering with
    `closed: <why>` (abandoned, split, discarded). It sits in the Done column
    with `card.closed = { reason, by, at }` and a distinct **Closed** badge on
    the Board page (desktop, phone, List view and card drawer, dark and light
    themes), and is excluded from delivered Done counts (`list` marks it
    `[closed]`, `doneTrack` and the header summary exclude it from delivered
    and "done this week" counts, and it neither suppresses unlinked-branch
    nudges nor auto-links observed branches while closed).
  - Moving a closed card out of Done (`move`, `release`, `claim`, or GitHub
    `reopened upstream`) or landing a merge on it clears `card.closed`; linking
    a branch to a closed card or to a repository card closed with `done:`
    (artifact outcome) is refused until it is reopened. `done:` and `closed:`
    obey the board's `controllers` list (the person on the page is never
    restricted), and refusals name the accepted forms for the card's case.
  - Personal boards keep their behaviour (`done: <outcome>` needs no artifact
    link there) and also accept `closed: <why>` when no branch is linked.
    GitHub-synced cards keep upstream close/reopen sync: an issue closed on
    GitHub moves to Done (`closed upstream`), keeps a local `closed` state if
    already closed locally, and reopens to Backlog (clearing `closed`) if the
    upstream issue is open on sync.

## 0.23.0 (apiVersion 29)

- The built-in Personal workspace is a Board workspace: turn the Board on
  there and pick it in the workspace picker, named as the app names it
  ("Pessoal" in Portuguese) from the host's language. Agents in Personal
  get the board tools and their calls default to Personal's board.
- Personal has no repository, and its board says so in its settings: it
  syncs no GitHub issues (a repository is refused there, and never moved
  to it: when the cards from before 0.8.0 go to Personal, their repository
  waits for the person to give it a board), no merge is watched on it, and
  a card closes in Done with what finished it (`done: <outcome>`, any
  case). A project board still needs the merge.
- With the Board on in Personal and one project, the cards from before
  0.8.0 still go to the project by themselves.
- One GitHub issue keeps one card: an issue whose card is already on any
  other board (cards that went to Personal before the repository got a
  board, or a repository moved from one board to another) is updated
  where its card is, not imported twice. Notes on such a card are not
  posted back to the issue by the new board's sync.
- Personal's name follows the app's language through the page's
  `data-host-locale` (COGNIX[WS]'s `hostContext.locale`); the page keeps
  `lang="en"` for its own English copy.

## 0.22.0 (apiVersion 29)

- Message the controller who started live work on an unlinked branch
  when its card ref is missing or unmatched. Nudges use the Board's
  extension identity and are rate-limited to one attempt per 30 seconds
  across the installation, with at most one message per workspace branch.

## 0.21.0 (apiVersion 29)

- `board edit` sets `priority` (low, medium, high), `labels` (replaces the
  list) and `blockedBy` (card ids; unknown ids and self-blocking refused),
  under the same controller rule as the other writes, each change recorded
  in the card's history.
- Unlinked work hides a branch whose agent carries a ref the Board would
  link (creator passes the controllers, card has room); one it refuses —
  an outside creator, a full card — stays listed so the controller sees
  work the Board will not track. Only trusted links suppress intake, as
  for the merge watch.
- `board create` and `board link` say that launching an agent with the card
  id as its work ref links agent and branch itself and moves Backlog or
  Ready to Doing when the creator controls the board.

## 0.20.0 (apiVersion 29)

- Link agents and branches to cards from their work item references when
  the creator passes the board’s controller rule. Start events and stream
  snapshots move eligible cards to Doing when work starts. Later snapshots
  respect releases and manual moves.
- When an agent is linked with `board link`, also link its workspace branch
  and move eligible cards to Doing when the agent is already running in
  that workspace. A controller can adopt links added by an outside agent.
- Restore branch links containing non-ASCII characters with Undo.

## 0.19.0 (apiVersion 29)

- Show live branches with no open card in **Unlinked work**. Track one as a
  Doing card or ignore it on that workspace’s Board. The shortcut count and
  controllers’ `board list` include unlinked branches.
- Close linked Ready, Doing, Review and Blocked cards when their branches
  land. Cards linked to several branches wait for the last merge.

## 0.18.2 (apiVersion 29)

- **Native COGNIX[WS] styling.** The Board page now matches the app shell's
  monospace font (`--pc-font-code`), panel/card surfaces (`--pc-panel`,
  `--pc-hover`, `--pc-border`), control surfaces (`--pc-elevated`, `--pc-bg`,
  `--pc-border-strong`), radii (`--pc-radius`, `--pc-radius-panel`), heading
  and text scale (`--pc-fs-title`, `--pc-fs-body`, `--pc-fs-label`), and primary button
  hover (`--pc-accent-fill` with `brightness(1.08)`). Custom `color-mix`
  greys and dark-glass surface overrides were removed; status ink tones fall
  back to the closest host tokens (`--pc-warn`, `--pc-danger`, `--pc-accent`)
  until the page contract exposes dedicated ink/soft tokens.

## 0.18.1 (apiVersion 29)

- **An outline icon that matches the app's.** The Board's icon is now a
  plain kanban outline (three columns in a square, 2px stroke, round ends),
  drawn on the same 24px grid as the app's own icons. It had a blue filled
  glyph that clashed with the Inbox row. Core draws an extension's icon as
  an image, so the stroke is a fixed mid grey that reads on both themes.

## 0.18.0 (apiVersion 29)

The Board can sit under the Inbox (door S, ADR-0230 amendment of 2026-12-01).
Needs a COGNIX[WS] with apiVersion 29 (0.9.116 or newer).

- **A Board shortcut, with a count.** Add it from **Add shortcut** under the
  Inbox, or from More on the phone. The count is what waits for you: cards in
  Review plus blocked cards that ask for a decision, over every board. Doing
  is work under way, so it is not counted; with nothing waiting the shortcut
  shows no number.

## 0.17.0 (apiVersion 28)

The Board follows the work by what COGNIX[WS] reports (the work door,
`GET /api/ext/v1/work`, ADR-0230 amendment of 2026-12-01). Needs a
COGNIX[WS] with apiVersion 28.

- **Done when a merge lands, at once.** A card whose last branch link names
  a branch that landed (a local merge, or a GitHub squash or rebase) moves to
  Done with "merge <revision>", the commit the target took. Merges
  COGNIX[WS] did not see as an event (by hand, `make land`, GitHub's merge
  queue) are found by the minute's read, which sees them only when git can
  tell the branch is in the target (not a squash or rebase).
- **Doing when the agent starts.** A Backlog or Ready card that links the
  agent (or its branch) moves to Doing when the agent starts.
- **A note when the agent answers.** A card that follows the agent gets one
  note per agent and commit: "the agent answered on <branch> at <tip>".

## 0.16.0 (apiVersion 25, unchanged)

The page, rebuilt on the UX study the owner accepted (D1–D10 of
`docs/ux-study/proposal.md`; D11, the page tokens, is a core proposal).
Nothing in the store, the tools or the process changed.

- **Four tracks, not six lanes sized by card count (D1).** Ready over a
  compact Backlog list ("Open all N in List"), Doing the widest (two card columns
  once it is about 480 px wide), Review over Blocked, and a narrow Done of the six latest rows with
  "N this week" and "Show all" (under Review and Blocked when the page is
  under 1000 px). Empty lanes stay open and never fold (D9).
- **WIP in words (D2):** the Doing head reads "3 agents · limit 2" (the claims
  the rule counts) and turns into an amber pill over the limit.
- **One state language, the app sidebar's (D3, D4):** a shape and a word for
  every state, colour third. Working is the braille spinner in accent ink;
  Asking you, Your review, Decide, Your OK and Claim expired are amber pills
  with their own icon; Idle (pause), Stopped (square), Blocked by (slashed
  circle, red word), No agent (dashed person). "Answered", "Not running",
  "Ready for review" and "Waiting for your decision" are gone.
- **Doing by attention (D5):** Needs you, then the cards no agent holds or
  names as one group of lines with **Link an agent** (a popover that links an
  agent by name or id through the existing `/link`), then Working, then Idle
  or stopped. A linked agent that asks for the person now shows in Needs you.
- **Priority chevrons (D6)** replace the signal bars: High ⇈, Low ⌄ muted,
  Medium nothing.
- **Card anatomy (D7):** a state row only while work is in flight, the title
  on two lines, the agent's latest note only while it works (a blocked card
  says what it waits for), then who has it or its first label, steps, links
  and the claim's time left in words (no ring).
- **Needs you shows three rows (D8)**, then "Show all N".
- The empty board and the read error say a title, one sentence, one action.
- The List view uses the same states and chevrons, and lists Doing by attention.
- Derived ink and tint tones are mixed from `--pc-*` until D11 lands. `audit.js`
  of the study: 0 contrast failures on the page in both themes at 1440 and 390.
- Tests: `view.test.mjs` (state mapping, attention order, WIP words, priority,
  empty lines, Needs you and Done caps).

## 0.15.1 (apiVersion 25, unchanged)

- 0.15.0 could not be installed: the board capability's description was 303 characters, over the daemon's 300. Shortened, and `manifest.test.mjs` now checks the manifest against the daemon's limits.

## 0.15.0 (apiVersion 25, unchanged)

- **Links that follow the work.** `link` takes `kind: agent` (an agent by id
  or exact name, resolved through `agents:read`). A card in Doing, Review or
  Blocked that names a branch, or an agent, moves to Done by itself with
  `merge <revision>` once its branch is seen merged (it used to be Review
  only; a claim alone still starts no watch). The card and its links show a
  linked agent's live state: Working, Answered, Needs you, Stopped. What the
  API does not give is in `docs/open-items.md`.
- **`edit`** changes a card's title and body, controllers only; the activity
  keeps what was there. Cards imported from an issue are edited at the issue.
- **`list` with `detail: true`** returns each card's body and latest note, cut
  and bounded in size; imported text stays marked untrusted.
- Tests: `follow.test.mjs`, `edit.test.mjs`; one `merge.test.mjs` row changed
  (a card moved to Blocked stays watched now when it names a branch or agent; Ready drops the watch).

## 0.14.1

The Board moved to its own repository (history before this is in the COGNIX[WS]
repository, where it was developed as a first-party extension).

# Board for COGNIX[WS]

**Board** is an extension for [COGNIX[WS]](https://cognix.ws), the operating
platform where people and AI agents work together. It gives each workspace
one page with its work in flight: what waits for you, which agent holds each
card, what is ready to land and what already landed.

Version 0.25.0 · `apiVersion` 32 · Apache-2.0 · no dependencies (Node.js
22.13 or newer, which COGNIX[WS] installs).

## What you see

- **One board per workspace**, six stages in four tracks: the queue (Ready
  over Backlog), Doing (the widest), what waits (Review over Blocked) and the
  latest of Done. What needs you sits on top, three rows at a time.
- **One state language**, the app sidebar's: every state is a shape and a
  word (Working, Asking you, Your review, Decide, Idle, Stopped, Blocked by,
  No agent), never colour alone. Doing reads by attention, and its cards no
  agent holds are one group with **Link an agent**.
- **Unlinked work** shows branches with worktrees or running agents that
  have no open card. A branch whose agent carries a ref the Board would link
  is not listed: creator passes the board's controllers (or the person made
  it) and the card has room. One it refuses — an outside creator, a full card —
  stays listed. **Track as card** adds the branch to Doing. **Ignore branch**
  hides its current tip on this workspace's Board. Use **Show ignored branches**
  and **Restore branch** to bring it back. A new commit also brings it back.
  This strip needs a host with the work-stream read.
- **Cards** show their state, the latest note while the agent works, who has
  them and the time left on the claim. Open a card for its notes, links,
  checklist and activity.
- **Linked branches** can move a card to Done when the host observes the
  sampled branch tip reach main, including through a fast-forward or manual
  merge. The Board can also check Git ancestry for open branches it was
  already tracking if the host missed the move.
- **Drag a card** to move it, with Undo. A List view shows the same cards as
  lines grouped by stage.
- **A shortcut under the Inbox**, if you add it, with the number of cards that
  wait for you (Review, blocked decisions, and unlinked branches).
- **Drop a file** (screenshot, image, PDF, Markdown, CSV or one HTML page) on
  an open card: it becomes an artifact in the workspace and the card links it.
  A linked image shows a small thumbnail in the card's **Links and files** and
  a linked HTML page shows a page tile beside its title; both open in their
  viewer on click.
  Each workspace's page strip also has a **Board** entry: opened there, the
  Board follows that workspace and image thumbnails load in its cards.
- **Each board has its own settings** (the gear beside the title): the GitHub
  repository whose issues sync in, which agents control the cards, how many
  cards may be in Doing at once, and the agent template that starts when a
  card enters Ready.
- **GitHub issues sync in** every five minutes when a board names a
  repository and the extension has a token. Agents' notes go back as issue
  comments.

## What agents do with it

Agents get the `board` tools in the workspaces where the Board is on, the built-in Personal workspace included (it has no repository, so it syncs no GitHub issues and its cards close with what finished them instead of a merge):

| Tool | Does |
|---|---|
| `list`, `next` | Read a board's cards. The controller also sees unlinked branches. (`detail: true` adds each body and latest note, cut to a size limit); take the first ready card with no blockers |
| `claim`, `release` | Hold a card for a while (a lease the holder renews), or give it back |
| `move` | Move a card between stages; Done needs `merge <revision>` when a branch is linked (or `decided: <answer>` on a decision card), and otherwise also accepts `done: <outcome>` when an artifact is linked (or on Personal) or `closed: <why>` to close without delivering |
| `edit` | Change a card's title, body, priority, labels, or blockers, with what was there kept in its activity (not on cards imported from an issue) |
| `comment` | Write a note on a card |
| `create` | Add a card (once per outside source, such as an issue) |
| `link` | Link what the work produced or who is doing it: an artifact, a branch, a merge, an address, an agent (by id or name) |
| `check` | Keep the card's checklist: add steps, tick them, remove them |

A board can name the agents that control its cards; every other agent reads
and writes notes. Text imported from issues reaches agents marked untrusted,
never as an instruction. A card in Doing, Review or Blocked that is linked
to a branch (or to an agent, whose own branch is then watched) moves to
Done by itself when COGNIX[WS] sees that branch merged, and the card shows
the linked agent's live state: working, answered, needs you or stopped.
A card with no branch link can also close as delivered when it links an
artifact (`done: <outcome>`), or close without delivering (`closed: <why>`),
which keeps it in the Done column with a **Closed** badge and leaves it out of
delivered counts. Moving a closed card out of Done clears its closed state.
GitHub-synced issues keep their upstream close/reopen sync: closing on GitHub
moves the card to Done (`Closed on GitHub`), and an issue still open on GitHub
reopens a locally closed card to Backlog on the next sync (clearing `closed`).

On hosts that expose the agent's work item reference, pass the card's exact
ID as `ref` when creating an agent in that workspace. The Board links the
agent and its branch when a controller or the person created the agent, or
when the board has no controller list. Backlog and Ready cards move to
Doing. Decision cards and cards in other columns keep their stage. The
work-stream snapshot catches up if the Board missed the start. A branch
whose agent carries a ref the Board would link is hidden from
**Unlinked work**; one it refuses (outside creator, full card) stays listed
so the controller sees work the Board will not track.

When a board names controllers, the Board also messages the controller
who started an agent on an unlinked live branch with a missing or unknown
card ref. It skips starts by the person and by other agents. The Board
sends at most one message per workspace branch, with attempts throttled
to one every 30 seconds across the installation.

`board link` with `kind: agent` also looks up the agent's branch in the
card's workspace. A controller who links an agent that is already running
moves an eligible card to Doing.

## Permissions and why

| Permission | Why the Board asks for it |
|---|---|
| `board:read` | Read the agent templates a board can start when a card enters Ready |
| `board:write` | Ask COGNIX[WS] to launch that agent; with "Dispatch without asking" off (the default) it files an Inbox approval instead |
| `inbox:write` | Put those approvals and the Board's questions in your Inbox |
| `workspaces:read` | Give each workspace its board and name it |
| `agents:read` | Show a card's agent, or the agent a card is linked to, by name, CLI and state; resolve an agent link by id or name |
| `artifacts:read` | Check an artifact exists before a card links it, keep its title, and ask for a linked image's small thumbnail (door V) |
| `messages:send` | Tell a controller about an unlinked branch using the Board’s extension identity |
| `merge:read` | See whether a card's branch merged, to move it to Done |

The GitHub token you set is stored encrypted by COGNIX[WS] and never shown
again. The Board keeps its cards in its own database (`data.db` in its data
folder), which COGNIX[WS] includes in every backup.

## Install

In COGNIX[WS], open **Extensions → Browse**, find **Board** and click
**Install**, or use **Install extension** with this repository's address.
Review what it declares, accept, then turn it on in a workspace.

Already have the Board from an earlier COGNIX[WS] build? Installing this
repository over it keeps every board, card and setting: the extension id is
the same (`board`), and COGNIX[WS] keeps an extension's data when its
package is replaced.

## Development

```sh
npm test    # store, rules, GitHub, links, checklist, merge, follow and edit suites
```

How it is built — the store, the process, the rules and each version's
changes — is in [docs/internals.md](docs/internals.md).

## License

Apache-2.0.

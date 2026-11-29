# Open items

Doors the Board would use that COGNIX[WS]'s extension API does not give yet.
The Board does not work around them; each is for the platform side to propose.

## From board vnext (card 151, item 1: links that follow the work)

The part that the API allows is built (0.15.0): agent links, the merge watch
in Doing, Review and Blocked, the linked agent's live state. What is missing:

1. **No merge event.** `GET /api/ext/v1/merge/branch` answers whether a
   branch is in the target branch, but nothing tells the extension when that
   changes, so the process asks about every watched card each minute. Door
   wanted: a feed event (for example `merge.landed {workspace, branch,
   revision}`) readable by `merge:read`, so the Board moves a card at once
   and stops polling.
2. **No agent state change event, and no "answered" state.** `GET
   /api/ext/v1/agents` carries `state` (`needs-you`, `working`, `compacting`,
   `ready`, `open`, `stopped`) and `running`, read on a poll of a few
   seconds. The Board maps: needs-you → Needs you; working or compacting →
   Working; running otherwise → Answered; not running → Stopped. The host
   does not say whether an agent's last turn was an answer to a person or
   just idle, nor that it finished a task. Door wanted: an `agent.state`
   event, and a distinct "answered" (turn ended, waiting for input) state.
3. **No agent → branch read.** The agents list has no branch. A card linked
   to an agent is asked through `merge/branch?agentId=`, which answers the
   agent's own branch; an agent working in the workspace folder (no branch of
   its own) answers `branch: ""` and its card is never moved by the Board.
   Door wanted: `branch` (and `tip`) on the agents rows, so the Board can
   show which branch an agent link stands for.
4. **A squash or rebase merge is not seen** (as in 0.13.0): `merged` is a
   reachability check of the branch tip. Door wanted: `merge/branch` also
   answering `merged: true` with the squash commit when COGNIX[WS] itself
   performed the merge (the Merge queue knows).

## Not built, by decision

- The page has no edit field for a card's title and body yet (the `edit`
  verb and `POST /edit` do not exist on the page side); the person edits
  through an agent that controls the board. A page route and drawer field
  are the next step.

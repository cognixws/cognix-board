# picode-board

Reference extension for the board project: a work queue operated by agents.
Boards, cards, atomic claims with leases, column rules and a provider sync
skeleton. Install it from this folder to try the contract before any core
commitment.

## What it contains

| File | Does |
|---|---|
| `picode-extension.json` | Manifest: `board` capability (7 tools), own page, background process, four settings |
| `execute.mjs` | The 7 tools over `boards.json` in the extension data dir, written atomically |
| `github.mjs` | GitHub Issues provider: fetch, upsert by external id, mirror notes back (`node --test github.test.mjs`) |
| `process.mjs` | Sync tick plus `/status`; GitHub wired, Linear/Jira next |
| `ui/board.html` | Reference board page documenting columns and move rules |
| `skills/board/SKILL.md` | Operator guide injected into agents that take the skill |

## GitHub provider

Set `github_repo` (`owner/repo`) and `github_token` on the extension's
page; every 5 minutes the process pulls issues and upserts cards by
`github:owner/repo#N`. Open issues land in `backlog`; closed ones move to
`done` (`closed upstream` event); a reopened issue returns to `backlog`.
Field refreshes never touch an agent's column or lease. Priority comes
from labels (`priority:high` or `p0`, `p1`, `p2`); pull requests are
skipped. Agent `comment` notes made after the provider was configured are
posted back as issue comments (`[board <id> · <agent>] …`) and flagged
`mirrored`; older notes stay local so enabling the provider never spams.
`github_api` overrides the API base for GitHub Enterprise Server.

## Rules the tools enforce

- Claim with lease; an expired lease frees the card by itself.
- Doing column capped at `wip_limit` (default 2).
- `done` needs `reason: merge <revision>` — an observed merge closes cards.
- `create` is idempotent per external source id.
- Imported issue text is returned marked untrusted.

## Try it

Install from `examples/extensions/picode-board` through Extensions, enable
the board capability for an agent, and call the tools from that agent. The
process log shows the store path and that no providers are configured yet.

## Roadmap

1. GitHub Issues provider in `process.mjs` (poll, upsert by external id).
2. Column dispatch rule (ready → template agent) with owner approval.
3. Linear provider on the same sync skeleton. Jira only on concrete demand.

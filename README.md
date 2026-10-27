# picode-board

Reference extension for the board project: a work queue operated by agents.
Boards, cards, atomic claims with leases, column rules and a provider sync
skeleton. Install it from this folder to try the contract before any core
commitment.

## What it contains

| File | Does |
|---|---|
| `picode-extension.json` | Manifest: `board` capability (7 tools), own page, background process, two settings |
| `execute.mjs` | The 7 tools over `boards.json` in the extension data dir, written atomically |
| `process.mjs` | Sync skeleton plus `/status`; providers (GitHub, Linear, Jira) land here next |
| `ui/board.html` | Reference board page documenting columns and move rules |
| `skills/board/SKILL.md` | Operator guide injected into agents that take the skill |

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

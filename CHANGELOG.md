# Changelog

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

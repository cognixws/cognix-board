# Board UX study: audit and proposal (2026-11-29, Board 0.15.0)

This is a study only, and nothing in it is built. The screens are in
`after/` (`board.html`, `anatomy.html`, `empty.html`) and `before/ui/`. The
"before" runs the real `ui/board.js` 0.15.0 against `data.js`, a fake
workspace with 40 Backlog, 1 Ready, 11 Doing, 2 Review, 2 Blocked and 98
Done cards. The "after" draws the same data. Captures are in `shots/`.
`audit.js` measures the WCAG contrast of every text element on the
rendered page.

## Audit: what each icon and colour means today

| Mark | Where | Means | Readable without a legend? | Measured |
|---|---|---|---|---|
| Grey dot, 7 px | card state | Any of 8 states: No agent yet, Blocked, Blocked by X, Idle, Not running, Claimed, Agent removed, Stopped/Answered | No. The same mark covers 8 meanings, so only the word separates them | muted 6.16:1 dark, 5.98:1 light |
| Green dot, pulsing | card state, header | Working | Only through the word | ok 9.0:1 dark, 5.1:1 light |
| Amber dot | card state, Needs you, header | Asking you, Claim expired, Ready for review, Waiting for your decision, Waiting for your OK | Only through the word | warn 9.8:1 dark, 4.9:1 light |
| Green vs amber, colour-blind | everywhere | — | **No.** With deuteranopia or protanopia the two dots are 1.05–1.18:1 apart (Machado 2009 simulation), so they look the same | `c.py` in the scratch notes |
| Signal bars (3) | card top right | High = 3 lit, Low = 1 lit, Medium = none | Weak. The shape reads as connection strength, and the unlit bars are 1.52:1 (dark) and 1.37:1 (light), under the 3:1 non-text minimum | |
| Stage glyphs (dashed, empty, ½, ¾, slashed, check circle) | lane head, rail, drawer | Backlog → Done | Yes for most people (Linear and Plane use the same family). Doing (½) and Review (¾) are close at 16 px | muted |
| `2 agents at most` + pips | Doing head | WIP limit | No. 11 cards sit under "2 agents at most", and the pips count only cards whose claim is still valid, so 11 unclaimed cards look within the limit | |
| Label pills | card top left (when no state) | labels | Yes, but they take the state's place, so the top row changes meaning between columns | 8.8:1 |
| Danger red | — | Not used on cards. Blocked is grey | — | 6.4:1 dark |

**Colour vs the app:** the app sidebar shows Working as the mono braille
spinner in accent-ink, and Needs you as an amber pill with tinted background
and bold text (`web/browser/src/styles/app.css` `.ws-status`). The Board
shows the same agent states as a green pulsing dot and an amber dot, so the
same agent reads two ways in two places. Every colour comes from `--pc-*`,
with no second palette. Text contrast passes AA in both themes: the lowest
is 5.17:1, on the primary button. The failures are non-text: the priority
bars and the dots under colour blindness.

**Layout:** the lane width grows with card count
(`flex-grow = ceil(n/6)`, capped at 4). Backlog, the stage a person watches
least, therefore takes the most width (4×), and Doing gets 2×. An empty
Review folds into a rail with a chevron, so the flow changes shape from day
to day. Needs you lists every row (5 rows, about 270 px) above the board.

**"No agent yet" on cards agents work on:** `stateOf()` knows an agent only
through a claim (`assignee`) or an `agent` link (0.15.0). Cards moved into
Doing by a person, or by an agent that neither claimed nor linked them, show
"No agent yet" even while an agent works on them. The page is truthful about
what it knows. What is missing is the link, plus a way to make one in one
click.

## Decisions (recommendation first)

Each decision lists its effect on the person (P), on agents (A) and on the
system (S).

- **D1 Columns: four tracks, not six lanes sized by count.**
  - Recommended layout:
    - Queue: Ready on top of Backlog, with Backlog as compact one-line rows
      and "Open all in List".
    - Doing: the widest track, two card columns.
    - Waiting: Review on top of Blocked.
    - Done: a narrow track of the 6 most recent rows, plus "N this week" and
      "Show all".
  - Effect:
    - P: work in flight gets the space, and the backlog stops dominating.
    - A: none.
    - S: page layout only, and the store keeps the 6 stages.
  - Alternatives: keep sizing by count; six equal lanes with sideways scroll
    (Jira, Trello); Backlog off the board.
- **D2 WIP display: "3 agents · limit 2" in the Doing header**, with pips. It
  turns into an amber pill when over the limit (GitHub, Jira, Shortcut).
  - Effect:
    - P: sees the limit counts agents, not cards.
    - A: unchanged, since the limit stays advisory for the person and binding
      for claims.
    - S: none.
  - Alternative: today's pips and "2 agents at most".
- **D3 One state language, shared with the app sidebar.** Every state has a
  shape and a word; colour is the third signal.

  | State | Shape | Colour |
  |---|---|---|
  | Working | braille spinner | accent-ink |
  | Asking you | speech bubble in an amber pill | amber |
  | Your review | eye in an amber pill | amber |
  | Decide | split in an amber pill | amber |
  | Your OK | shield in an amber pill | amber |
  | Claim expired | hourglass in an amber pill | amber |
  | Idle | circle with pause bars | grey |
  | Stopped | filled square | grey |
  | Blocked by X | slashed circle, red word | red |
  | No agent | dashed person | grey |

  - Effect:
    - P: tells states apart at a glance, colour-blind included.
    - A: none.
    - S: CSS and icons only.
  - Alternative: keep the dots with better words.
- **D4 One vocabulary.** The words become Idle (today Idle and Answered),
  Stopped (Not running and Stopped), Your review (Ready for review) and Decide
  (Waiting for your decision). Asking you, Claim expired and Your OK stay.
  - Effect:
    - P: one word per meaning across the board, drawer, list and Needs you.
    - S: i18n keys change.
- **D5 Doing without an agent becomes one group with one action.** Doing
  sorts by attention: Needs you, then No agent (compact rows and "Link an
  agent"), then Working, then Idle or stopped.
  - Effect:
    - P: the 5 unowned cards read as one fact with one fix, not 5 grey
      dots.
    - A: a linked agent's live state shows at once (0.15.0 already
      supports this).
    - S: needs a page-side link picker. A rule that an agent claims or
      links a card when it moves it to Doing belongs to the agent tools and
      is out of scope here, so it is recorded as an open item.
  - Alternative: keep "No agent yet" per card.
- **D6 Priority: chevrons instead of signal bars.**
  - Marks:
    - High: ⇈ in text colour.
    - Low: ⌄ in muted colour.
    - Medium: no mark, since the lane order already puts high first.
  - Effect:
    - P: priority reads as priority, not as signal strength, and there are
      no unlit bars at 1.4:1.
    - S: none.
  - Alternative: keep the bars and add Urgent (Linear).
- **D7 Card anatomy.** The parts, top to bottom:
  1. State row: shape, word and time, then priority and id. Only when work
     is in flight.
  2. Title: two lines.
  3. The agent's latest note: one line, only while it works.
  4. Footer: who (mark, name, CLI) or the first label plus "+N", then steps,
     links and the claim time as text instead of a ring. The ring looked
     like a second spinner.
  - Effect:
    - P: every card has the same slots in the same place.
  - Alternative: today's top row, which shows state or labels.
- **D8 Needs you: at most 3 rows, plus "Show all N".**
  - Effect:
    - P: the board starts about 100 px higher, and the amber pills on the
      cards carry the rest.
  - Alternatives: all rows (today); a one-line summary.
- **D9 Empty lanes stay open with one line**, never fold, and never show a
  "0". The empty board and the read error follow the uiux-review dose:
  title, one sentence, one action.
  - Effect:
    - P: the flow has the same shape every day, and an empty lane stays a
      drop target.
- **D10 Stage glyphs stay.** The progress-circle family is the
  industry's (Linear, Plane) and stays neutral. Colour keeps meaning state
  only.
- **D11 Tokens.** The page contract (`__picode/tokens.css`) gains
  `--pc-warn-ink`, `--pc-warn-soft`, `--pc-danger-ink` and
  `--pc-accent-ink`, the app's own values from `theme.css`.
  - Until then the Board derives them with `color-mix` from `--pc-*`.
  - This is a core change, out of scope here and proposed separately.
  - Effect:
    - S: no second palette.
    - P: AA amber text on its amber tint in light. Plain `--pc-warn` on
      its tint is about 4.2:1 (the `theme.css` note); the derived ink
      passes, measured by `audit.js`.

## Open items found
- **Agent tools:** a card moved to Doing by an agent should claim or link
  that agent. Out of scope (agent tools).
- **Core:** the page token contract lacks the `-ink` and `-soft` tones
  (D11).

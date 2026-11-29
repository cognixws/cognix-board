# Board UX study: references (2026-11-29)

These notes compare how 8 boards lay out columns and encode priority, state,
assignee and agent. They follow the style of `docs/benchmarks.md`. Every
source below was read on 2026-11-29. "Unverified" marks anything the official
pages do not document, such as icon shapes, pixel widths or empty-state
wording. Height closed on 2025-09-24
(https://alternativeto.net/news/2025/3/height-project-management-tool-to-shut-down-by-september-2025),
so YouTrack takes its place.

## Linear
- **Grouping:** the board groups by Status by default. Sub-grouping adds
  swimlanes, and `T` collapses them. A hidden column moves to the end of the
  board and still accepts drops. https://linear.app/docs/board-layout
- **Empty columns:** the "Show empty groups" toggle decides whether they
  appear. https://linear.app/docs/display-options
- **Card face:** descriptions never show on the card, and the properties it
  shows are toggled per view. https://linear.app/docs/board-layout ·
  https://linear.app/docs/display-options
- **Priority:** No priority, Low, Medium, High and Urgent. Urgent also
  notifies the assignee. The docs do not describe the bars icon
  (unverified). https://linear.app/docs/issue-property
- **Colour ramps:** due dates and SLAs change colour as they near, and each
  ramp has an icon (a fire icon for SLA), so colour never stands alone.
  https://linear.app/docs/issue-property
- **Agents:** you delegate to an agent through the assignee menu, and the
  person stays the primary assignee. A session moves through pending,
  active, error, awaitingInput, complete and stale. Agent status shows as
  badges on the issue and in a Delegated section. https://linear.app/docs/agents-in-linear ·
  https://linear.app/developers/agent-interaction · https://linear.app/changelog

## GitHub Projects
- **Columns:** any single-select field can drive the columns, and you pick
  which ones show. Column limits are advisory: the header reads count/limit
  and is highlighted when the count goes over.
  https://docs.github.com/en/issues/planning-and-tracking-with-projects/customizing-views-in-your-project/customizing-the-board-layout
- **Copilot:** it appears as an assignee, opens a draft PR and logs
  "Copilot started work". How this shows on a Projects card is not
  documented (unverified).
  https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/troubleshoot-cloud-agent

## Jira Cloud
- **Column limits:** minimum and maximum limits change the header colour,
  red over the maximum and yellow under the minimum. They are visual only.
  https://support.atlassian.com/jira-software-cloud/docs/configure-columns/
- **Swimlanes:** the "Expedite" swimlane sits on top and "Everything else"
  at the bottom. https://support.atlassian.com/jira-software-cloud/docs/configure-swimlanes
- **Flagged:** a flagged card is painted yellow over its whole box.
  https://support.atlassian.com/jira-software-cloud/docs/flag-an-issue/
- **Rovo agents:** an agent is co-assigned next to a person, and a column
  can start an agent when a card enters it.
  https://support.atlassian.com/jira-software-cloud/docs/collaborate-on-work-items-with-ai-agents/

## Trello
- **Collapsed list:** it keeps its name and card count.
  https://support.atlassian.com/trello/docs/collapse-or-expand-a-list/
- **Labels:** by default a label shows only its colour, so colour stands
  alone. The opt-in colour-blind mode adds a symbol to each label.
  https://support.atlassian.com/trello/docs/adding-labels-to-cards/

## Plane
- **States:** every state belongs to one of 5 groups (Backlog, Unstarted,
  Started, Completed, Cancelled), and the group drives behaviour.
  https://docs.plane.so/core-concepts/issues/states
- **Priority:** Urgent, High, Medium, Low or None.
  https://docs.plane.so/core-concepts/issues/properties

## Notion
- **Hidden groups:** you can hide groups and hide empty ones.
- **Card face:** a card is small, medium or large, and you choose which
  properties show and in what order. https://www.notion.com/help/boards

## Shortcut
- **Done:** completed stories are grouped by the week they were completed.
  https://www.shortcut.com/help/stories/stories-page/
- **WIP limit:** it is "a signal… not a lock", and the count turns red at or
  over the limit. https://www.shortcut.com/help/fields-and-features/wip-limits/

## YouTrack (stands in for Height)
- **WIP:** a minimum and maximum per column. Out of range puts a warning in
  the column title, and going over the maximum tints the column.
- **Kanban State:** a blocked card turns pink.
  https://www.jetbrains.com/help/youtrack/cloud/agile-board-settings.html

## Patterns that recur, and what we take
1. **WIP limits warn, they never block, and the breach shows in the header.**
   We take it: the Doing header reads "3 of 2 agents" and turns amber when
   over.
2. **Done is pushed aside, never deleted:** Shortcut groups it by week,
   Linear moves hidden columns last, Trello keeps a count. We take it: Done
   becomes a narrow track with its recent rows and "N this week".
3. **Each state has a category, and the category drives behaviour.** We
   already have this: the six stages are fixed.
4. **The card face is minimal and never shows the description.** We take
   it, and keep the agent's latest note to one line while it works.
5. **Blocked is a strong signal on the whole card or as an icon.** We use
   an icon and a red word. We do not paint the whole card, because
   uiux-review allows one decoration per box.
6. **An agent sits beside a person, and its live state is a session state**
   (working, awaiting input, error, done). We take it: the card shows the
   agent's live state with the words the app's sidebar uses.
7. **Colour alone is still common.** Trello needs an opt-in mode to fix it.
   We refuse colour alone and give every state a shape and a word by
   default.

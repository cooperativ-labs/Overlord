# MCP Apps widgets: host test matrix

Mission coo:1469, objective coo:1469.mv04. Last updated 2026-12-09.

Plan: `planning/feature-plans/mcp-apps-design-board-and-plan.md`. Contract impact: none.

This file records the manual pass per host. It also records the automated suite that
stands in for a host until the hosted MCP server with the render tools is released.

## Status in one paragraph

No real host has rendered the widgets yet. The four render tools
(`overlord_render_mission_cards`, `overlord_render_project_missions`,
`overlord_render_human_action_items`, `overlord_render_queue`) are not on the deployed
hosted MCP server. On 2026-12-09 the claude.ai Overlord connector listed no
`overlord_render_*` tool, nor `overlord_resolve_items`, `overlord_restore_items` or
`overlord_answer_request`. Releasing the backend at contract 182.31.0 (mission item
01f747c5) is the first step for every real-host row below.

Until then, the automated suite runs each built widget as a real MCP App against the
live `/mcp` endpoint. It uses a test host wired like the ext-apps `basic-host`
(`AppBridge`, sandbox proxy, CSP taken from the resource) in headless Chrome. Every row
below marked **human action** has exact steps for the owner.

## Automated results (CI: `.github/workflows/mcp-apps.yml`)

All green locally on 2026-12-09:

- 10 browser tests (`yarn workspace @overlord/mcp-ui test:e2e`).
- 83 backend MCP and render tests.
- 33 widget unit tests.
- The Inspector probe logic, checked against a stand-in that follows the Inspector's
  documented output. The pinned Inspector itself runs only in CI; see the human action
  in the last section.

| Check                                                                                                                        | Mission cards                                                       | Project missions                                                | Action items                                               | Queue                                                                                     | Where                                              |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Resource MIME `text/html;profile=mcp-app`, `_meta.ui.resourceUri`, empty CSP, `prefersBorder`                                | pass                                                                | pass                                                            | pass                                                       | pass                                                                                      | `backend/mcp.test.ts`, e2e test 1, Inspector probe |
| Text fallback: a client without the UI extension gets the same tools, no UI metadata, standalone text and structured content | pass                                                                | pass                                                            | pass                                                       | pass                                                                                      | `backend/mcp.test.ts`, e2e test 2, Inspector probe |
| Result under 150,000 characters, oversized data included                                                                     | pass                                                                | pass                                                            | pass (fixed, see below)                                    | pass (fixed)                                                                              | `backend/mcp.test.ts`, e2e test 3                  |
| A direct `fetch` from the widget is blocked by the CSP                                                                       | pass                                                                | pass                                                            | pass                                                       | pass                                                                                      | e2e test 3                                         |
| Render path with fixture data                                                                                                | pass: expanded card, collapse and expand                            | pass: review newest first, 5 of 7, Show 2 more, executing, next | pass: blocking first, question options                     | pass: three named menus per row                                                           | e2e tests 4–7                                      |
| Write path: confirm, then write                                                                                              | Launch confirms, then calls `overlord_launch_objective`             | n/a (read-only)                                                 | Mark done confirms, resolves, Undo restores                | Model change saves with `expectedRevision`; Move down reorders; Remove asks, then removes | e2e tests 4, 6, 7                                  |
| Write path: refusal and rollback                                                                                             | Launch refused → "Couldn't launch …" shown, nothing marked launched | n/a                                                             | An item resolved elsewhere is not shown as resolved by you | Stale revision refused → menu rolls back to the server's value, note and Retry shown      | e2e tests 4, 6, 7                                  |
| `ui/open-link`                                                                                                               | Open in Overlord → web URL                                          | (covered by cards)                                              | —                                                          | —                                                                                         | e2e test 4                                         |
| `ui/update-model-context`                                                                                                    | —                                                                   | —                                                               | Ticking a row sends its id; nothing is written             | —                                                                                         | e2e test 6                                         |
| `ui/message`                                                                                                                 | —                                                                   | —                                                               | Ask agent sends a user message with the rows               | —                                                                                         | e2e test 6                                         |
| Theme switch from the host                                                                                                   | pass                                                                | pass                                                            | pass                                                       | pass                                                                                      | e2e test 8                                         |
| 390px (mobile) and 1280px, no sideways scroll, size reported                                                                 | pass                                                                | pass                                                            | pass                                                       | pass                                                                                      | e2e test 9                                         |
| Accessible names (Chrome's accessibility tree)                                                                               | pass                                                                | pass                                                            | pass: checkboxes "Share with chat: …"                      | pass: "Agent/Model/Effort for …"                                                          | e2e test 10                                        |
| Keyboard reach and visible focus                                                                                             | pass (4 controls)                                                   | pass (16)                                                       | pass (15)                                                  | pass (11)                                                                                 | e2e test 10                                        |
| Text contrast ≥ 4.5:1, light and dark                                                                                        | pass (fixed)                                                        | pass (fixed)                                                    | pass (fixed)                                               | pass (fixed)                                                                              | e2e test 10                                        |
| Touch targets ≥ 44×44 at 390px                                                                                               | pass (fixed)                                                        | pass (fixed)                                                    | pass (fixed)                                               | pass (fixed)                                                                              | e2e test 10                                        |

CI uploads screenshots of every widget in light, dark, 390px and 1280px, the confirm
and refusal states, and `accessibility-report.json` as the `mcp-apps-screens` artifact.

### Defects found and fixed in this objective

1. **Action items and queue results could pass 150,000 characters.** The 110,000
   budget counted only the structured content. The text fallback repeats every row and
   travels in the same result. With 100 items at the field maximums, the whole result
   was 213,188 characters; a 600-entry queue was 200,044. Both fits now count the text
   too: action items page on, and the queue marks itself truncated.
   (`mcp/render-action-items.ts`, `mcp/render-queue.ts`)
2. **Muted text below 4.5:1 in light mode.** It measured 4.2–4.4:1 on the muted and
   emerald grounds. The widgets now use a slightly darker muted foreground; the shared
   web-app token is unchanged. (`packages/mcp-ui/src/styles/widget.css`)
3. **Touch targets under 44px on mobile.** Affected: Refresh (28–36px), filter chips
   (28px), Open in Overlord and Open board (36px), and checkbox labels (28px wide). There
   is now a 44px floor when the host reports a mobile platform or a coarse pointer.
   (`widget.css`)
4. **Copy: "Show 2 more in in review".** It now reads "Show 2 more · In Review".
   (`widgets/project-missions/ProjectMissions.tsx`)

## Manual pass per host

Legend:

- **human action**: not run; the steps are in the next section.
- **n/o**: Overlord does not offer this.

Every real-host cell is a human action until the release. No result here is guessed.

| Host                        | Four widgets render                                                                                                                                                     | Inline height on mobile                                      | Fullscreen                                            | updateModelContext reaches the model (and message fallback) | sendMessage consent | openLink     | Write confirmations                                    | OAuth sign-in and expiry      | Owner                 |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------- | ------------------- | ------------ | ------------------------------------------------------ | ----------------------------- | --------------------- |
| Claude web                  | human action                                                                                                                                                            | n/a (desktop)                                                | n/o: no shipped widget requests fullscreen (deferred) | human action; documented behaviour unknown                  | human action        | human action | human action                                           | human action                  | Jake (release + pass) |
| Claude desktop              | human action                                                                                                                                                            | n/a                                                          | n/o                                                   | human action                                                | human action        | human action | human action                                           | human action                  | Jake                  |
| Claude iOS                  | human action                                                                                                                                                            | human action; height is capped, so lists page with Show more | n/o                                                   | human action                                                | human action        | human action | human action                                           | human action                  | Jake                  |
| Claude Android              | human action                                                                                                                                                            | human action                                                 | n/o                                                   | human action                                                | human action        | human action | human action                                           | human action                  | Jake                  |
| ChatGPT web                 | human action (Developer Mode)                                                                                                                                           | n/a                                                          | n/o                                                   | human action                                                | human action        | human action | human action; ChatGPT also confirms write tools itself | human action                  | Jake                  |
| ChatGPT mobile              | human action                                                                                                                                                            | human action                                                 | n/o                                                   | human action                                                | human action        | human action | human action                                           | human action                  | Jake                  |
| ChatGPT desktop app         | human action: support unconfirmed; record what happens, text only included                                                                                              | human action                                                 | n/o                                                   | human action                                                | human action        | human action | human action                                           | human action                  | Jake                  |
| Claude Code (text fallback) | Text fallback verified against a client that does not declare the UI extension (e2e test 2, `backend/mcp.test.ts`). Human action: confirm in Claude Code once released. | n/a                                                          | n/a                                                   | n/a                                                         | n/a                 | n/a          | Write tools ask in Claude Code's own permission prompt | human action (`/mcp` sign-in) | Jake                  |

## Human actions: exact steps

### A. Release (blocks every row)

1. Apply the pending migrations (mission items 0e758d7e and c5561f05).
2. Release the backend, CLI and connectors at contract 182.31.0 (mission item 01f747c5).
   The Dockerfile builds the widgets and copies them to `backend/mcp-ui`. Check after
   deploy that `resources/read` of `ui://overlord/objective-queue.html` returns the
   built page, not the inline fallback.
3. Check with the Inspector from a machine with Node 24.22.1 or later:
   `npx --yes @modelcontextprotocol/inspector@2.18.0 --cli --transport http --server-url https://<host>/mcp --method tools/call --tool-name overlord_render_queue --tool-args-json '{}' --app-info --advertise-apps`.
   Sign in when asked. Expect exit 0, `hasApp: true`, `resourceMimeType: text/html;profile=mcp-app`, an empty CSP and `prefersBorder: true`.

### B. Fixture data in a disposable workspace

Run each check in a workspace with all of the following:

- A project with six or more missions in its review column (so Show more appears) and at
  least one executing and one next mission.
- A delivered objective with three human actions, one of them blocking.
- An open choice question.
- A Run Queue with three or more queued objectives on an agent with two or more models.

`yarn workspace @overlord/mcp-ui fixture:server` prints the same shapes against a local
database, as a reference.

### C. Per-host pass (repeat for each row)

1. **Connect.** Add the connector with the `/mcp` URL: in Claude, Settings → Connectors;
   in ChatGPT, Developer Mode → Create connector. Complete OAuth. Record whether consent
   names the client and scopes.
2. **Widgets render.** Ask each of the following and record whether a widget appears
   (not only text), in both light and dark mode.
   - "Show my missions as cards": mission cards.
   - "Show the missions for <project>": project missions.
   - "What needs me in Overlord?": action items.
   - "Show my Run Queue": queue.
3. **Inline height (mobile only).** On project missions, record whether the list is
   clipped, whether Show more appears and works, and whether the frame resizes after
   Show more.
4. **Fullscreen.** Record whether the host offers its own expand control on the widget
   frame and whether the widget lays out in it. Overlord does not request fullscreen yet.
5. **updateModelContext.** In action items:
   - Tick one row.
   - In the chat, ask "Which items did I select?"
   - Record whether the model names the item without being told; that means
     `ui/update-model-context` reached it.
   - Then press "Ask agent about these" and record that the message arrives (the
     fallback).
6. **sendMessage consent.** On "Ask agent about these", record whether the host asks
   before sending and what it shows.
7. **openLink.** Press "Open in Overlord" on a card. Record whether the host asks first
   and whether the right mission opens.
8. **Write confirmations.** Run each write below. For each, record the widget's own
   confirm, any host prompt, and the result.
   - Mission cards: Launch first objective.
   - Action items: Mark done, then Undo.
   - Action items: answer the choice question.
   - Queue: change a model.
   - Queue: Move down.
   - Queue: Remove, then Keep, then Remove.

   Then the stale case: change the same objective's model in the web app, change it again
   in the widget, and record that the widget refuses, rolls back and offers Retry.

9. **OAuth expiry.**
   - Revoke the connector's token in Overlord (Settings → Access tokens) or wait for
     expiry.
   - Call a render tool and record how the host asks to reconnect.
   - Reconnect, and record that the widget works again.
10. **Record.** Fill in the row above: pass, fail (with what happened), or not offered,
    with a screenshot link. Make a mission item for each failure, with an owner.

### D. Inspector in CI

Run the MCP Apps workflow once (Actions → MCP Apps → Run workflow). Confirm the step
"MCP Inspector CLI probe of each render tool" is green. It has not run on a real
Inspector yet: installing it locally was not allowed in this session.

# Overlord ChatGPT App publication packet

Last reviewed: 2026-12-09

## Submission assessment

**Not ready to submit publicly yet.** The MCP server, OAuth discovery flow,
scoped token issuance, tool schemas, risk annotations, and presentation-only
widget resources are implemented. The public submission remains blocked on a
real public deployment, verified publisher identity, published privacy and
terms pages, reviewer demo credentials, final screenshots, and a manual
ChatGPT web/mobile smoke test.

## App listing draft

| Field | Draft |
| --- | --- |
| App name | Overlord |
| Short description | Plan, track, and deliver engineering work from ChatGPT. |
| Long description | Overlord connects ChatGPT to your authorized engineering workspaces. Find projects and missions, inspect matching objectives and delivery history, create clearly scoped work only when you ask, and keep mission progress up to date. Overlord uses OAuth and your existing workspace permissions; it never accesses your local files, runners, worktrees, or branches from ChatGPT. |
| Publisher | **TODO:** verified individual or business name in the OpenAI Platform Dashboard. |
| Logo | **TODO:** supply a square, high-resolution brand logo that matches the published app name; avoid OpenAI marks or implied endorsement. |
| Screenshots | **TODO:** capture the project selector, mission list, objective viewer, and file-change viewer in ChatGPT, using the portal's current required dimensions. |
| Privacy policy | **TODO:** publish a production URL, for example `https://<public-domain>/privacy`; do not submit a placeholder. |
| Terms | **TODO:** publish a production URL, for example `https://<public-domain>/terms`; do not submit a placeholder. |

## Public tool surface

| Tool | User-visible behavior | Safety annotation |
| --- | --- | --- |
| `overlord_resolve_project` | Resolves a project the user identifies. | Read-only |
| `overlord_list_project_statuses` | Lists one project's board column names and types. | Read-only |
| `overlord_search_missions` | Searches mission anchors across authorized workspaces, with matched objectives and deliveries plus filtering and completeness metadata. | Read-only |
| `overlord_load_mission_context` | Shows one mission's objectives, history, artifacts, and shared context. | Read-only |
| `overlord_render_mission_cards` | Draws missions as cards (one, a set of ids, or a search's top results) with their objectives; Launch asks first. | Read-only; widget `ui://overlord/mission-cards.html` |
| `overlord_render_project_missions` | Draws one project's review, executing and next missions in board order, with Show more. | Read-only; widget `ui://overlord/project-missions.html` |
| `overlord_render_human_action_items` | Draws what needs the person: open human actions and agent questions, blocking first. Mark done, Dismiss, Undo and answering are explicit; ticking a row only shares it with the chat. | Read-only; widget `ui://overlord/action-items.html` |
| `overlord_render_queue` | Draws the Run Queue with agent, model and thinking menus, up/down and remove. | Read-only; widget `ui://overlord/objective-queue.html` |
| `overlord_resolve_items` / `overlord_restore_items` | Marks human actions done or dismissed with a reason, and undoes that. Called by the action-items widget after a confirm. | Write |
| `overlord_answer_request` | Answers an agent question or choice as the person, refusing a stale revision. | Write |
| `overlord_launch_objective` | Queues one objective's normal execution request. Called by the mission-cards widget after a confirm. | Write |
| `overlord_reorder_run_queue` / `overlord_queue_objective` | Reorders the Run Queue, or removes an entry (`remove: true`). Called by the queue widget; Remove asks first. | Write |
| `overlord_create_mission` | Creates a draft mission in an explicit project. | Write; no implicit project selection |
| `overlord_add_objectives` | Adds draft objectives to a mission. | Write |
| `overlord_update_objective` | Rewrites the title in any state, turns auto-advance on or off, edits instruction text on draft/future objectives, and/or changes the agent, model and thinking level (the queue widget passes `expectedRevision` and rolls back on `objective_conflict`). | Write |
| `overlord_attach_session` | Begins requested mission work. | Write |
| `overlord_update_session` | Posts requested mission progress or a decision. | Write |
| `overlord_deliver_session` | Delivers requested completed work. | Write |

The table lists the tools a reviewer meets in ChatGPT; the server lists more
(see the public MCP docs). Every tool has `openWorldHint: false`: none publishes
external content. Every tool has `destructiveHint: false` except
`overlord_delete_missions` and `overlord_delete_objectives` (`true`; soft deletes
that need `confirm: true` after the person approves the resolved list). Write tools
are marked `readOnlyHint: false`, are narrowly scoped to the caller's authorized
workspaces, and require explicit user intent in their descriptions. The server
provides input and output schemas plus `structuredContent`; the presentation
resources are self-contained and have an empty resource/network/frame CSP.

## Widgets (MCP Apps)

The four render tools link their widget with the portable MCP Apps metadata
(`_meta.ui.resourceUri`, plus the `openai/outputTemplate` alias) and serve it as
`text/html;profile=mcp-app` with `_meta.ui.csp` empty and `prefersBorder: true`.
A widget is one self-contained file: it makes no network request of its own and
reaches Overlord only through the host bridge (`tools/call` on the tools above,
`ui/open-link` for Open in Overlord, `ui/message` for Ask agent,
`ui/update-model-context` for ticked rows). It renders only the tool result,
follows the host theme, and has no host-specific calls. Every render tool also
returns standalone text, so a client without MCP Apps support (or a host that
fails to render) still shows the same data. Results stay under about 150,000
characters, text and structured content together, paging or marking
`truncated` instead.

Only a client that declares the `io.modelcontextprotocol/ui` extension at
`initialize` sees the UI metadata; others get text only. ChatGPT and Claude
declare it; the upstream ext-apps `basic-host` example and the MCP Inspector CLI
do not unless told to (the Inspector needs `--advertise-apps`).

### Automated evidence (CI: `.github/workflows/mcp-apps.yml`)

- `backend/mcp.test.ts`: render-tool annotations, resource MIME, empty CSP,
  `prefersBorder`, the text-only fallback for a client without the extension,
  and full results under 150,000 characters with oversized data.
- `packages/mcp-ui/e2e/widgets.e2e.test.ts`: each built widget in a test host
  wired like the ext-apps `basic-host` (`AppBridge` + sandbox proxy, CSP from
  the resource) in headless Chrome against the live `/mcp` endpoint and a
  seeded database. Covers each render path, each write path including the
  confirm, a refused stale write and its rollback, Undo, theme switch, 390px
  and 1280px widths, open-link and message events, blocked direct network
  access, and accessibility (names, keyboard reach and visible focus, 4.5:1
  contrast in both themes, 44px targets on mobile). Screenshots and an
  accessibility report are uploaded as the `mcp-apps-screens` artifact.
- `packages/mcp-ui/e2e/inspector-probe.ts`: MCP Inspector CLI
  (`--app-info --advertise-apps`, plain `--app-info`, `tools/call`) for each
  render tool.

The manual host pass (Claude and ChatGPT web, desktop and mobile) is recorded in
`planning/feature-plans/mcp-apps-host-matrix.md`.

## Authentication and error behavior

1. ChatGPT discovers `/.well-known/oauth-protected-resource/mcp`, then the
   authorization-server metadata.
2. It registers a public OAuth client, uses authorization-code + PKCE, and
   opens `/oauth/authorize`, which routes to the signed-in Overlord approval
   page.
3. The approval page names the client, redirect host, and requested scopes.
   Denial redirects with `access_denied`; invalid requests show a clear browser
   error instead of silently approving.
4. Approval creates a workspace-scoped, 90-day `mission_lifecycle` token. The
   code is single-use and expires after five minutes. Failed PKCE/client/resource
   exchanges revoke the token before returning `invalid_grant` or
   `invalid_target`.
5. Missing, malformed, revoked, or expired bearer credentials return `401` from
   `/mcp` with `WWW-Authenticate: Bearer` protected-resource metadata. The
   client can reconnect rather than receiving a misleading tool result.

This matches OpenAI's current requirement for OAuth 2.1 MCP authorization,
protected-resource metadata, PKCE, and resource binding. [OpenAI authentication guide](https://developers.openai.com/apps-sdk/build/auth)

## Private conversation capture

As of 2026-12-04, `overlord_attach_session` attaches the objective through
ordinary hosted MCP. ChatGPT conversation capture is disabled on all hosts.
In the signed-in host trial, Work web sometimes returned a matching private
URL through `openExternal`, and signed-in iPhone Safari reopened that chat.
The Mac and iPhone apps omitted the URL. The callback accepted a substituted
candidate, so a valid private URL and an authenticated Overlord owner do not
prove which ChatGPT conversation invoked attach. `openai/session` is an
anonymized correlation marker. [OpenAI plugin reference](https://developers.openai.com/plugins/reference)

Before enabling capture for a host, verify a documented provider mechanism
that binds the exact private conversation to the attach request. Verify both a
fresh and a refreshed staging app registration. If the supported mechanism
uses a widget, check the authored domain and generated sandbox origin, keep
capture data in widget-only result `_meta`, and verify the HTTPS callback
origin in `openai/widgetCSP.redirect_domains`.

## Deployment and reviewer setup

1. Deploy the backend on a public HTTPS domain with `OVERLORD_MCP_ENABLED=true`.
2. Set `OVERLORD_PUBLIC_URL` or `OVERLORD_WEBAPP_PUBLIC_URL` to that canonical
   HTTPS origin. Deploy the web app with the matching OAuth proxy/discovery
   configuration when it is on a different origin.
3. Confirm unauthenticated `GET /mcp` returns `401` and a protected-resource
   `WWW-Authenticate` header; confirm the two protected-resource paths and
   authorization-server metadata return JSON.
4. In ChatGPT Developer Mode, connect the exact public `/mcp` URL. Complete the
   OAuth consent flow, search a mission, inspect context, and perform one
   explicit create/update/deliver test in a disposable workspace.
5. Create a fully featured reviewer account with sample projects and missions.
   It must work without MFA, network allowlists, or additional setup. Record
   test prompts and expected results.
6. Verify the four widgets on ChatGPT web and mobile with the steps in
   `planning/feature-plans/mcp-apps-host-matrix.md` and record the results
   there. Check widget console/UI errors, loading/error states, and that no
   private tokens or local paths are rendered.

OpenAI requires a public, non-test MCP domain and a resource CSP for an app
submission; tool scans import schemas, annotations, UI metadata, and server
instructions. [OpenAI submission guide](https://developers.openai.com/apps-sdk/deploy/submission)

## Submission checklist

- [ ] Publisher identity is verified under the exact directory name.
- [ ] Submitter has `api.apps.write`; reviewers have `api.apps.read`.
- [ ] Production HTTPS MCP URL is reachable outside the company network.
- [ ] OAuth discovery, dynamic registration, consent, PKCE, denial, expiry,
  revocation, and invalid-resource cases pass against the production origin.
- [ ] Tool scan shows every listed tool, input/output schemas, annotations, and
  the four render tools' widget metadata.
- [ ] The MCP Apps CI workflow is green on the submitted commit.
- [ ] Tool annotations and submission justifications accurately match behavior.
- [ ] Privacy policy is public and covers data categories, purposes, recipients,
  retention, deletion controls, and tool-result handling.
- [ ] Terms of use are public and linked in the submission.
- [ ] Reviewer account credentials and sample data are active and MFA-free.
- [ ] Screenshots accurately show the four working widgets.
- [ ] Test prompts, expected responses, and manual web/mobile results are
  recorded.
- [ ] App name, description, logo, company URL, localizations, and public
  countries are final.
- [ ] Security review covers prompt injection, input validation, scopes, audit
  logging, retention, and least-privilege data handling.

OpenAI's guidelines require transparent auth, minimal inputs, accurate action
labels, predictable errors, and a published privacy policy; reviewers also
require demo credentials for authenticated apps. [OpenAI app submission guidelines](https://developers.openai.com/apps-sdk/app-submission-guidelines)

## Follow-up tasks blocking public publication

1. Provision and monitor the production HTTPS MCP endpoint with an exact
   production CSP.
2. Publish privacy policy and terms pages at final URLs.
3. Complete OpenAI organization or individual verification and grant app
   management permissions.
4. Create, test, and securely deliver a reviewer demo account with sample data.
5. Capture final branding assets and screenshots, then complete Developer Mode
   web and mobile smoke tests.
6. Decide whether the 90-day non-refreshable MCP token lifetime is the desired
   product policy; document the reconnect experience if retained.

# Overlord authorization

Part of the Overlord contract. [CONTRACT.md](CONTRACT.md) defines its scope, precedence and change protocol.

## Component Registry

### 7. Auth Layer

**Stable identifier**: `auth`
**Reference spec**: this document; design background (non-normative): [`auth/docs/07-user-token-authentication.md`](../auth/docs/07-user-token-authentication.md), [`auth/docs/08-role-based-access-control.md`](../auth/docs/08-role-based-access-control.md)

Owns:

- Token creation, rotation, revocation, tombstoning of revoked credentials, and hash storage
- Role assignment CRUD
- Permission check interface
- Audit log attribution fields
- Better Auth implementation tables (`user`, `session`, `account`, `verification`, `apikey`) — these are auth-internal and must not be read directly by other components
- Self-service account deletion trigger (`user.deleteUser`), delegating the cascade to a backend-supplied callback
- Account-connection ownership and credential envelopes: AES-256-GCM envelopes whose additional authenticated data binds the owner profile, organization, provider, and connection id, with the key and key id from server configuration; PKCE verifiers and OAuth `state` are stored encrypted and hashed respectively. Organization-scoped Knowledgebase routes require an active membership in a live workspace in the selected organization.
- Account connections use only `connection-v1` envelopes. The explicit current key `ACCOUNT_CONNECTIONS_ENCRYPTION_KEY` takes precedence over the platform key derived by HKDF-SHA256 from `BETTER_AUTH_SECRET` (at least 32 characters). The platform id `platform-<16 hex>` fingerprints the derived key and changes when the secret rotates. The `platform-*` namespace and retired personal-provider key ids are reserved. A missing key configuration answers `unavailable` (503) and keeps the envelope. A replaced key or authentication failure requires reauthorization and erases the credential. An envelope opened with the platform key can be re-sealed under the explicit key during use. Keys and plaintext remain private to the server and the migration runtime.
- Personal GitHub repository authorization (profile-scoped OAuth, run by the account-connections module with a confidential client): a distinct, explicit grant requesting exactly `repo read:org` with `allow_signup=false`, separate from Better Auth GitHub sign-in through the same `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` registration; profile-bound, hashed, single-use `state` with a 10-minute expiry in `account_connection_authorizations` (at most five open per connection), bound to its provider so a state issued for one provider is never consumed by another provider's callback; a PKCE S256 challenge always sent, with the verifier sealed under the provider's write key. The callback stays `GET /api/auth/callback/github/repository`, mounted before the Better Auth `/api/auth/*` wildcard. A grant without both `repo` and `read:org` stores nothing and finishes `failed` with `insufficient_scope`; a GitHub account already live on another profile finishes `failed` with `account_in_use`. Use refreshes an expiring token under the module's refresh lease and persists the rotated credential before use; a refresh rejected with `bad_refresh_token` (or a missing refresh token) marks the connection `reauthorization_required`; an upstream 401 is retried once after a forced refresh and a second 401 marks it `reauthorization_required` (`invalid_grant`); a `/user` identity that no longer matches the stored account marks it `reauthorization_required` (`identity_changed`). `lastErrorCode` additionally admits `insufficient_scope`, `account_in_use`, `identity_changed` and `account_lookup_failed`. Disconnect erases the credential first, then revokes the token upstream (best-effort)
- Sign-up/sign-in email verification: an optional `sendVerificationEmail` callback (`CreateAuthOptions.sendVerificationEmail`) delegates delivery to a backend-supplied sender, mirroring the `onDeleteUser` delegation pattern. When provided, Better Auth also enables `emailAndPassword.requireEmailVerification` so unverified accounts cannot sign in. When omitted (the default, e.g. Local/offline editions with no configured email provider), verification stays fully disabled and behavior is unchanged. The backend's concrete sender (`backend/email-verification.ts`) uses Resend, configured via the `RESEND_API_KEY` env var and the `notifications.cooperativ.io` sending domain
- Numeric one-time codes (OTP): an optional `sendEmailOTP` callback (`CreateAuthOptions.sendEmailOTP`) enables Better Auth's `emailOTP` plugin (6-digit codes, 1-hour expiry), the same caller-supplied-callback pattern as `sendVerificationEmail`. When enabled, the sign-up verification email carries **both** the existing magic link **and** a real 6-digit code minted via `auth.api.createVerificationOTP` and passed to `sendVerificationEmail` as `otp` — replacing the previous behavior of showing the raw (untypable) verification link token in the code block. The plugin also exposes `/api/auth/email-otp/*` server endpoints (notably `verify-email`, `check-verification-otp`, `send-verification-otp`, `sign-in/email-otp`, `forget-password`/`reset-password`) and the corresponding `authClient.emailOtp.*` client methods for typed-code sign-in and password reset. When `sendEmailOTP` is omitted, the plugin is left off and no OTP endpoints exist. The backend sender is `emailOTPSenderFromEnv()` in `backend/email-verification.ts` (Resend-backed)
- Hosted MCP OAuth consent and token issuance: OAuth approval creates a scoped `USER_TOKEN` with the `mission_lifecycle` preset after an authenticated browser session approves the request. Authorization codes are short-lived, single-use, PKCE-protected, and exchanged for bearer access tokens; refresh tokens are not issued (the token endpoint supports only the `authorization_code` grant). A code that expires unexchanged, or whose exchange fails its client/PKCE/resource checks, revokes the `USER_TOKEN` it would have delivered, so no orphaned active token outlives its authorization code.

Does NOT own:

- User identity schema (co-owned with Database Layer via schema contract)
- Application business logic gating (callers act on the result of a permission check)

### User tokens

- **Ownership.** A `USER_TOKEN` is owned by the creating user account, visible and
  manageable only by that user, and usable across any workspace where that user has
  active membership; listing is independent of the currently active workspace.
  Workspace authorization remains per-workspace through RBAC. Consent narrows, it never
  grants: a token the user mints for themselves (CLI login, settings) consents to every
  current and future workspace in that user's organization and asks for no selection; a
  third-party OAuth client's token carries whatever the approval screen selected. Either
  way, effective access is that consent intersected with live membership and
  per-workspace RBAC.
- **Secrets.** Secrets are high-entropy with the recognizable `out_` prefix. Only a hash
  and a non-secret lookup prefix are stored. The raw secret is shown exactly once, at
  creation; token lifecycle operations never return it otherwise, and tokens minted
  internally by cloud `ovld auth login` are stored directly as CLI credentials and are not
  printed. Raw tokens are never logged, and `out_…`-shaped values are redacted from CLI
  diagnostics. List output never reveals raw secrets.
- **Lifecycle.** Creation takes a user-supplied label and defaults `expires_at` to 90 days
  from creation when no expiry is supplied (`DEFAULT_USER_TOKEN_TTL_DAYS`); callers may pass
  an explicit expiry, or an explicit `null` to mint a non-expiring token. Revoked tokens
  fail authentication immediately. A label can be changed without changing the secret. A
  successful authentication updates the last-used timestamp.
- **Authentication.** Token authentication resolves to a user identity before permission
  checks and must not derive authorization scope from the token's issuance workspace.
  Revocation and expiry are checked before scope evaluation.
- **Scopes.** A token is created with a `scope` preset. `full` persists no scope rows and
  inherits the full permissions of its creating user's roles. `mission_lifecycle` and
  `project_automation` persist the grant patterns of `MISSION_LIFECYCLE_GRANTS` and
  `PROJECT_AUTOMATION_GRANTS` (`auth/src/rbac/permissions.ts`) into `user_token_scopes`;
  neither includes `user_token:self:*`, so a scoped token cannot mint further tokens.
  Effective permissions are the owner's role grants in the requested workspace
  **intersected with** the token's scope grants. Absence of scope rows means "no
  token-level restriction". Scopes can only restrict, never exceed, the user's current
  role: if the user's role is reduced in a workspace, the token becomes less powerful
  there automatically. The `requirePermission` gate enforces this uniformly across REST,
  protocol, and runner routes.
- **`project_automation`.** It is minted with a required, non-empty `projectIds` list
  (rejected for the other presets), persists the selected projects in
  `user_token_projects`, and its selection is immutable: a different selection is a new
  token. Issuance validates that the owner can `project:read` and `mission:create` in every
  selected project and derives workspace consent from the selection:
  `user_token_workspaces` receives exactly the owning workspaces and `all_workspaces` stays
  `false`. At authentication the selected project ids join the request authorization
  snapshot. Two default-deny layers then apply. First, the `/api`, `/ext`, `/sync`, and
  `/realtime` guards admit only this route allowlist; every other route returns `404`
  before a handler runs: `GET /api/authorized-workspaces`, `GET /api/projects`,
  `GET /api/projects/:id`, `GET /api/projects/:id/statuses`,
  `GET /api/projects/:id/tags`, `GET /api/projects/:id/missions`, `POST /api/missions`,
  `GET /api/missions/:id`, `GET /api/missions/:id/objectives`,
  `GET /api/missions/:id/events`, `GET /api/missions/:id/deliveries`,
  `GET /api/missions/:id/artifacts`, `GET /api/missions/:id/context`,
  `GET /api/missions/:id/file-changes`, `GET /api/search/v3`,
  `GET /api/objectives/:id/attachments`, `GET /api/storage/attachments/:storageKey` (the
  attachments bucket only), `GET /realtime`, `GET /sync/changes`,
  `POST /mcp`, and `POST /api/protocol/:subcommand` for exactly `create`
  (project form only), `load-context`, `search`,
  `discover-project` (`--project-id` form only; the working-directory form and the
  `project_selection_required` choice list would name hidden projects), `statuses`,
  `list-deliveries`, `objective-changes`, `attachment-list`, `attachment-download-url`, and
  `auth-status`. `GET /api/meta`, legacy `GET /api/missions/search`, the `/api/agent-requests`
  readers, protocol `read-context`, and every `/ext/*` route are deliberately outside the
  list even where a grant would pass; they may be added later only with the project
  predicate in place. No route on the list is widened for any other caller. `GET /api/missions/:id` does not record
  `mission_status_seen` for this preset. Second, one project-scope predicate makes any
  project, mission, objective, attachment storage key, or agent request outside the
  selection read as `404` without revealing existence, for UUID and display-id addressing
  alike, while account-wide lists, search, `/sync/changes`, and SSE filter by the
  selection before pagination and totals; no `project_id IS NULL` change row reaches the
  preset. Protocol `create` requires `mission:create` in its target project for every
  caller; `prompt`, `record-work`, `add-objectives`, inbox capture, and all session,
  launch, queue, token, webhook, and administration commands are denied for this preset
  before any write.
- **Private conversation references (ADRs 0122 and 0123).** Only a signed-in session
  with normal `mission:read` and `objective:read` and the same active workspace
  membership that attached can read links. Workspace admins have the same owner
  test. All `USER_TOKEN` callers, automation, MCP context, exports and sync
  payloads omit destinations. The internal Codex write uses the live scoped
  control-plane channel heartbeat and checks the exact session, observed
  thread, runner-claimed device fingerprint, launch, and attaching member.
  Session keys and native IDs alone grant no access to this service. The
  destination and credential are excluded from events, errors and logs.
- **No route is exempt.** The bounds above apply to every route a token reaches,
  including those whose role requirement is derived rather than a single grant. Workspace
  management (rename, delete, members, roles, invitations, objective export) needs the
  target workspace in the token's consent (404 otherwise) and the operation's permission
  in its scope (403); organization administration and organization image upload need the
  token bound to that organization (404) and consenting to every live workspace of it
  (403); workspace creation needs the token's own organization and `ADMIN` in a consented
  workspace. Workspace, organization and notification lists narrow to the token's
  organization and consented workspaces, as `GET /api/authorized-workspaces` does. A token
  accepts a workspace invitation only when its scope is unrestricted, it is bound to the
  invited workspace's organization and it consents to every workspace of it. A route that
  changes stored state requires the write action, not only read access. Sessions keep the
  membership-derived checks; the loopback local operator alone may fall back to the oldest
  active human profile, and an authenticated caller whose profile is missing or deleted is
  refused rather than given another identity.
- **Creator-token attribution.** Every mission a direct `out_` bearer creates is stamped
  with `missions.created_by_token_id` (a soft reference, no foreign key) and
  `missions.created_by_token_label` (a label snapshot), exposed read-only as
  `MissionDto.createdByToken`. Rename changes only future snapshots; revoke and
  soft-delete leave attribution readable; scheduled duplicates never copy it.

### Role-based access control

- **Permissions are domain capabilities.** Permission names are domain-oriented strings
  such as `mission:create` or `execution_request:claim`, never database table names
  unless the table also represents a stable domain resource. Grants support wildcard
  expansion (`mission:*`, `*`) and self-scoped permissions such as `user_token:self:*`.
  Business logic calls the authorization service for a capability; it does not check for
  specific role names. Token scopes reuse the same canonical permission names.
- **Default roles.** The default policy provider is backed by `overlord.rbac.toml`, which
  defines the role grants and permission groups. `ADMIN` grants `*`. `PUBLIC` is the
  unauthenticated read role for intentionally public resources (public workspace,
  organization and user images).
- **Last administrator.** A workspace's last `ADMIN` cannot be removed or demoted, and an
  organization's last admin cannot be removed.
- **Approval answers are owner-only (ADR 0094).** Answering a `permission` request (a command
  or file-change approval) on a control-plane session channel runs code on the launching
  member's machine, so `session:attach`, which every default role holds, is not enough: only
  the workspace member who created the channel may answer it. The check is resource-derived and
  applies to every credential family that reaches the resolve route; a channel credential can
  never resolve a request at all.
- **Post-delivery narrative publication (ADR 0076).** Protocol `delivery-summary-context`
  and `publish-delivery-summary` require live user or token authentication, current
  workspace membership, project scope and `event:create`, and act only on a publication
  whose originating workspace member is the caller. A session-bound publication also
  requires the original session key of the session that delivered it; that session's
  delivered, ended state is accepted for these two commands only, and an ended undelivered
  or deleted session is invalid. A record-work publication is sessionless and bound to its
  member. A token rotated by the same member works if its current grants allow; a revoked
  token never does. Publication and operation ids are non-secret references, not
  credentials. A `project_automation` token is denied; `full`, `mission_lifecycle` and
  hosted MCP OAuth grants follow the member's current role. Unknown, foreign, other-member
  or out-of-scope publications answer the same 404. No other ended-session update, close
  or edit authority follows, and another agent or person cannot borrow the opportunity.

### Native GitHub sign-in recovery

Native clients start `GET /api/auth/desktop/github`, receive a browser-owned
GitHub authorization redirect, and finish at `GET /api/auth/desktop/callback`.
Success returns `overlord://auth/callback?ticket=...`; the opaque, single-use
60-second ticket is exchanged at `POST /api/auth/desktop/exchange` for a bearer
session. Failures return the same native callback with `error=access_denied`,
`state_mismatch`, or `sign_in_failed`, without a ticket. Clients validate the
callback scheme, host and path and display bounded, local error text.

The REST adapter may share the initial validated GitHub callback response for
up to 60 seconds with an identical retry bearing both the original signed
Better Auth state cookie and a random HttpOnly native-flow cookie. Recovery is
bounded and process-local; it must not re-exchange a provider code, bypass state
validation, or return a response to a different browser or changed callback.
The native-flow cookie expires after ten minutes. Missing/expired recovery
requires a fresh sign-in. `/api/auth/error` returns native errors only for a
recognized native browser flow; other callers get a useful status page, never
an unconditional redirect to the backend root. These responses are not cached.
Recovery diagnostics log only hashed correlation identifiers and lifecycle events.

## Interaction Surfaces

### MCP Server → Auth (Hosted Agent Auth Surface)

- **Transport**: HTTP bearer credentials on `POST /mcp`. The `GET /mcp` probe returns 405 without authentication.
- **Discovery**: `GET /.well-known/oauth-protected-resource` and
  `GET /.well-known/oauth-protected-resource/mcp` advertise the MCP resource URL
  and its authorization-server issuer. With `OVERLORD_MCP_PUBLIC_URL` configured
  as an HTTPS origin, both backend documents advertise that root resource and
  issuer. The gateway serves the root discovery document and uses its absolute
  URL in the `WWW-Authenticate` challenge on an MCP 401.
- **Authorization server**: OAuth-aware clients use dynamic registration (`POST /oauth/register`), browser approval (`GET /oauth/authorize` redirecting to the web approval page), authorization-code + PKCE token exchange (`POST /oauth/token`), and token revocation (`POST /oauth/revoke`).
- **Hosted ingress** (ADRs 0168 and 0169): the configured issuer's authorization-server
  metadata advertises `/oauth/authorize`, `/oauth/register`, `/oauth/token` and
  `/oauth/revoke` at the MCP origin. Authorization redirects the browser to the
  configured web origin's `/oauth/approve` page. The signed-in page continues
  calling the backend approval API. The hosted web deployment returns 410 on
  the legacy MCP, discovery and machine-facing OAuth paths.
- **OAuth resource binding**: with a separate MCP origin configured, approval
  accepts only the configured root URL (bare or with exactly one trailing slash).
  The two root spellings
  share one canonical value. The backend binds each authorization code to the
  selected canonical resource and requires the same value at token exchange.
  A mismatch returns OAuth `invalid_target`. These origins come from
  configuration. With the MCP origin unset, the existing `/mcp` resource and
  web-origin issuer remain the defaults.
- **Rule**: MCP handlers must resolve the caller through the Auth Layer before
  listing or invoking tools. A request that is missing or fails authentication
  returns 401. The backend advertises the path-aware discovery route for
  missing credentials, and the gateway supplies the root challenge on every
  MCP 401. A separately configured MCP origin requires authenticated access
  even when the backend MCP request arrives over loopback.
- **Workspace binding**: MCP authenticates a profile/credential but does not select an ambient workspace. Project and mission resources derive their workspace; account-wide tools aggregate authorized memberships; writes require explicit project identity where no parent resource supplies scope.

### Auth → Database (Identity Bridge)

- **Transport**: Better Auth's configured database adapter for auth tables; direct service-layer/database adapter queries for identity bridging. The auth domain query helpers (`queryOne`/`queryAll`/`execute`) run against the async `DatabaseClient` (preferred) or, for tests/legacy callers, a raw `better-sqlite3` handle or a bare `PostgresQueryExecutor`; the webapp routes both editions through the `DatabaseClient`
- **Auth tables owned**: `user`, `session`, `account`, `verification`, `apikey` — auth-internal; no other component accesses them directly
- **Identity bridge**: Auth Layer reads `profiles` (via `profiles.id = Better Auth user.id`) to resolve an authenticated identity. It resolves `workspace_users` and role assignments only for an explicitly named workspace, a named resource's workspace, or each membership in an account-wide operation; it never reads a workspace header or cookie as request scope.
- **Role resolution**: Auth Layer reads `role_assignments` for the resource-derived or explicitly selected workspace user to build the authorization subject
- **Rule**: Auth Layer must not write to core domain tables (missions, projects, etc.) itself
- **Exception**: the `deleteUser` `beforeDelete` hook invokes a backend-supplied `onDeleteUser(userId)` callback (`backend/account-deletion.ts`, injected via `CreateAuthOptions`) to hard-purge the `ON DELETE RESTRICT` children of `profiles` and `workspace_users` — `workspace_users`, `user_tokens`, `user_images`, `role_assignments`, `workspace_user_execution_targets`, `project_user_preferences` — before the auth `user` row is hard-deleted, which in turn hard-cascades `session`, `account`, `profiles`, and `user_execution_target_preferences`. `RESTRICT` blocks on row existence regardless of `deleted_at`, so this must be a hard purge, not a tombstone; each purge still emits an `entity_changes` row. The write happens inside the caller-supplied callback, not in Auth Layer code, mirroring the Service → Automations delegation pattern (caller-supplied persistence callbacks)
- **Email delivery**: sign-up/sign-in verification emails are sent through a backend-supplied `sendVerificationEmail(params)` callback (`backend/email-verification.ts`, injected via `CreateAuthOptions`), the same caller-supplied-callback pattern as `onDeleteUser`. Auth Layer invokes the callback with Better Auth's `{ user, url, token }` plus a minted 6-digit `otp` (when the `emailOTP` plugin is enabled via `sendEmailOTP`); it does not know about or depend on the concrete provider (Resend, configured via `RESEND_API_KEY` and the `notifications.cooperativ.io` domain). The verification email shows the `otp` in its code block and uses `token` only to build the clickable link — the raw `token` is never displayed as a typed code
- **One-time codes (OTP)**: when `sendEmailOTP` is injected, the `emailOTP` plugin is registered and writes codes to the auth-internal `verification` table (identifier `email-verification-otp-<email>` etc.). It adds `/api/auth/email-otp/*` endpoints; the sign-up confirmation code is minted inside `sendVerificationEmail` (no separate email), while `sendEmailOTP` delivers standalone codes for passwordless sign-in and password reset. Codes are 6 digits and expire after 1 hour


### Cross-mission item decisions (ADR 0079)

`close-items`, delivery `missionSummary.closeItems`, and sessionless `record-work`
retain their source command permission gate. Agent closes on another live mission
in the same project additionally require `mission:update`, intersecting the owner's
workspace role grants with token consent. Denial skips foreign entries as `forbidden`;
own entries and delivery acceptance continue. No new permission or role grant exists.

Explicit workspace, token project scope, live mission and live source-delivery
predicates apply before target classification. Other projects/workspaces, out-of-scope
ids and deleted sources read uniformly as `not_found`, without resolver disclosure.
`project_automation` remains denied before writes. `mission_lifecycle`, full tokens,
signed-in CLI and hosted MCP use the same role/consent intersection; loopback Local
operator behavior is unchanged. A foreign item with persistent `restored_at` is
`restored_by_person`; same-mission agents retain their open-only close rights.

Revalidate scope, relationships, session and target authority under the complete
mission lock set (architecture.md). Narrow narrative publication accepts no
`closeItems` and gains no foreign write authority. Item actions change neither target
narrative/publication state nor evidence/freshness and schedule no narrative work.

### Project item discovery (ADR 0081)

`project-items` requires `mission:read`, workspace/project scope and a live
undelivered attached session matching the addressed mission and optional objective.
The project_automation protocol allowlist excludes discovery despite its read grant.
The ended-session exception is still exclusive to publication/receipt operations;
no discovery authority is added. Attach counts are scoped to its authorized project.

### Session-less item triage (ADR 0121)

`list-items` requires `mission:read` in the workspace its project or mission resolves to,
with token project scope. `resolve-items` authorizes every entry on its own exactly as
`PUT /api/mission-items/{id}/resolution`: `mission:update` on the item's mission,
intersected with token consent and project scope, and a live source delivery; unknown,
out-of-scope and deleted-source ids read uniformly as `not_found`, denial as `forbidden`.
Closes are attributed to the caller's workspace membership as person decisions. The
`project_automation` preset is denied both commands. No permission or role grant is added.

### Announcement board access (ADR 0134)

The announcement commands (`announcement-list`, `-show` under `mission:read`; `-post`,
`-update`, `-flag-claim`, `-reply` under `event:create`) authorize by workspace role, the token's project scope and a
live attached session of the caller's workspace. Board access is derived, never granted:
a session reaches a board only while its own project has a live project resource linked to
the board's workspace resource, so a link made under ADR 0133 is what admits a project's
agents. Unreachable announcements read as 404 `announcement_not_found`, before any claim
collision is disclosed. Authorship is the session's objective; only that objective edits its
post. Any objective with board access may retire another objective's active claim with
`announcement-flag-claim` and decisive evidence (ADR 0135); an unreachable claim reads as 404
`announcement_claim_not_found`, and the reporter is recorded from the session, never the
request. Any objective with board access may reply in an active post's thread, across linked
projects (ADR 0136); the reply's author is likewise the session's objective. The board exposes other objectives' display id and title, not their details. The
`project_automation` preset is denied all six commands. No permission or role grant is added.

### Project-resource Latch host links

ADR 0109 binds a local checkout source only for its owning target's Overlord
workspace account. The project list requires `project:read` and active target
access for the caller to see their link. Link and relink require
`project:update`, target ownership, active target access and matching evidence
from the target owner's native runner. Revocation requires `project:update`
and ownership, and works even when the runner is offline or target access was
withdrawn. Paired Latch clients independently authenticate the public key and
enforce the current device grant. The link confers neither project nor Latch
permissions.

ADR 0110 extends the same project and target checks to shared roots. On link
and relink the native runner must verify an owner-selected root for this source
with an active Control grant at its recorded revision. An authorized owner
can unlink the root while the runner is offline. Clients require the current
grant for their authenticated pairing before reading. A saved selector alone
does not authorize a directory listing or preview.

### Web project resource reads (ADR 0111)

The catalog and read route require `project:read` in the project workspace.
The caller must hold active access to the selected local execution target.
The backend rechecks authorization and the exact source before returning
results. Only the target owner's registered native runner, operating as that
target's device, can claim and complete the job. Pairing credentials confer no
authority on these routes.

Bounded coordinator runs deny project automation tokens. All actions authorize mission,
project, objective and execution-request reads. Preview, start and resume additionally
require execution-request creation and project update for queue creation. Only the
creating operator may start or resume a preview. The run UUID grants no permissions.

## Coordinator authority (ADRs 0173, 0175, 0176, 0178 and 0186)

A member login and its native subagents share one trust zone. Require the
original active member and profile, current mission and project scope and
`execution_request:create` to coordinate. Deny project automation. The
optional origin must be a live session created by that member in that mission.
An origin supplies evidence only. A request ID, native ID or client label
grants no authority. Worker eligibility additionally requires ordinary attach
authority and equality of creator, caller, requester and owner.

A coordinator key is 32 random bytes in base64url with the prefix `coord_`.
Hash as for session keys and redact both kinds. Never substitute one kind for
the other. Only the original owner's authenticated browser session with current
launch authority may reissue or revoke. No API token, automation or admin
override. Hide other owners' records behind 404. Revocation disables both
coordinator keys and worker availability immediately.

Adoption (ADR 0186) requires the coordinator key and all of the authority
above, on a request that the same member launched as an agent and that no
coordinator owns. Holding launch authority or knowing a request ID is not
enough. Never move a request between coordinators, including closed or revoked
ones. Launch results and mission status tell any authorized reader whether a
request is coordinated and tell only the coordinator's owner, through any of
that member's credentials, which coordinator it is and its state. A default
coordinator's key goes only to the launching caller.

Private mailbox polling requires current mission-read permission and an
authenticated endpoint. The coordinator must still have execution-request
create authority. The worker must still have session attach authority and
hold the exact request's current mailbox binding. No project automation
credential can access the mailbox. Membership alone never authorizes a
thread. Closed coordination preserves authenticated reads, revocation
invalidates both endpoints, and each bounded poll rechecks access.

A delivery completion (ADR 0187) goes only to the coordinator that owns the
delivered request. It holds delivery facts that any mission reader can already
read, and receiving it grants no authority.

Check-in unread counts (ADR 0177) are returned only to the session that holds
the request's mailbox, created by the coordination owner, while coordination
is not revoked. Escalating a blocking question requires the ask authority plus
the same worker mailbox checks. The idle-worker notice is addressed only to the
coordination owner's profile and carries no message content.

Owner inspection (ADR 0178) requires mission-read permission. It returns
threads only to the orchestration owner's browser session without an API
token, while that member is active and its profile matches the
orchestration. Every other caller, including a workspace admin, an API
token or an agent, receives only whether a coordinated run exists.
Inspection stamps no mailbox receipt.

The escalation lookup (ADR 0184) requires mission-read permission and
applies the same owner checks on every call. Every other caller receives
404, as if no escalation existed. The Needs attention list (ADR 0178
amendment) applies the same checks; every other caller receives an empty
page, whatever cursor it sends.

Claude cloud wake-up (ADR 0180) binds the cloud reference from that owner's
authenticated originating Claude session. Only the pinned target owner's
registered native Mac runner may claim and report a wake attempt. The dispatch
and claim paths recheck the coordinator, the active member and launch authority.
The runner checks the signed-in Claude account against the recorded digest before
sending. A provider ID alone grants no permission, and a wake result grants
no access to the inbox.

Live mailbox alerts (ADR 0181) require the active orchestration owner, current
worker or origin session, original generation, project and active owned local
Mac target. Only that target's native runner may claim. Recheck owner access
and the exact route before sending. A manual binding also requires local
registration and the owner's matching Latch observer evidence.
Codex Delivery alerts require this local evidence even for a mapped launch.
The registration must match the original session key and Codex root thread,
and must still match the running Latch observer at final authorization.
Mission and orchestration references in the reminder confer no inbox access.

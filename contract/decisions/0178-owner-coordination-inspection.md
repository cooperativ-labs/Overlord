# ADR 0178: Owner inspection of coordination threads

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.4.0
- Supersedes: none

## Context

ADR 0173 reserves human inspection and recovery for the coordination owner
in the web app and gives every other member only a coordinated flag
(settled decision Q3 of mission coo:1539). ADR 0177 sends the owner a
content-free notice when a worker's blocking question goes unanswered, so
the owner needs a place to read the question. Agent mailbox reads stamp
fetch receipts and require a coordinator or worker key, so they cannot
serve a human.

## Decision

Add `GET /api/missions/{missionId}/orchestrations`. It requires ordinary
mission-read permission and returns `coordinated`, true when any execution
request of the mission belongs to an orchestration. Nothing else about other
members' coordination is returned: no orchestration, request, thread or
message identifier, count or text.

The server adds `orchestrations` only for orchestrations whose owner is the
caller, when the caller is a browser session with no API token, an active
member whose profile still matches the orchestration's profile. Workspace
admins, other members, API tokens, automation and agent sessions get an
empty list. Each orchestration carries state (`open`, `closed`, `revoked`),
key generation, creation, last use, close and revocation times, and one
thread per coordinated request with its objective and request status. A
thread returns at most its newest 200 messages and counts the rest.

Each message carries its author side, `authorKind: agent`, kind, body,
storage time, recipient fetch and acknowledgement times, answer time
(including the human resolution of an escalation), escalation time,
undeliverable time and an `unanswered` mark for a message that needs a
reply and has none. The owner is not a mailbox endpoint: reading stamps
no fetch, acknowledgement or answer and never advances a cursor. Revoked
and closed orchestrations stay readable to the owner with current access.

Clients render `body` and `kind` as escaped plain text labelled as agent
writing, never as markdown, a link, an approval or an answer. Unknown
kinds display as notes. The response is `private, no-store` and the text
never enters prompts, events, notifications, change feeds, search, logs or
webhooks. The web view polls, because the change feed carries no mailbox
signal.

Owner revoke and reissue keep the routes and checks of ADR 0173. The web
app shows a reissued key once from the response and does not store it.

## Consequences

The owner can read unanswered questions after an idle notice. Teammates
can see that a coordinated run exists without any route to its content.
Ownership is not transferable, so a departed owner's threads are readable
by nobody until the mission is deleted with them.

## Alternatives considered

Reusing the agent `thread` command would require a coordinator key in the
browser and would stamp receipts. Adding the flag to the mission detail DTO
would change a widely used shape for a rarely needed fact. Admin read access
would contradict Q3.

## Amendment (ADR 0184)

Each message adds `escalationReference` and `escalationRequestId`. The owner
can also read the question linked to one escalated human request directly,
outside the newest-200 window, under the same owner checks.

## Amendment (Needs attention, contract 189.11.0)

The newest-200 window can hide an unanswered question that the thread still
counts. `GET /api/missions/{missionId}/attention` lists every unresolved
question of the caller's own orchestrations in the mission, oldest first, in
opaque keyset pages of at most 50, independent of the window. Unresolved means
`unanswered`: it needs a reply and has neither an agent answer nor a person's
resolution of its escalated request. Each item reuses the owner message shape
and is classified as an escalation (with the ADR 0184 reference, its human
request and that request's status; answerable only while the request is
open), an idle-worker notice (ADR 0177, no human request) or a question still
awaiting an agent reply. A settled question leaves the list and stays in the
thread history.

The same owner checks apply on every call. Everyone else, workspace admins,
API tokens, project-scoped grants and agents included, receives an empty page
whatever cursor they send; a cursor that does not name one of the owner's
messages in the mission is rejected. Reading stamps no receipt, the response
is `private, no-store`, and clients render the text escaped. The list never
answers anything: an answerable escalation links to its human request card.

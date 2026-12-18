# ADR 0173: Coordinator identity and recovery

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.1.0
- Supersedes: none

## Context

ADR 0170 identifies the launch source and requesting member. A member can
coordinate the same mission from two conversations, including one without an
objective session. A request ID is visible in mission status. None of these
facts identifies the conversation entitled to send a message.

## Decision

One member login is one trust zone, including native subagents. Separate keys
prevent accidental cross-talk. A process that can read another conversation's
credentials under that login can impersonate it. MCP necessarily returns a
secret to the calling conversation. Do not promise isolation within that zone.

Create one orchestration per successful open operation. Store workspace,
mission, owner workspace member, immutable principal, optional live originating
session, preferences, created/last-used/closed/revoked times, generation,
key digest and first-use time for that generation. Require the same signed-in
principal and active membership plus current project and mission access and
`execution_request:create` on every coordinator call. Check supplied origin
against that principal, workspace and mission. It supplies evidence only.
Bind verified provider conversations server-side where available and enforce
that binding on use. A client label, claimed native ID or working directory
proves nothing. Disconnection and origin session end leave coordination open.

Use a distinct `coord_` key with 32 random bytes encoded base64url. Apply
session-key hashing, constant-time verification, shared redaction and the
owner-only CLI cache with separate namespaces. Select explicitly by backend,
principal, workspace, mission and orchestration. Never infer the latest key.
Reject cross-kind use. Deliver plaintext once over the authenticated response.
Exclude it from replay records, launch metadata, inherited worker environment,
prompts, artifacts, cursors, tracing, logs and general context.

Serialize open by unique (workspace, owner, mission, operationId) and lock
the orchestration for all rotations, first uses, close and revoke. Store a
digest of normalized preferences and resolved origin ID. A matching retry
before first authenticated use replaces the hash and increments generation.
Only the latest key works, even if responses arrive out of order. Mark used
before releasing the lock, including reads and waits. After use or any owner
reissue, replay cannot issue credentials. Only the signed-in owner in the web
app can reissue an open key. Compare generation, rotate, invalidate old waits,
clear stale routes and require fresh conversation verification. Lost reissue
response requires another explicit owner action. No ownership transfer.

Close is permanent. Keep authenticated history and acknowledgements, stop
new sends, coordinated launches and alerts. Owner revocation also invalidates
keys, routes, worker mailbox access and in-flight waits. Keep only a retired
digest for rejection, never usable for reads. Owner inspection survives with
current access. Recheck authority before dispatch and after waits. Neither
operation changes execution, queues, human decisions or announcement rights.

### Permission matrix

All rows retain existing ordinary permissions. Apply the server checks even
when a UI hides the action. Human actions require an authenticated web session.

| Caller | Open / coordinate | Agent mailbox | Human inspection / recovery |
| --- | --- | --- | --- |
| Owner with coordinator key | Open with launch authority, launch linked batches, close own orchestration | Its linked requests only, acknowledge own inbox | Web owner only |
| Bound worker with live session key | May independently open if authorized | Own request only, acknowledge worker inbox under [0174](0174-request-mailbox.md) | No authority from worker key |
| Same member in another conversation | New open or eligible unused replay | None by identity alone | Owner can inspect, reissue or revoke in web |
| Different member, even with request ID | Own independent open if authorized | None on this run | Coordinated flag only |
| Non-owner workspace admin | Same as different member | No override | Coordinated flag only |
| Project automation | Denied | Denied | Denied |

The flag requires ordinary mission visibility. Worker access additionally
requires current attach authority and equality of authenticated member,
session creator, request requester and orchestration owner. Missing identity
fails closed for mail. Ordinary attach retains its existing rules.

## Consequences

This decision establishes identity and delegation. ADR 0175 defines worker
selection. Mail, waiting, inspection and notifications remain prospective.
No current transport provides a verified coordinator conversation binding.
Do not infer one from session metadata. The CLI partitions its cache by
backend, login credential, mission reference and the workspace-bound
orchestration UUID. Logging in again can therefore require key recovery.

## Alternatives considered

A synthetic objective session would couple an external coordinator to worker
lifecycle. Replaying a stored plaintext key would make recovery records a
credential store. Member-only routing would merge unrelated conversations.

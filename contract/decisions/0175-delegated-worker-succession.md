# ADR 0175: Delegated worker succession

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.1.0
- Supersedes: none

## Context

A request identifies a run. Runner recovery and diagnostics use its original
launch session. A second session can continue that work, and anyone with
ordinary mission visibility may know the request ID.

## Decision

Adopt the succession part of proposed ADR 0174 independently of message
storage. Only the authenticated coordinator's newly inserted agent batch
requests carry an orchestration. Keep the existing mission, queue and
objective lock order, then lock the coordinator before linking launches.
Check ownership before the batch and again per transaction. An active
request or operation replay can report only its actual matching association.

Under the mission and request locks, let the ordinary validated launch link
establish the initial holder. Require the workspace, mission and objective
to agree, and the active member, session creator, requester and owner to
match, including the owner's profile. This includes implicit discovery of
a live reservation. An ineligible caller keeps ordinary attach behavior.

Keep the launch link intact. A fresh attach with the exact request and
expected predecessor can take over from an ended session. Compare against
the current holder or, absent one, the original launch session. Replacing
a live predecessor requires explicit consent and the same member. Skip
launch linking on succession. Retain the old session reference, advance the
request generation and move the holder atomically. Reattach consults the
stored request and never moves the pointer back. Silence releases nothing.

Only launching and launched requests admit active succession. Delivery
seals the associated run inside the delivery transaction. Explicit follow-up
can select that delivered run for history after the holder ends. It never
reopens coordination. A revoked relationship gives no worker availability.

## Consequences

Neither replacement nor close cancels execution. Existing sessions have no
automatic claim on other runs. Upgrade both databases without inferring any
past relationship. Keep the association on project moves. Delete it with
the mission and revoke and anonymize it on account deletion.

## Alternatives considered

Replacing the launch pointer loses provenance. Rediscovering the latest
request on reattach could transfer access to another attempt. Using the
member alone would merge separate conversations.

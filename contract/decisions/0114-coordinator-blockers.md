# ADR 0114 Coordinator blockers and answer delivery

- Date: 2026-11-28
- Status: accepted

Extend the coordinator status read with blocker reasons, responsible actors, available
operations, human decision routes and delivery observations. Reuse the existing request
delivery projection for Latch and control-plane sessions so both read surfaces use the
same liveness and ownership rules. Apply the caller's existing authorization before
advertising a question answer, redelivery, queue retry or relaunch. Native permissions
remain with the human decision surface, even when the caller's credential belongs to
the launching member. Self-clearing queue and launch waits need observation only.

Use the status cursor to observe changes to this view. Retain the existing REST mutations
and confirmation semantics. This avoids an agent-specific approval surface and duplicate
request or runner state. A status snapshot describes current evidence and may coalesce
intermediate delivery stages.

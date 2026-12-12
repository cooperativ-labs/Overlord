# ADR 0157: Retire the standard push job type

Date: 2026-12-12
Status: accepted
Amends: ADR 0076 (queue vocabulary), the standard push notification surface
Contract impact: major

## Context

Standard APNs delivery once ran on its own durable job, `overlord.push_notification.dispatch.v1`,
enqueued directly by mission lifecycle mutations. Notifications now exist as profile-addressed
`notifications` rows fanned out by `overlord.notification.dispatch.v1`, and chat conversations
have their own dispatcher. Both call the same standard-push helpers in
`backend/push-notification-dispatcher.ts`. The old job type had no producer left in the backend,
but its worker was still registered and its type still listed in the contract.

## Decision

1. Remove the enqueue helper, dedupe key, job type constant, worker class and its registration
   in `backend/app.ts`. The APNs helpers (`deliverStandardPush`, `sendToProfileDevices`) stay and
   are used by the notification and chat notification dispatchers.
2. Migration `20261212100000_retire_push_notification_job` (SQLite and PostgreSQL) cancels any
   `queued` or `running` job of the retired type with a `last_error` naming this ADR. A stale
   alert is noise and APNs alerts expire after an hour, so cancelling is safer than replaying.
   Finished and cancelled rows stay as audit history. The Local and Cloud editions get the same
   cutover; there is no job-type fence, since no replica older than this change is supported.
3. Update the delivery and queue documentation in `architecture.md`, `data/README.md` and
   `components.yaml`. Older ADRs, review notes and the changelog keep their historical wording.

## Consequences

- The `worker_jobs.type` vocabulary loses a core-documented value, a major classification inside
  the already unreleased major.
- No REST, protocol, MCP, permission or client change. Device registration, preferences,
  invalid-token retirement (`410`, `400 BadDeviceToken`) and the alert/silent payloads are
  unchanged and covered by `backend/push-notifications.test.ts`.
- A job of the retired type, if one is inserted, stays queued: no worker claims it.

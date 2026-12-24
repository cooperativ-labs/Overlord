# ADR 0195: Name the notification category on alert pushes

- Date: 2026-12-24
- Status: accepted
- Related: 0157, 0163
- Contract impact: minor

## Context

The mobile app registers a `UNNotificationCategory` for `agent_question` with
Reply and Open actions. iOS and watchOS show a category's actions only when the
APNs payload names it in `aps.category`. The server sent the category only in
`data.category`, which the system does not read.

## Decision

Alert pushes set `aps.category` to the same notification type as
`data.category`, for every type. Silent pushes omit it because they show nothing.
Clients own which categories they register and which actions those offer.

The payload gains no question text or request id. The app resolves the open
request through its authenticated API.

## Consequences

Clients that register no matching category show the alert without actions, as
before. Notification type ids are now also the client's category identifiers.

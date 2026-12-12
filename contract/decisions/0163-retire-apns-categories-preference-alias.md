# ADR 0163: Retire the APNs categories preference alias

Date: 2026-12-12
Status: accepted
Amends: ADR 0156 (retention of the push-preference `categories` alias)
Contract impact: major

## Context

Notification preferences are stored per type and transport and are exposed as
`preferences` rows. `GET` and `PUT /api/profile/notification-preferences` also
carried `categories`, an APNs-only projection and update alias for iOS builds
that predate those rows. ADR 0156 kept it because the Swift app still required
the field in the response and wrote mission types through it.

The Swift app now reads and writes only `preferences` (OverlordMobile `3acff53`).
The web and desktop SPA never used the alias.

## Decision

1. Remove `categories` from `NotificationPreferencesDto` and
   `UpdateNotificationPreferencesBody`, and its projection and update handling
   from `backend/push-notifications.ts`.
2. Close `UpdateNotificationPreferencesBody`. A body with `categories` or any
   other unknown member answers 400. Ignoring it would answer 200 to a client
   whose change was dropped.
3. Keep the `PushNotificationCategory` vocabulary, which push delivery uses.

## Consequences

`{ type, transport: "apns", mode }` rows replace `{ category, mode }` entries.
Stored rows, defaults, the master switch and delivery are unchanged, so there is
no data migration. An iOS build that predates `3acff53` cannot decode the
response, so its notification settings fail to load until the app is updated; its
push delivery continues with the stored modes. OpenAPI advances to 14.0.0.

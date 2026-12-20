# ADR 0191: One inbox alert marker for Overlord and Latch

- Date: 2026-12-20
- Status: accepted
- Related: 0088, 0180, 0181, 0189
- Contract impact: patch

## Context

Overlord wakes an idle coordinator with a fixed inbox alert: Claude cloud
through `claude -p <alert> --cloud` (ADR 0180), Latch-hosted Claude and Codex
through the Latch queue (ADRs 0181, 0189). Live on Claude Code 2.1.353, the
alert reaches `UserPromptSubmit` verbatim in `prompt`, and no field names the
sender. `hook-event` skipped only Claude's `<task-notification>`, so each
alert was stored as a `user_follow_up`, and attach's newest-ten `directives`
could be filled with alerts instead of the person's directions.

The Latch objective coo:1570.619k is to keep the same alerts out of the
user's messages in Latch's Hub. It prefers a Latch-side admission flag and
falls back to a fixed text. It had not delivered when this decision was made,
so the marker is defined here and handed to Latch.

## Decision

The marker is the whole alert text, built and matched in one place,
`packages/core/service/inbox-alert.ts`:

- Every alert starts with `Overlord inbox alert` and is exactly one of:
  - `Overlord inbox alert. A worker delivered. Check your Overlord inbox and decide whether to act or wait.`
  - `Overlord inbox alert. Check your Overlord inbox.`
  - the same two with `Overlord inbox alert (<wakeId>).` as the opening (Claude cloud);
  - `Overlord inbox alert. A worker delivered. Read the inbox for orchestration <orchestrationId> in mission <missionId> using your existing coordinator credentials, then decide whether to act or wait.` (Codex through Latch).
- Ids match `[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}`. Matching ignores only
  surrounding whitespace and is case-sensitive.
- `isOverlordInboxAlert` is generated from the builders, so a new or changed
  alert is detected only if it is built there.
- `hook-event` skips a match as `harness_notification` for Claude and Codex.
  Cursor, Antigravity and Pi receive no Overlord alert and are unchanged.
- A prompt that starts like an alert but differs anywhere, or quotes one
  inside other text, is a person's words and is recorded.

Latch should prefer its admission flag on the queued wake item. Where it must
recognize text, it uses this exact list (or the same generator), not a prefix.
A new alert variant changes this ADR and Latch together.

## Consequences

- Alerts create no follow-up and no directive; ordinary prompts are recorded
  as before.
- A CLI older than this change still records alerts. The server stores
  follow-ups unchanged, so the fix lands with the CLI update.
- Alert wording becomes a cross-repository contract: changing it needs an
  amendment here and a matching Latch change.

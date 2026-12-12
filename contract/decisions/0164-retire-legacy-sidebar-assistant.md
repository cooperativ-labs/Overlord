# ADR 0164: Retire the legacy sidebar assistant

Date: 2026-12-12
Status: accepted
Contract version: 186.0.0
Contract impact: major
Supersedes: ADRs 0034, 0036, 0039, 0040, 0041
Amends: ADRs 0035, 0038, 0055

## Context

The sidebar assistant ran private conversations through Gemini on OpenRouter and
had dedicated routes, background workers, diagnostics and notifications. Overlord
has retired this assistant. The web and desktop share its sidebar entry.

## Decision

- Remove `/api/chat/*` and the sidebar assistant, along with its provider adapter,
  workers, tool gateway, diagnostics and chat-specific configuration.
- Remove the assistant write-scope setting (`PATCH /api/connections/:id`), its
  DTO fields and the assistant notification preference types. Standard APNs
  badges count unread mission notifications only.
- Keep existing SQLite and Postgres schemas, applied migrations, owner and
  organization deletion cascades, and missions created from assistant drafts.
  Stored assistant history has no application read or write surface.
- Keep Connected Accounts, including Knowledgebase OAuth for sign-in and
  workspace discovery. Keep the shared repository-read service, Gemini-backed
  automations, the mission MCP surface, and Latch-backed conversations.

## Consequences

OpenAPI advances to 15.0.0. The installed native mobile assistant still depends
on the retired routes, so its legacy assistant view and chat deep links require a
compatible mobile rollout. There is no data migration or backfill. During a
rollback to an earlier application version, that version can resume processing
retained workloads, so rollback planning must account for old queued runs and
notifications.

## Alternatives considered

Hiding the sidebar alone would leave the deprecated server surface and workers
active. Dropping the storage would erase private history and prevent a rollback
from using the existing schema.

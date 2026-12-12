# ADR 0152: Retire legacy personal integration credentials

- Date: 2026-12-11
- Status: accepted
- Contract version: 184.1.0
- Supersedes: none
- Amends: [ADR 0035](0035-account-connections-module.md) (legacy storage, conversion and disconnect behavior)

## Context

The December 11 audit (coo:1482.ekdq) found legacy credential sources still
reachable from integration reads and disconnects. Current-format credentials
could also still use the Everhour or GitHub fallback key. The production
preflight confirmed both fallback key ids are in use.

## Decision

Apply migration `20261211200000_retire_legacy_credentials` on both editions.
The database runtime authenticates old envelopes using the original configured
keys, adopts uniquely attributable workspace keys and eligible personal
sources, and writes current-format envelopes using the explicit or platform key.
It also preserves open GitHub OAuth authorizations by re-sealing their verifiers.
Conflicting ownership, unsupported or unauthenticatable data, and missing keys
stop the migration. Schema changes and the migration ledger commit with the
credential conversion. Soft-deleted workspace keys are scrubbed as the
plaintext column is removed.

Remove the three personal credential and OAuth-state source tables. Retain
non-secret workspace metadata and attribution evidence. The normal server
uses the current format and key ring for every provider.

## Consequences

Drain older server processes before migrating a shared database. Keep the
original keys available to the migration runtime until it succeeds. A failed
migration preserves the original rows for recovery. The existing REST client
schemas, provider scopes, callback URLs and profile ownership rules are unchanged.

## Alternatives considered

Keeping lazy adoption would leave old storage and optional keys on the request
path indefinitely. A schema-only cleanup would discard grants still in use.
The transactional conversion preserves grants while moving key use to upgrade
time.

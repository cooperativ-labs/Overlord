# ADR 0166: Default new missions to parallel objectives

Date: 2026-12-14
Status: accepted
Contract version: 187.0.0
Supersedes: none
Contract impact: major

## Context

New missions previously started serial, requiring an explicit setting change before concurrent objective execution.

## Decision

Mission creation explicitly enables parallel objectives. Existing missions retain their stored setting, and the historical database column default remains false. Users can disable parallel execution for a mission.

## Consequences

New missions can launch concurrent objectives by default through all creation surfaces. Existing mission settings and database rows are unchanged. Existing runner isolation and shared-checkout rules still apply. Consumers that assumed new missions are serial must inspect the setting or disable it.

## Alternatives considered

Changing the database default would require a schema migration, including rebuilding the SQLite table. Setting the value in the shared creation service provides the product default without rewriting existing data or historical migrations.

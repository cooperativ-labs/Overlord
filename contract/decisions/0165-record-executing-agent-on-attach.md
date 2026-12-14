# ADR 0165: Record the executing agent on attach

Date: 2026-12-14
Status: accepted
Contract version: 186.2.0
Supersedes: none
Contract impact: minor

## Context

An objective can be planned for one agent and handed to a different executor. The objective continued to display the planning assignment after the executor attached.

## Decision

A newly attached session records its identified executor on the objective in the session creation transaction. A CLI native identity or an explicit caller declaration is preferred over an explicitly bound active execution request. Unidentified attachments preserve the stored assignment. The new executor's reported model replaces the prior model, and a change of executor or model clears the prior reasoning effort. Reusing an existing session preserves the current assignment.

## Consequences

Existing objective reads and synchronized clients see the execution assignment through the existing fields and change feed. Session and delivery attribution continue to represent their own executions. CLI, MCP, and REST keep their existing request and response shapes.

## Alternatives considered

Deriving the display assignment from the latest session would require joining sessions on each objective read. Persisting the transition keeps existing objective consumers consistent and records the assignment in the change feed.

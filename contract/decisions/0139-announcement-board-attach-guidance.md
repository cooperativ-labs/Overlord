# ADR 0139: Announcement board guidance on attach and resume-follow-up

Date: 2026-12-11
Status: accepted
Contract version: 182.38.0
Supersedes: none

## Context

ADRs 0134-0138 provide the announcement board through Protocol, the CLI and MCP.
The board is advisory and replies wake no one, so an agent uses it only if the
instructions it receives when it starts work say when and how.

## Decision

`agentInstructions` of `attach` (including reattach) and `resume-follow-up`
carries a "Contract announcement board" section when the session's project links
at least one resource. It is conditional on the agent's work changing a contract
rule or introducing an ADR, and tells the agent to:

- list the board early and again before finalizing, and read relevant threads;
- announce the rule, expected change and decision, with optional claims naming
  repository-relative paths;
- reply with concrete conflicts, questions or answers, and update its own post
  when the expectation moves;
- retire another objective's claim only with decisive target-commit evidence, and
  reply when the observation is uncertain; and
- clarify contradictory decisions in the thread, raising one blocking question,
  referenced there, only when they cannot coexist and neither the contract nor
  the mission instructions settle the choice.

The section names the resource that selects the board, listing the other keys
when there are several. CLI wording names `ovld protocol announcement-*`
commands and `ovld protocol ask`; MCP wording names `overlord_announcement_*`
tools and asks in the conversation, with no CLI command or flag.

A project without a resource has no board and receives no section. `load-context`
does not carry it.

## Consequences

- Instructions for a project with a resource grow by about 2,000 characters.
  The fixed-fixture size budget of ADR 0069 has no resource and is unchanged.
- The guidance is advice. Nothing checks that an agent read the board, and it
  never blocks delivery or a merge.

## Alternatives considered

- **Put the rule in connector skill files.** Rejected: attach instructions reach
  every connection, including ones without an installed skill, and follow the
  server version.
- **Include the section for every attach.** Rejected: without a linked resource
  every board command answers `announcement_resource_not_found`.
- **Return current announcements in the attach response.** Rejected: the intended
  merge branch is the agent's to determine, and the response is size-bounded.

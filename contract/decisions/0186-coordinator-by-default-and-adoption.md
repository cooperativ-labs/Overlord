# ADR 0186: Coordinator by default and adoption of running requests

- Date: 2026-12-18
- Status: accepted
- Amended by: 0188
- Contract version: 189.13.0
- Supersedes: the "newly inserted requests only" rule of ADR 0175, and ADR 0179's
  rule that keyless launches are unaffected by coordination

## Context

An agent launched an objective without a coordinator key, opened a coordinator
nine minutes later and could not reach the running worker. Sending gave
`not_found`, and re-sending the launch with the key left the request unlinked.
The worker never received a change in its instructions. Nothing had warned the
agent at launch.

## Decision

**Default.** A Protocol or MCP agent launch without a key opens a coordinator and
returns its key once, at the top level of the response. `coordinate: false` opts
out. This covers `launch-objective` as well as `launch-objectives`, because the
single launch loses the worker in the same way. It also gains the optional
operation ID, which is what makes a lost response recoverable.

**Never reuse an open coordinator.** The server holds only a key digest, so it
cannot return an existing key, and one member login can run several
conversations (ADR 0173). Attaching the launch to a coordinator the caller may
not hold would recreate the problem. The launch therefore always opens its own,
keyed by its operation ID. A re-send finds that coordinator and rotates the key
only while it is unused. The launch itself does not count as a use. Remove a
coordinator that no request joined.

**Never block.** The caller did not ask for coordination, so the off switch or a
failed open launches uncoordinated with a warning.

**Adoption needs a key.** Re-sending a launch with a coordinator key adopts an
active, uncoordinated request. The key is the caller's explicit statement that it
coordinates the work; a keyless launch that merely finds a running request only
reports it. Require an agent launch by the same member, which the mailbox
already requires of requester, worker and owner. Keep the rule that a
coordinator never takes over a human launch. Refuse any request with a
coordinator, open or not. Run under the launch locks (mission, objective,
coordinator, request), so attach, delivery and a rival adoption serialize.

A worker attached before adoption becomes the mailbox holder in the adoption
transaction. It never got the attach guidance, so check-ins add fixed
instruction text whenever mail is waiting.

**State.** Launch results and mission status report per request whether it is
coordinated. Only the coordinator's owner sees its ID and state.

## Consequences

Contract impact: minor. All fields and flags are additive and keyless launches
still succeed. No migration: existing active uncoordinated agent requests can be
adopted as they are. Two keyless launches without an operation ID get two
coordinators, so the result tells the agent to pass the key on. Default
coordinators send no Claude or Latch alerts; those need an explicit open.

An older CLI prints the returned key instead of caching it. A current CLI behind
an older local MCP shim caches the key and returns only the orchestration ID,
which the CLI can use. Updating the connector resolves both.

## Alternatives considered

Refusing keyless launches would break existing callers and cost a round trip.
Implicitly using the latest open coordinator conflicts with ADR 0173. A separate
adoption tool would add a surface where the launch call already identifies the
objective, the request and the coordinator.

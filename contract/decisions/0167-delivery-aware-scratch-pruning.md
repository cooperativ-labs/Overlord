# ADR 0167: Preserve harness temp directories during delivery-aware pruning

- Date: 2026-12-14
- Status: accepted
- Contract version: 187.1.0
- Supersedes: none
- Amends: ADR 0084 and ADR 0095

## Context

A protocol delivery can end the attachment while the harness still exports the launch's temp
path. Several launches can share an objective and one harness can run several protocol sessions.
The exported temp root also contains runtime files with lifetimes that can exceed a delivery.

## Decision

The CLI creates a unique temp root for each launch and provides a `disposable/` child for
agent-owned intermediates. Local launch state binds the exact root to a CLI session using a
session fingerprint. A successful delivery receipt for that session and generation makes
disposable entries older than the delivery request eligible for pruning. The receipt is stored
with the launch so it survives attachment and change-ledger cleanup. A recognized retry can
confirm a lost response using the original cutoff.

The CLI renews protection under the same local lock used by pruning before it requests
follow-up in the inherited launch directory. An earlier response cannot publish a receipt
into the new generation.

## Consequences

Ordinary `ovld prune` can reclaim disposable files immediately after a confirmed CLI delivery.
Automatic cleanup applies the ordinary retention period to eligible entries. Both preserve
exported roots, other launch contents, shared harness files and sockets. Legacy paths and
launches without exact local evidence stay protected. `ovld prune --force` remains the
operator override. The backend delivery response, MCP delivery and client wire contracts
keep their existing shapes.

## Alternatives considered

Objective or alias prefixes identify several launches and cannot prove which launch delivered.
Blanket pruning of a delivered launch's general temp root would also include runtime files,
whose lifetimes cannot be inferred from delivery or from their names.

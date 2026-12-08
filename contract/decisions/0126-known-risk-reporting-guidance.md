# ADR 0126: Known-risk reporting guidance has one canonical text

- Date: 2026-12-08
- Status: accepted
- Contract version: 182.25.1
- Supersedes: none

## Context

Agents were told what belongs in `knownRisks` in more than one place. The delivery schema, validation, composition, and stored reports already fix what a recorded risk is (ADR 0060, ADR 0068). What was missing was one rule for what an agent should write.

## Decision

`packages/contract/src/known-risk-guidance.ts` is the only agent-facing text for `deliveryReport.agentReport.knownRisks` and a report-draft `known_risk`. The MCP `overlord_deliver_session` `knownRisks` description, the report-draft content description, and `ovld protocol deliver --help` carry it in full. Attach instructions carry one line and point at those surfaces.

A risk is a credible, consequential failure the change creates or materially increases: a functional regression or data loss; a security or authorization issue, including an intentional access, identity, or permission change that merits review; or a realistic performance, capacity, or cost regression. Report it when knowing it could change whether the PM ships, narrows the rollout, or prioritizes follow-up. Each entry states impact, who or what is affected, what makes it plausible, whether it was observed or inferred, and the decision it warrants. An empty list is valid. Routine verification gaps stay in verification notes, and rollout steps stay in `humanActions`, unless they point to a specific failure of that kind.

Stored reports keep the risks as written.

## Consequences

Contract impact: patch. The agent-facing surfaces stay in step with that file. Historical deliveries are unchanged.

## Alternatives considered

- Leave the rule only in the changelog. `protocol.md` states the guidance, so the release range requires a decision record.
- Rewriting stored risk text. That would amend ADR 0068. This patch leaves stored reports as written.

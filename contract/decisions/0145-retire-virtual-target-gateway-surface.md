# ADR 0145: Retire the virtual-target gateway surface

Date: 2026-12-11
Status: accepted
Amends: ADR 0048 (route inventory note), ADR 0007 (kept `/api/virtual-targets/v1/*`)
Contract impact: patch

## Context

Contract v3 (coo:258) specified a provider-neutral virtual-target gateway: a REST family
`/api/virtual-targets/v1/*`, about 320 lines of DTOs in `@overlord/contract`, a "Virtual Gateway →
REST" interaction surface, a `virtualGatewayToRest` registry entry and a Virtual Target Gateway
conformance section. The backend never registered the routes (ADR 0048 flagged the divergence) and
nothing outside `packages/contract/src/index.ts` used the types. The only planned consumer, the
Claude cloud execution target plan, is being rethought from what runs today. Overlord has no
users of the unregistered surface.

## Decision

1. The virtual-target DTOs are removed from `@overlord/contract`.
2. The "Virtual Gateway → REST" surface, the `virtualGatewayToRest` interaction surface, the
   route-family entry on the REST component and the Virtual Target Gateway conformance section
   are removed. ADR 0007's reference to the surface no longer applies.
3. The `rest-consumer` extension point stays, with a generic example manifest.
4. The database tables and `execution_targets.type = 'virtual'` stay. They are documented in
   `data/README.md` as having no served writer; dropping them is a separate migration decision.
5. The planning document `claude-cloud-execution-target.md` is shelved.

## Consequences

- A future cloud target defines its own surface, ADR and DTOs from scratch.
- No runtime, API, protocol or response change; nothing implemented the removed surface.

## Alternatives considered

- Keep the types for the cloud plan: rejected, the plan is being redone and the types are dead.
- Drop the database tables now: deferred, it needs migrations in both editions.

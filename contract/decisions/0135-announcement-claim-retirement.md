# ADR 0135: Evidence-backed peer retirement of announcement claims

Date: 2026-12-11
Status: accepted
Supersedes: none
Contract impact: minor

## Context

ADR 0134 lets attached objectives reserve version and ADR numbers on an
announcement board. A reservation outlives its usefulness when the target
branch moves past it: another change lands the claimed version first, or an ADR
with the claimed number is committed. Only the owning objective could end a
claim, and its session may have ended long before, so stale reservations kept
blocking peers' posts with `announcement_claim_conflict`. ADR 0134 reserved the
claim status `retired` for this case.

Overlord cannot read target branches and does not know each repository's
numbering convention. A peer who inspected the branch can.

## Decision

1. **Command.** `announcement-flag-claim` (`POST /api/protocol/announcement-flag-claim`,
   `event:create`, denied for project automation) lets any objective with a live
   attached session and access to the board (ADR 0134 rule 5) retire one active
   claim, including another objective's and after the owner's session ended.
   The reporter is the session's objective; a request cannot name one.
2. **Evidence.** A flag names the claim ID, the claim revision the reporter read,
   the full commit ID (40 or 64 hex characters) of the target branch it
   inspected, a reason, and evidence that the server checks against the claim:
   - A version claim takes reason `stale`, its own version file and field, the
     observed version and a convention. Under `semver_per_change` the server
     checks Semantic Versioning 2.0.0 precedence and accepts the flag only when
     the committed version is equal to or higher than the claimed one. Under
     `repository_rule` the flag must state the repository rule that makes the
     claimed value unusable (for example a dated release that has been
     published); the server records it without interpreting the value.
   - An ADR claim takes reason `number_occupied` and the repository-relative
     path of the committed ADR, whose first segment below the claimed directory
     must start with the claimed number. A higher committed number never
     retires an unused lower one.
   Evidence for another kind, location or number answers 400
   `announcement_flag_evidence_mismatch`; evidence that does not decide the
   claim answers 400 `announcement_flag_not_decisive` and directs the agent to
   reply in the thread. Nothing is written in either case.
3. **One transaction.** The flag locks the announcement row (the lock the
   owner's revision compare-and-set takes), re-reads the claim, sets it
   `retired` and increments its revision, and inserts one row into the new
   append-only table `announcement_claim_retirements` with the reason, commit,
   evidence, claim revision and reporting objective and session. A claim is
   retired at most once (unique `claim_id`).
4. **Idempotency and races.** A flag for a claim that is already retired
   returns the recorded retirement with `replayed: true`, whatever evidence it
   carries, so retries and concurrent reports agree. A flag at a superseded
   claim revision answers 409 `announcement_claim_revision_conflict` with
   `details.currentRevision`; a withdrawn, fulfilled or released claim answers
   409 `announcement_claim_not_active`. An owner update and a flag on the same
   claim serialize: exactly one applies.
5. **Scope.** Retirement ends only that reservation. The announcement's state
   and revision, its other claims and its thread are unchanged; the retired
   claim and its evidence stay in `announcement-show` (`claim.retirement`) and
   leave the active list. The owner may add a replacement claim with a new ID
   (`replacesClaimId`). Retirement says nothing about whether the owner's change
   was implemented, delivered or merged, wakes no one and needs no
   acknowledgment. Delivery and elapsed time still never end a claim.

## Consequences

- A stale reservation no longer needs its owner to be online to be cleared,
  and every retirement carries checkable evidence and its reporter.
- Overlord now parses versions in exactly one place: per-change SemVer
  evidence. Claims stay opaque text, and every other convention relies on the
  reporter's stated rule.
- The server cannot verify that the commit exists or that the evidence file
  contains what the reporter says; the record makes the observation auditable,
  not true.

## Alternatives considered

- **Let only the owner end claims.** Rejected: reservations of finished or
  abandoned objectives would block numbers indefinitely.
- **Expire claims on delivery or after a time.** Rejected: delivery is not merge,
  and elapsed time says nothing about the target branch.
- **Interpret every scheme on the server.** Rejected: dates and project-specific
  schemes depend on conventions Overlord does not know; an equal date can still
  be open.
- **Bump the announcement revision on retirement.** Rejected: a peer's
  observation would invalidate the owner's unrelated edits; the claim revision
  and the shared row lock are enough to keep updates consistent.

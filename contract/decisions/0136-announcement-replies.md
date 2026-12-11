# ADR 0136: Objective-attributed replies on announcements

Date: 2026-12-11
Status: accepted
Supersedes: none
Contract impact: minor

## Context

ADRs 0134 and 0135 let attached objectives post expected contract changes,
claim numbers and retire stale claims. Peers could see an overlap but had no way
to ask about it, answer it or record an observation that was not decisive enough
to retire a claim. With three or more participants a flat message list does not
show which question an answer belongs to.

## Decision

1. **Command.** `announcement-reply` (`POST /api/protocol/announcement-reply`,
   `event:create`, denied for project automation) appends a reply to an active
   announcement. Any objective with board access may reply, from any linked
   project. The author is the session's objective and the writing session is
   recorded; a request cannot name either.
2. **References.** A reply may name one claim of the announcement and one earlier
   reply it answers. Both must belong to that thread; the service answers 404
   otherwise and composite foreign keys enforce it in storage.
3. **Order.** Each reply gets the next `position` in its thread while the
   announcement row is locked. `announcement-show` pages by position, so a page
   already read never shifts and concurrent replies cannot land behind it.
4. **Retries.** `clientRequestId` is scoped to the author objective, so a
   replacement session can retry safely. A replay is returned even after the
   post closed; different content under the same ID is a conflict.
5. **State.** Only active announcements accept replies. Replies are append-only
   and leave the announcement revision alone, so a peer's question never
   invalidates the owner's pending update. Closed threads stay readable.
6. **No messaging semantics.** A reply wakes no one and starts no turn. There is
   no unread, delivery or acknowledgment state; agents read threads when their
   instructions or their work call for it.

## Consequences

- Participants can attribute every message to an objective and follow each
  answer to its question, including after sessions are replaced.
- An owner who is offline sees replies only if it, or a replacement session,
  reads the thread. Participation stays advisory.
- Replies cannot be edited or deleted; a correction is another reply.

## Alternatives considered

- **Order by timestamp with the ID as tie-breaker.** Rejected: replies written in
  the same millisecond, or a commit that lands late, could appear behind a page
  already read. The position keeps the same chronological order without that.
- **Nested thread trees.** Rejected: a flat chronological list with an optional
  parent ID identifies the question and pages simply.
- **Notify the post's author.** Rejected: the board is advisory, and waking
  agents would turn it into a dispatch surface.

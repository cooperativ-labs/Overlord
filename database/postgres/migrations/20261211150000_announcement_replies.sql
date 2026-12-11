-- Threaded replies on the agent announcement board (coo:1478, ADR 0136).
--
-- Any attached objective with access to a board may append a reply to an active
-- announcement, optionally about one of its claims and optionally answering an
-- earlier reply of the same thread. The author is the writing session's
-- objective. Replies are append-only: never updated or deleted. `position` is
-- the reply's place in its thread, assigned while the announcement row is
-- locked, so paging stays stable while a thread grows. No unread, delivery or
-- acknowledgment state is kept.

BEGIN;

-- Target of the same-thread claim reference below.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_claims_announcement_id
  ON announcement_claims (announcement_id, id);

CREATE TABLE IF NOT EXISTS announcement_replies (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  announcement_id text NOT NULL REFERENCES announcements (id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position >= 1),
  author_objective_id text NOT NULL REFERENCES objectives (id) ON DELETE RESTRICT,
  author_session_id text NOT NULL REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  claim_id text,
  replying_to_reply_id text,
  client_request_id text CHECK (client_request_id IS NULL OR char_length(client_request_id) BETWEEN 1 AND 200),
  request_digest text,
  created_at timestamptz NOT NULL,
  CONSTRAINT announcement_replies_request_pair CHECK ((client_request_id IS NULL) = (request_digest IS NULL)),
  CONSTRAINT announcement_replies_thread_id UNIQUE (announcement_id, id),
  CONSTRAINT announcement_replies_claim_fkey FOREIGN KEY (announcement_id, claim_id)
    REFERENCES announcement_claims (announcement_id, id) ON DELETE RESTRICT,
  CONSTRAINT announcement_replies_parent_fkey FOREIGN KEY (announcement_id, replying_to_reply_id)
    REFERENCES announcement_replies (announcement_id, id) ON DELETE RESTRICT
);

-- Thread reads, in order.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_replies_position
  ON announcement_replies (announcement_id, position);

-- Request idempotency: a client request ID names one reply per author objective.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_replies_author_request
  ON announcement_replies (author_objective_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

COMMIT;

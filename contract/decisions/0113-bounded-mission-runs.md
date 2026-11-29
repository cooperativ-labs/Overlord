# ADR 0113 Bounded mission runs

Accepted 2026-11-28. A coordinator accepts a persisted plan by UUID. Unpausing an
ordinary queue would grant launch authority to its mutable membership. Instead a
run dispatches one accepted objective and queue entry at a time, through the queue
service and existing execution-request writer. Manual work and explicit reviews
are barriers. The worker sweeps running plans across process restarts. Persisting
progress in the dispatch transaction makes retries safe without giving runners a
second work source. Isolated paused queues for previously unqueued objectives cost
an extra queue row per launch and avoid implicit sibling enrollment.

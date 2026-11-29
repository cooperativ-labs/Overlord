# ADR 0112 Coordinator mission status

- Date: 2026-11-28
- Status: accepted

A coordinator needs to observe a whole mission across sessions, including after delivery.
Expose one read-only protocol projection through CLI and MCP. Combine existing lifecycle
records in a consistent read transaction. A persisted opaque cursor identifies the scoped
projection and expiry. Compare against the saved projection before sleeping. This permits
reconnection on another backend process and avoids a read-to-subscription gap.
A state comparison coalesces intermediate states. Bounded polling costs additional reads
while avoiding a new event stream or durable subscription. Each call authorizes all
component reads in the mission workspace independently of the cursor.

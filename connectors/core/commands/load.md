---
description: Load Overlord mission context without creating a session
---

Use {{arguments}} as the mission or objective display ID. If it is missing, ask for it and stop.

- For a mission ID, run `ovld protocol load-context --mission-id <mission_id>`.
- For a full objective display ID such as `coo:756.k7xm`, run `ovld protocol load-context --objective-id <objective_id>`. An objective UUID requires its parent mission ID too.

Summarize the returned mission details, history, artifacts, and shared context. A request to inspect context only is read-only. When the user opens a draft for active discussion, use `ovld protocol discuss-objective` with the same selector to submit it. With an explicit objective, submit only that objective and only if it is a draft. With a mission selector, the command selects the first draft by position. Leave the current session binding in place.

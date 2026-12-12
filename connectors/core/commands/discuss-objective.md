---
description: Submit an Overlord draft objective for discussion
---

Use {{arguments}} as the mission or objective display ID. If it is missing, ask for it and stop.

- To submit the first draft by position, run `ovld protocol discuss-objective --mission-id <mission_id>`.
- To submit a specific draft, run `ovld protocol discuss-objective --objective-id <objective_id>` with the full objective display ID, such as `coo:756.k7xm`. An objective UUID requires its parent mission ID too.

The command marks the draft submitted without opening an execution session. Summarize the resulting objective state. Attach only when the user explicitly asks to execute.

---
description: Attach this session to an Overlord mission for execution
---

Use {{arguments}} as the mission or objective display ID. If it is missing, ask for it and stop. Attach when the user explicitly asks this session to execute mission work.

- For a mission ID, run `ovld protocol attach --mission-id <mission_id>`.
- For a full objective display ID such as `coo:756.k7xm`, run `ovld protocol attach --objective-id <objective_id>`. Pass the display ID intact. An objective UUID requires its parent mission ID too.

Confirm which objective you attached to and follow the `agentInstructions` returned by attach.

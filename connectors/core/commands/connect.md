---
description: Route this session to an Overlord mission without loading full context
---

Use {{arguments}} as the mission or objective display ID. If it is missing, ask for it and stop.

- For a mission ID, run `ovld protocol connect --mission-id <mission_id>`.
- For a full objective display ID such as `coo:756.k7xm`, run `ovld protocol connect --objective-id <objective_id>`. Pass the display ID intact. An objective UUID requires its parent mission ID too.

Confirm which mission subsequent updates will target. Load extra mission context only if the user requests it.

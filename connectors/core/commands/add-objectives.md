---
description: Append ordered objectives to an existing Overlord mission
---

Use {{arguments}} for the mission ID and ordered steps. Ask for any missing input before proceeding. Group sequential steps toward the same goal in one mission.

`ovld protocol add-objectives --mission-id <mission_id> --objectives-json '[{"instructions":"Step one"},{"instructions":"Step two"}]'`

Keep the array in the intended order. Use `--objectives-file <path|->` for long or shell-sensitive instructions. Add `"agent":"<id>"` and an optional `"model"` per item, or supply defaults with `--objective-agent <id>` and `--objective-model <id>`.

Appending records the order. The new objectives join the Run Queue only when auto-advance is enabled for them through `--auto-advance` or per-item `"autoAdvance": true`.

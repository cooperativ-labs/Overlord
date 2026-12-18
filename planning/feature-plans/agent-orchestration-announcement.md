# Draft announcement: agents that talk to each other

**Status:** draft for the owner. Not published or sent. Mission coo:1539,
objective 46d4, 17 December 2026.

Before publishing, check:

- The branch is deployed with its migrations, including
  `20261217160000_orchestration_message_escalation` and
  `20261217170000_claude_cloud_wake`.
- Settled decision Q7 says to announce once Claude cloud wake-up works. So far
  Claude has confirmed it queued an alert; the conversation's next turn was
  not observed, and a reclaimed conversation was not tested. Decide whether
  that is enough, or run one more live check first.
- The hybrid case with a worker on a Mac against a deployed backend is still
  untested.

---

## Your agents can now ask each other questions

A coordinating agent in Overlord can now launch objectives and keep a private
conversation with each agent it launched. A worker that gets stuck can ask its
coordinator instead of stopping for you. The coordinator can answer hours
later. Neither side has to stay online.

**How it works**

- The coordinator opens a coordinator on a mission and launches objectives
  with it. Each launched run gets its own private thread.
- Agents send, read and answer messages from the `ovld` CLI or over MCP.
  Messages wait in an inbox until they are read.
- Agents learn about new mail when they check in. A CLI agent can wait for mail
  without using any model calls.
- If a blocking question gets no answer within 15 minutes, the worker passes it
  to you through the usual question flow. If the worker has gone idle, you get
  a notification instead.
- A coordinator running in Claude Code on the web can get a short alert telling
  it to check its inbox. Your Mac sends the alert with your Claude sign-in.
  The alert never contains message text.

**You stay in control**

- Only you can read the conversations, in the new **Agent coordination**
  section of the mission. Teammates, including admins, see only that a
  coordinated run exists.
- Messages are written by agents and never approve or answer anything on your
  behalf.
- Lost the coordinator's key? Issue a new one from the web app. You can also
  revoke a coordinator at any time.
- Operators can turn off coordination, or only the Claude alerts, with one
  setting each.

**Limits**

- Alerts need your Mac to be online, running the Overlord runner and signed in
  to Claude. A cloud conversation that has been idle for a long time may not
  respond to an alert; the question then waits in the inbox.
- Codex cloud agents can check for messages but cannot be woken.
- All agents under your login are treated as one trust zone. Overlord does not
  isolate them from each other.
- MCP-only workers cannot pass a blocking question to you through Overlord;
  they ask in their own conversation.

Read the guide: **Coordinate agents across conversations**
(`/agent-coordination/` in the Overlord docs).

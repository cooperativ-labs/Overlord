# Connectors Module — Test Plan

Part of the [master test plan](../../TEST_PLAN.md). Covers the `connector`
contract component: core workflow, per-agent adapters, hook scripts, and
`ovld agent-setup`/`ovld doctor`. Normative sources:
[05-connectors-and-agent-plugins.md](05-connectors-and-agent-plugins.md) and
[agent-harness-configuration-architecture.md](agent-harness-configuration-architecture.md).

Connectors are mostly **declarative artifacts** (manifests, plugin files, hook
shell scripts) plus thin install/launch logic. They are therefore validated
**structurally** (the manifest and managed files are correct and contract-legal)
and **behaviorally** (hooks call the protocol correctly), rather than by line
coverage. The suite covers every adapter under `connectors/adapters/`.

The connector's only sanctioned surface is **Connector → Protocol** (hook scripts
invoke `ovld protocol …`). Tests enforce that it never reaches further.

---

## Claude plugin CI

`.github/workflows/claude-plugin.yml` runs on relevant pull requests and manual
dispatch. `yarn connectors:check` includes `yarn connectors:claude:check`, which
uses the setup managed-file renderer to stage the complete Claude plugin in a
temporary directory, including the shared skill, references, commands and hooks server.
It first checks, without Claude Code, that `plugin.json` `engines["claude-code"]`
equals the descriptor `versionRange` and that no manifest uses the deprecated
`pluginDigests`. It then lays the plugin out in a local marketplace built by the
installer's own `buildClaudeMarketplaceManifest`, runs
`claude plugin validate --strict` on the plugin and on the marketplace, and
removes staging on success or failure. The Claude Code step is skipped (exit 0)
when `claude` is not on `PATH` or is older than the `versionRange` floor; set
`OVERLORD_REQUIRE_CLAUDE_VALIDATE=1` to fail instead, as CI does. Install Claude
Code 2.1.329, the CI tooling pin, to run it locally. The pin is separate from
the fixture-backed verified version in `HARNESS-MATRIX`, which is re-recorded
against a live Claude Code (`fixtures/native-payload-shapes.json`).

`claude plugin test` runs mod handler tests (`.test.ts`/`.test.tsx`). Overlord's
`mcp_tool`-hook/skill plugin has no mod handlers, so the checker reports it as not
applicable. Hook behavior remains covered by executable descriptor fixtures in
`connectors:capabilities:check`. A future mod must add native tests and wire
`claude plugin test` into this job when it ships.

The manual workflow's `run_evals` input enables `yarn connectors:claude:eval`
only on the default branch, after validation. Configure the repository secret
`ANTHROPIC_API_KEY` for that job; PR checks receive no model credential.
Two cases in `test/fixtures/claude-plugin-evals` test inspection without
attachment and draft creation without execution. They consult the rendered
mission skill but cannot run shell commands or mutate real missions. They use
deterministic graders, one run per case, no baseline, a perfect-score threshold,
a $2 launch ceiling and 90-second per-case timeouts. Claude checks the ceiling
before launching each run, so one in-flight run can exceed it. This is a small
behavior smoke suite, not a statistical quality certification.

Reports stay local (`--no-publish`) and are uploaded as GitHub artifacts for
14 days, including on failure when reports exist. Locally, set
`CLAUDE_PLUGIN_REPORT_DIR` to a persistent output directory; otherwise the
checker prints a newly created temporary report directory. Native nonzero
exit codes propagate, including failed graders, unavailable eval service,
authentication errors and budget exhaustion. There is no skip-to-green path.

### Hook failure policy

Every current Claude plugin hook sets `onFailure: "continue"`. `UserPromptSubmit`
records activity, `PostToolUse` observes an action that already ran, and `Stop`
offers guidance. Blocking on capture outages would impede prompts without
enforcing attach-before-edit. The hooks report mission activity and capture
files. Claude handles its native approvals.

Claude Code 2.1.353 changed `mcp_tool` hooks to block the action they guard in
some cases when their server's connection or session is lost, unless the hook
sets `onFailure: "continue"`. Leaving the field unset is therefore no longer a
fail-open guarantee. `fixtures/hooks-fail-open-registration.json` and the Cursor
import guard require `continue` and forbid `block`.
`fixtures/probe-fail-open-disconnect.json` records the mid-session loss probe;
re-run `scripts/probes/claude-hook-disconnect/run-probe.sh` on every Claude
`verifiedVersion` bump (it needs no Anthropic credentials: it drives
`claude -p` against a scripted Messages API).

Claude Code 2.1.295 added `onFailure: "block"` for command/HTTP hooks and 2.1.328
for `mcp_tool` hooks; it has no effect on `Stop` or background command hooks. A
future attach-before-edit gate needs a separate opt-in pre-action policy,
explicit unbound-session behavior, failure fixtures and contract review before
adoption. See Anthropic's
[hook failure reference](https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails),
[plugin command reference](https://code.claude.com/docs/en/plugins/cli-reference#plugin-test)
and [eval documentation](https://code.claude.com/docs/en/plugin-evals).

## A. Conformance Manifest (shared with Layer 3 §3.1)

For each connector's `conformance-manifest.yaml`
(`connectors/adapters/claude/conformance-manifest.yaml`, plus
`contract/examples/connector-claude-conformance-manifest.yaml`):

- Validates against [`conformance-manifest.schema.yaml`](../../contract/conformance-manifest.schema.yaml):
  `componentType: connector`, valid `componentKey`, and a required `connector` block with
  `agentIdentifier`, `integrationShape`, `capabilityTier`, and `harnessCapabilities`.
- `integrationShape`, `capabilityTier`, and `harnessCapabilities` exactly match the generated
  projection of the fixture-backed descriptor.
- `contractVersion` is a known contract version.
- `agentIdentifier` is a documented or namespaced connector identifier (open vocab).

## B. Managed Files Integrity

> Connector owns "per-agent plugin/adapter files and managed file manifests."

- Every path in the manifest's `managedFiles` exists on disk under the connector
  adapter or under `connectors/core/overlord-mission/` when the path is a rendered
  core reference (`skills/overlord-mission/reference/*.md`).
- Conversely, the connector's installed plugin files are all declared in
  `managedFiles` (no undeclared managed file — drift between the manifest and the
  actual file set fails).
- Every descriptor capability marked `supported` cites executable evidence, and every referenced
  fixture exists and passes. The generated tier and catalog must be reproducible from that
  descriptor without hand-authored manifest claims.

## C. Hook Scripts — Connector → Protocol boundary (shared with Layer 3 §3.3)

For adapter hook scripts and installed hook paths, including the shared
`connectors/core/scripts/capture-change-hook.sh` template:

- **Protocol-only:** each script invokes `ovld protocol …` and contains **no** SQL,
  DB connection strings, or direct database access (contract: "Hook scripts must
  not write to the database directly").
- **Native registration integrity:** each script is registered only on the native harness event
  documented by its adapter and has an executable `script-io` fixture.
- **Event-type discipline:** a hook that records an event uses only contract
  `mission_events.type` values; it does not invent new event types (contract:
  "Hooks may not add new event types without contract update").
- **Behavioral (dry-run):** feed each hook a representative payload with `ovld` stubbed to
  capture args. Mutation hooks must call `capture-change` only when `OVERLORD_OBJECTIVE_ID` is
  explicit, and must not require a separate mission environment value; unbound hooks remain
  silent and write nothing. Each hook passes its connector key through `--agent`; tests reject a
  generic path parser that could misclassify a Read input as an edit. No real DB, no real agent.
- **Outcome gating:** every adapter whose post-tool rule captures edits pins its outcome
  semantics with `normalized-event` fixtures: a `successOnly` rule shows `outcome: ok`, and a
  decoded result (Codex `Exit code: <n>`) has both a success and a failure fixture. Capture unit
  tests prove failed, cancelled, and unknown outcomes append no path. These are source/payload
  fixtures, not live harness smokes; record that distinction in validation.
- **Shared capture rendering:** Codex, Cursor, and Antigravity fixtures execute the one core capture
  template with their adapter key substituted. Claude fixtures run the rendered shim in `--hooks`
  mode instead. Setup tests assert that it lands at each existing
  harness-native managed path, is executable, and contains no unresolved placeholder.
- **Mutation semantics:** a `mutation-window` fixture derives `paired`, `post-only`, or
  `unsupported` from its proof. A native callback path records `declared_edit`/`direct` evidence
  only when the connector-owned codec normalizes the event as `file.edited`. Codec-normalized
  read, search, and fetch callbacks are silent; mutation-capable callbacks without a normalized
  edit path, plus shell, generic, unknown, and unmapped callbacks, record unavailable health.

## D. `ovld agent-setup` / `ovld doctor`

- `ovld agent-setup <agent>` installs exactly the manifest's `managedFiles` to the
  documented `installPath`; re-running is idempotent (no duplication, no clobbering
  user edits beyond managed files).
- `ovld doctor` reports a healthy install as healthy, and detects a missing or
  modified managed file, a stale `contractVersion`, or a descriptor digest mismatch.

## E. Connector Core Workflow

- The connector core (`connectors/core/overlord-mission/`) instructions are not
  duplicated by an adapter — adapters extend the core via a `<!-- @connector-core -->`
  marker in `skills/overlord-mission/SKILL.md`, and `ovld agent-setup` interpolates
  the core body at install time (contract constraint "extend the core, don't replace it").
  A test asserts the adapter template does not re-declare core protocol rules verbatim.
- The plugin's slash commands map 1:1 to protocol operations (cross-checked with
  the `drift-review` skill's concern); a command referencing a non-existent
  protocol subcommand fails.

## F. New-Connector Admission Gate

A new connector is admitted to the suite by passing A–D above with **no contract
change** — unless it needs a new closed capability id, integration shape, fixture kind, or
protocol surface, which requires a contract version bump first (asserted by the
[drift guard](../../TEST_PLAN.md#34-contract-drift-guard)). This is the test that
keeps connector growth contract-safe.

Assess exact freeform chat resume for every new harness. Declare
`savedChatResume` in the adapter descriptor and reference the evidence for its
status. To claim support, identify the observed native ID, pin the tested
version, and link an executable close-and-resume fixture that exercises the
adapter's exact-ID launch and verifies the old history and a follow-up through
Latch. Include an app or client restart. A documented CLI switch alone is
insufficient. See the [saved freeform chat resume contract](../../contract/conformance.md#saved-freeform-chat-resume-conformance).

## Test Layout

```
connectors/
  test/
    manifest.test.ts        # A (shared w/ conformance/manifest)
    managed-files.test.ts   # B
    hooks-boundary.test.ts  # C protocol-only + event discipline
    hooks-behavior.test.ts  # C dry-run
    setup-doctor.test.ts    # D
    core-extends.test.ts    # E
    admission.test.ts       # F
```

## Coordinator walkthrough

The same walkthrough runs separately for each coordinator path against a test
database. It selects two objectives for a CSV export check, assigns a Claude
worker to report the header and a Codex worker to report the row count, and
leaves a third objective idle.

| Coordinator | Tool path exercised | Client evidence |
| --- | --- | --- |
| Claude | MCP stdio frames to the rendered Claude shim in mission-tool mode, then the repository CLI and local protocol HTTP endpoint | The test driver supplies the tool calls. Claude Code's plugin registers this shim in hooks mode. Its normal shell path uses the same CLI. |
| ChatGPT | MCP JSON-RPC over HTTP to the hosted `/mcp` handler in the test server | The test driver supplies the tool calls under a fixture workspace identity. |

Both paths assert that the full roster and selected briefs are readable, the
preview lists the workers and review stop in order, starting again preserves the
same execution request, and a cursor returns an unchanged timeout before
dispatch. The first request is visible before worker attachment. Once attached,
the worker's question identifies the terminal handoff and exposes no coordinator
answer action. After the first delivery, the saved run ID and cursor recover the
review stop through fresh calls. Review approval releases the second objective.
The final check matches the two reported CSV values and delivery IDs against
the original briefs and verifies the third objective stayed idle.

The fixture drives worker attachment, the terminal handoff, approval and
delivery. It uses synthetic CSV evidence and calls the queue sweep directly.
The walkthrough covers the connector, CLI, hosted handler and persisted
lifecycle. Native Claude and ChatGPT conversations, hosted OAuth, actual runner
process launch and a person's terminal interaction require live evidence.

Run from the repository root:

```bash
node --import tsx --test backend/mission-status.postgres-conformance.test.ts \
  backend/mission-run.postgres-conformance.test.ts
```

The default run covers SQLite. Set `TEST_DATABASE_URL` to an isolated Postgres
test instance to repeat the checks there. The assembled CLI adapter test
`cli/test/connector-core-render.test.ts` reads the packaged manifests, renders
managed Markdown and checks the authoring examples with the protocol parsers.

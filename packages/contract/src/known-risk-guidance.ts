/**
 * Canonical agent-facing guidance for the Risks section of a delivery report
 * (`deliveryReport.agentReport.knownRisks`, report-draft kind `known_risk`).
 *
 * This is forward-looking reporting guidance only: it changes what agents are
 * told to write, never the delivery schema or how stored reports are read, so
 * historical deliveries keep their risks as written (ADR 0068).
 *
 * Every surface that teaches agents what to put in Risks projects this text:
 * the MCP tool catalog (`mcp-tools.ts`, and the generated connector shim) and
 * `ovld protocol deliver --help` (`cli/src/protocol-help.ts`) in full, and the
 * size-budgeted attach instructions (`packages/core/service/protocol.ts`) as
 * `KNOWN_RISK_SHORT_RULE` with a pointer to them. The prose docs
 * (`docs/.../agent-protocol.mdx`, `cli/docs/03-agent-protocol.md`) restate it
 * with the same examples; update them together.
 */

/** When an item belongs in Risks: the inclusion test and the decision threshold. */
export const KNOWN_RISK_INCLUSION_RULE =
  'Known risks are only credible, consequential failures the delivered change creates or materially increases: a functional regression or data loss; a security or authorization issue, including an intentional change to who can access or modify something, or to which identity or permissions govern an action, that merits review; or a meaningful performance, capacity, or operating-cost regression under realistic workloads. Report one only if knowing it could change whether the PM ships, narrows the rollout, or prioritizes follow-up.';

/** What one Risks entry says. */
export const KNOWN_RISK_ENTRY_RULE =
  'Each entry concisely says what could happen, who or what is affected, what makes it plausible, whether it was observed or inferred, and what decision or follow-up it warrants.';

/** What stays out of Risks, and that an empty list is normal. */
export const KNOWN_RISK_EXCLUSION_RULE =
  'An empty list is normal and correct when nothing qualifies. Routine verification gaps (a suite you did not run) belong in the summary’s verification notes and rollout steps in humanActions; list them as risks only when they point to a specific, credible, consequential failure. Skip generic caveats and speculative scenarios without a concrete failure path.';

/** The full rule, as one paragraph. */
export const KNOWN_RISK_GUIDANCE = `${KNOWN_RISK_INCLUSION_RULE} ${KNOWN_RISK_ENTRY_RULE} ${KNOWN_RISK_EXCLUSION_RULE}`;

/**
 * The one-sentence form for size-budgeted surfaces (the attach instructions),
 * which point to a surface that carries the full rule and examples.
 */
export const KNOWN_RISK_SHORT_RULE =
  'Known risks are only credible, consequential failures that could change whether the PM ships, narrows the rollout, or prioritizes follow-up; an empty list is normal.';

/** Boundary examples: what stays out of Risks next to what belongs in it. */
export type KnownRiskBoundaryExample = {
  /** The boundary the pair illustrates. */
  topic: string;
  /** Text that does not belong in Risks, and where it goes instead; null when every case qualifies. */
  notARisk: string | null;
  /** A Risks entry that meets the threshold. */
  risk: string;
};

export const KNOWN_RISK_EXAMPLES: readonly KnownRiskBoundaryExample[] = [
  {
    topic: 'verification gap versus a credible failure',
    notARisk:
      '"The Postgres conformance suite was not run locally." (a verification note for the summary)',
    risk: '"Inferred from the migration: the new index build takes a write lock on mission_items, so on production-sized tables delivery writes can stall for minutes while it runs. Decide whether to ship it as a concurrent build or schedule it off-peak."'
  },
  {
    topic: 'rollout step versus a deployment order that breaks writes',
    notARisk: '"Run the new migration before deploying." (a humanActions step)',
    risk: '"Inferred: the backend now writes the new non-null review_state column, so if it deploys before the migration runs every delivery write fails until the migration lands. Gate the rollout on migrating first, or make the column nullable."'
  },
  {
    topic: 'intentional permission expansion',
    notARisk: null,
    risk: '"Intentional, observed in tests: workspace members, not only admins, can now delete project webhooks, in every workspace. Confirm this expansion before rollout or restrict it to admins."'
  }
];

/** One example as a single line of text. */
export function formatKnownRiskExample(example: KnownRiskBoundaryExample): string {
  return example.notARisk === null
    ? `Report (${example.topic}): ${example.risk}`
    : `Not a risk: ${example.notARisk}. Risk: ${example.risk}`;
}

/** The examples as compact one-line text for tool descriptions and help output. */
export function formatKnownRiskExamples(): string {
  return KNOWN_RISK_EXAMPLES.map(formatKnownRiskExample).join(' ');
}

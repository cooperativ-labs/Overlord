import type { AgentCatalogAgentDto } from '@overlord/contract';

/** The levels an agent's default effort may take: those of its selected default model. */
export function defaultEffortOptions(agent: AgentCatalogAgentDto): string[] {
  const model = agent.models.find(entry => entry.id === agent.defaultModel);
  return Array.from(new Set(model?.reasoningOptions ?? []));
}

/** Clear a default effort the selected default model does not support. */
export function withCompatibleDefaultEffort(agent: AgentCatalogAgentDto): AgentCatalogAgentDto {
  const effort = agent.defaultReasoningEffort;
  if (effort === null || defaultEffortOptions(agent).includes(effort)) return agent;
  return { ...agent, defaultReasoningEffort: null };
}

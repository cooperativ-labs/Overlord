import type { AgentCatalogDto } from '@overlord/contract';

import { ServiceError } from '../packages/core/service/errors.ts';
import { isManualAgentKey } from '../packages/core/service/manual-agent.ts';

/**
 * Catalog validation of an objective's agent, model and reasoning effort on a Protocol
 * (CLI, hosted MCP) `update-objective` write (ADR 0132).
 *
 * - An agent the workspace catalog does not list is not validated further: the catalog cannot
 *   say which models it has (custom and connector agents keep working as before).
 * - A model must be one the agent's catalog entry lists (enabled or not), else
 *   400 `unknown_model`. An agent whose entry lists no models is not checked.
 * - A reasoning effort must be one of the reasoning options of the model it applies to (the
 *   model sent, else the agent's default model), else 400 `unsupported_reasoning_effort`;
 *   a model with no options accepts none.
 * - `manual` takes neither (already refused by the flag parser).
 */
export function assertObjectiveSettingsInCatalog(
  catalog: AgentCatalogDto,
  selection: { agent: string; model: string | null; reasoningEffort: string | null }
): void {
  const { agent, model, reasoningEffort } = selection;
  if (isManualAgentKey(agent)) return;
  const entry = catalog.agents.find(candidate => candidate.key === agent);
  if (!entry || entry.models.length === 0) return;

  const knownModels = entry.models.map(candidate => candidate.id);
  if (model !== null && !knownModels.includes(model)) {
    throw new ServiceError(
      `Model "${model}" is not in the ${entry.label} catalog of this workspace. Choose one of: ${knownModels.join(', ')}.`,
      'unknown_model',
      400,
      { agent, model, allowedModels: knownModels }
    );
  }
  if (reasoningEffort === null) return;
  const effectiveModelId = model ?? entry.defaultModel;
  const effectiveModel = entry.models.find(candidate => candidate.id === effectiveModelId);
  if (!effectiveModel) return;
  if (!effectiveModel.reasoningOptions.includes(reasoningEffort)) {
    const allowed = effectiveModel.reasoningOptions;
    throw new ServiceError(
      allowed.length === 0
        ? `${effectiveModel.displayName} has no ${entry.reasoningLabel.toLowerCase()} levels; send no reasoning effort.`
        : `${entry.reasoningLabel} "${reasoningEffort}" is not supported by ${effectiveModel.displayName}. Choose one of: ${allowed.join(', ')}.`,
      'unsupported_reasoning_effort',
      400,
      { agent, model: effectiveModel.id, reasoningEffort, allowedReasoningEfforts: allowed }
    );
  }
}

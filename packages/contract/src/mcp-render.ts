/**
 * Structured content of the MCP render tools that draw mission cards
 * (`overlord_render_mission_cards`, `overlord_render_project_missions`, ADR 0130).
 *
 * The hosted MCP server returns these shapes as `structuredContent`; the widgets in
 * `packages/mcp-ui` render them, and a text-only client gets the same data as text.
 * Every field is a compact projection: objective instructions are never included,
 * only a short label, so a page stays well under the host's result-size limit.
 */
import type { HumanActionCategory, ObjectiveState, StatusType } from './index.js';

/** Where a mission's live context comes from, most urgent first. */
export type MissionCardContextKind =
  | 'waiting_on_you'
  | 'executing'
  | 'pending_delivery'
  | 'launching'
  | 'queued'
  | 'entered_status'
  | 'complete'
  | 'idle';

export type MissionCardContext = {
  kind: MissionCardContextKind;
  /** The objective the context is about (short key, label), when one applies. */
  objectiveKey: string | null;
  objectiveLabel: string | null;
  /** Agent identifier on that objective, when one applies. */
  agent: string | null;
  /** When the state began: objective start, or the mission's status entry. */
  since: string | null;
};

export type MissionCardObjective = {
  id: string;
  /** Full display id, for example `coo:1469.70hv`. */
  displayId: string;
  /** Short key, for example `70hv`. */
  key: string;
  /** Title, else summary, else the first line of the instructions, cut to 120 characters. */
  label: string;
  state: ObjectiveState;
  position: number;
  agent: string | null;
  model: string | null;
  reasoningEffort: string | null;
  /** Open question or choice requests on this objective (null when the caller cannot read requests). */
  openQuestions: number | null;
  /** Run-queue membership, when the objective is queued. */
  queue: { state: string; position: number } | null;
  startedAt: string | null;
  completedAt: string | null;
};

export type MissionCard = {
  id: string;
  displayId: string;
  title: string;
  projectId: string;
  workspaceId: string;
  status: {
    id: string;
    /** The project's own name for the status (board column label). */
    name: string;
    type: StatusType;
  };
  boardPosition: number;
  /** When the mission entered its current status; see `missions.status_entered_at`. */
  statusEnteredAt: string | null;
  updatedAt: string;
  /** Counted from objective states, never inferred from the mission status. */
  progress: { completed: number; total: number };
  context: MissionCardContext;
  /**
   * Open items that need a person: open human-action mission items plus open question or
   * choice requests. Null when the caller cannot read requests; then `openHumanActions` alone
   * is known.
   */
  forYou: number | null;
  openHumanActions: number;
  openQuestions: number | null;
  /** Web app path of the mission (the `humanRoute` path used by mission status). */
  route: string;
  /** `route` on the web app's public base URL, when the server knows it. */
  url: string | null;
  objectives: MissionCardObjective[];
};

export type ProjectMissionSectionKey = 'review' | 'execute' | 'next';

export type ProjectMissionSection = {
  key: ProjectMissionSectionKey;
  /** The project's status names of this type, in board order. */
  statusNames: string[];
  /** Every mission of this type in the project. */
  total: number;
  offset: number;
  missions: MissionCard[];
  /** Offset of the next page, or null when this page reaches the end. */
  nextOffset: number | null;
  /** How the section is ordered, in words. */
  order: string;
};

export type ProjectMissionExclusion = {
  type: StatusType;
  statusNames: string[];
  total: number;
};

export type ProjectMissionsView = {
  kind: 'project_missions';
  project: { id: string; name: string; workspaceId: string; route: string; url: string | null };
  /** Present sections, always in the order review, execute, next. */
  sections: ProjectMissionSection[];
  /** Status types left out of the view by default, with their counts. */
  excluded: ProjectMissionExclusion[];
  generatedAt: string;
};

export type MissionCardsView = {
  kind: 'mission_cards';
  cards: MissionCard[];
  /** How the set was chosen. */
  source: 'ids' | 'search';
  query: string | null;
  /** References that could not be read, with the reason, so none is dropped silently. */
  missing: Array<{ ref: string; reason: string }>;
  /** Total search matches before the limit, when the set came from a search. */
  totalMatched: number | null;
  generatedAt: string;
};

/** The Protocol `mission-cards` read: cards and unreadable references, in request order. */
export type MissionCardBatch = {
  kind: 'mission_card_batch';
  cards: MissionCard[];
  missing: MissionCardsView['missing'];
};

/** The section order of the project view. */
export const PROJECT_MISSION_SECTION_ORDER: readonly ProjectMissionSectionKey[] = [
  'review',
  'execute',
  'next'
];

/** Review missions shown before Show more. */
export const PROJECT_REVIEW_PREVIEW_LIMIT = 5;

/** Compact elapsed time for card context ("12 min ago", "yesterday"); null when unknown. */
export function missionCardRelativeTime(iso: string | null, now: Date): string | null {
  if (!iso) return null;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return null;
  const minutes = Math.max(0, Math.round((now.getTime() - then) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/**
 * The compact row's live context in words, shared by the text fallback and the widget so
 * both say the same thing. `agentName` turns an agent identifier into a display name.
 */
export function missionCardContextText(
  card: Pick<MissionCard, 'context' | 'status'>,
  now: Date,
  agentName: (agent: string) => string = agent => agent
): string {
  const { context } = card;
  const label = context.objectiveLabel ?? '';
  const agent = context.agent ? ` · ${agentName(context.agent)}` : '';
  switch (context.kind) {
    case 'waiting_on_you':
      return `Waiting on you: ${label}`;
    case 'executing': {
      const since = missionCardRelativeTime(context.since, now);
      return `Executing: ${label}${agent}${since ? ` · started ${since}` : ''}`;
    }
    case 'pending_delivery':
      return `Finishing delivery: ${label}${agent}`;
    case 'launching':
      return `Launching: ${label}${agent}`;
    case 'queued':
      return `Queued: ${label}`;
    case 'entered_status': {
      const since = missionCardRelativeTime(context.since, now);
      return since ? `Entered ${card.status.name} ${since}` : `In ${card.status.name}`;
    }
    case 'complete':
      return 'All objectives complete';
    case 'idle':
      return 'No work running';
  }
}

// ---- Human Action Items (`overlord_render_human_action_items`, ADR 0131) -----------

/**
 * What a row asks of the person: a human action recorded on a delivery (an open
 * `human_action` mission item), or an open question or choice request from an agent.
 * Risks and suggested objectives are triage, not actions, and are never listed.
 */
export type ActionItemKind = 'human_action' | 'question' | 'choice';

/** The three filters of the view; each count is over the whole scope, not the page. */
export type ActionItemsFilter = 'all' | 'blocking' | 'questions';

export const ACTION_ITEMS_FILTERS: readonly ActionItemsFilter[] = ['all', 'blocking', 'questions'];

/** Default and largest page of the view. */
export const ACTION_ITEMS_DEFAULT_LIMIT = 25;
export const ACTION_ITEMS_MAX_LIMIT = 100;

/** The backend's limit on a resolution reason, which the widget's confirmation enforces. */
export const ACTION_ITEM_REASON_MAX_LENGTH = 280;

export type ActionItemOption = { optionId: string; label: string };

export type ActionItem = {
  /** The mission item id (human actions) or the agent request id (questions, choices). */
  id: string;
  kind: ActionItemKind;
  /** The action to take, or the question the agent asked. */
  text: string;
  /** The backend's closed HumanActionCategory; null for questions and choices. */
  category: HumanActionCategory | null;
  /** True only for a human action its agent marked blocking. */
  blocking: boolean;
  reason: string | null;
  command: string | null;
  verify: string | null;
  link: string | null;
  /** Question and choice only: the agent's options, in its order. */
  options: ActionItemOption[] | null;
  /** Question and choice only: whether a typed answer is accepted. */
  allowsFreeText: boolean | null;
  /**
   * Question and choice only: whether an answer can reach the agent now, and why not.
   * A request whose session ended stays listed but cannot be answered from here.
   */
  answerable: boolean | null;
  notAnswerableReason: string | null;
  /** The row's revision: a request's compare-and-set token, a mission item's write count. */
  revision: number;
  project: { id: string; name: string; workspaceId: string };
  mission: { id: string; displayId: string; title: string; route: string; url: string | null };
  objective: { id: string; displayId: string | null; key: string | null } | null;
  /** When the delivery reported the action, or when the agent asked. */
  reportedAt: string;
};

export type ActionItemsScope =
  | { kind: 'all'; label: string }
  | { kind: 'project'; label: string; projectId: string }
  | {
      kind: 'mission';
      label: string;
      projectId: string;
      missionId: string;
      missionDisplayId: string;
    };

export type ActionItemsView = {
  kind: 'human_action_items';
  scope: ActionItemsScope;
  filter: ActionItemsFilter;
  /** Counts over the whole scope, for the filter chips. */
  counts: { all: number; blocking: number; questions: number };
  /** Rows of this page, in the view's order (see {@link compareActionItems}). */
  items: ActionItem[];
  /** Rows that match the filter in the scope. */
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  /**
   * False when a workspace in scope was read without its questions and choices because the
   * caller lacks `session:read` there; the view then says so instead of implying none.
   */
  requestsIncluded: boolean;
  generatedAt: string;
};

/** True for the rows the Questions filter keeps. */
export function isActionItemQuestion(item: Pick<ActionItem, 'kind'>): boolean {
  return item.kind === 'question' || item.kind === 'choice';
}

/** The ordering group: blocking human actions, then questions and choices, then the rest. */
export function actionItemGroup(item: Pick<ActionItem, 'kind' | 'blocking'>): 0 | 1 | 2 {
  if (item.kind === 'human_action' && item.blocking) return 0;
  if (isActionItemQuestion(item)) return 1;
  return 2;
}

/**
 * The view's order: blocking human actions first, then questions and choices, then the rest;
 * newest reported first within each group, then by id so the order is total.
 */
export function compareActionItems(
  a: Pick<ActionItem, 'kind' | 'blocking' | 'reportedAt' | 'id'>,
  b: Pick<ActionItem, 'kind' | 'blocking' | 'reportedAt' | 'id'>
): number {
  const group = actionItemGroup(a) - actionItemGroup(b);
  if (group !== 0) return group;
  const at = Date.parse(b.reportedAt) - Date.parse(a.reportedAt);
  if (at !== 0 && !Number.isNaN(at)) return at;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Whether a row passes a filter. */
export function actionItemMatchesFilter(
  item: Pick<ActionItem, 'kind' | 'blocking'>,
  filter: ActionItemsFilter
): boolean {
  if (filter === 'blocking') return item.kind === 'human_action' && item.blocking;
  if (filter === 'questions') return isActionItemQuestion(item);
  return true;
}

/** The kind label a row shows. */
export function actionItemKindLabel(item: Pick<ActionItem, 'kind' | 'blocking'>): string {
  if (item.kind === 'question') return 'Question';
  if (item.kind === 'choice') return 'Choice';
  return item.blocking ? 'Blocking' : 'Action';
}

/** The row's provenance line, shared by the text fallback and the widget. */
export function actionItemProvenance(item: ActionItem, now: Date): string {
  const parts: string[] = [];
  if (item.category) parts.push(item.category);
  else parts.push(item.kind);
  parts.push(item.project.name);
  parts.push(`${item.mission.displayId} ${item.mission.title}`.trim());
  if (item.objective?.key) parts.push(item.objective.key);
  const when = missionCardRelativeTime(item.reportedAt, now);
  if (when) parts.push(`${isActionItemQuestion(item) ? 'asked' : 'reported'} ${when}`);
  return parts.join(' · ');
}

// ---- Objective Queue (`overlord_render_queue`, ADR 0132) -------------------------------------

/**
 * One model the workspace agent catalog offers for an agent. `reasoningOptions` is the closed
 * list of levels this model accepts, in the catalog's order; empty means the model has none.
 */
export type QueueCatalogModel = {
  id: string;
  displayName: string;
  reasoningOptions: string[];
  enabled: boolean;
};

/**
 * One agent of the workspace agent catalog, reduced to what a queue row needs to edit an
 * objective's settings. The widget never hardcodes a model id or an effort level: every
 * option comes from here.
 */
export type QueueCatalogAgent = {
  key: string;
  label: string;
  /** Offered in the agent menu; an agent that is not stays shown only on a row that uses it. */
  availableByDefault: boolean;
  models: QueueCatalogModel[];
  defaultModel: string | null;
  defaultReasoningEffort: string | null;
  /** What the catalog calls the reasoning control for this agent ("Thinking", "Effort"). */
  reasoningLabel: string;
};

export type QueueCatalog = { agents: QueueCatalogAgent[] };

/** The executor that a person performs; it takes neither a model nor an effort. */
export const QUEUE_MANUAL_AGENT = 'manual';

/** Agent, model and reasoning effort: on the objective, or snapshotted onto a run. */
export type QueueSettings = {
  agent: string | null;
  model: string | null;
  reasoningEffort: string | null;
};

export type QueueEntryState = 'waiting' | 'blocked' | 'dispatched' | 'running';

export type QueueEntry = {
  /** The Run Queue entry id. */
  entryId: string;
  /** 1-based rank within its queue. */
  position: number;
  state: QueueEntryState;
  /** Set while `blocked`: what a person must fix, for example `no_agent`. */
  blockedReason: string | null;
  waitingReason: string | null;
  waitingOnObjectiveDisplayId: string | null;
  objective: {
    id: string;
    displayId: string;
    key: string;
    /** Title, else the first line of the instructions, cut to 120 characters. */
    label: string;
    state: ObjectiveState;
    /** The objective's revision: the `expectedRevision` of a settings write. */
    revision: number;
  };
  mission: { id: string; displayId: string; title: string; route: string; url: string | null };
  /** What the next dispatch reads (the objective's own columns). */
  settings: QueueSettings;
  /**
   * For a `dispatched` or `running` entry: the settings snapshotted onto its execution request,
   * which that run uses whatever the objective says now. Null otherwise.
   */
  runSettings: QueueSettings | null;
};

export type QueueGroup = {
  queueId: string;
  name: string;
  isDefault: boolean;
  paused: boolean;
  /** The mission of a mission-scoped queue. */
  missionDisplayId: string | null;
  project: { id: string; name: string; workspaceId: string };
  /** Authoritative execution order, top to bottom. */
  entries: QueueEntry[];
  /** Whether the caller may change objective settings (`objective:update`) in this workspace. */
  canEditSettings: boolean;
  /** Whether the caller may reorder or remove entries (`execution_request:create`). */
  canManageQueue: boolean;
};

export type QueueViewScope =
  | { kind: 'all'; label: string }
  | { kind: 'project'; label: string; projectId: string };

export type ObjectiveQueueView = {
  kind: 'objective_queue';
  scope: QueueViewScope;
  /** Non-empty queues only, in project and queue order. */
  queues: QueueGroup[];
  /** The effective agent catalog of each workspace a queue belongs to, keyed by workspace id. */
  catalogs: Record<string, QueueCatalog>;
  /** Entries across every queue of the scope. */
  total: number;
  /** True when entries were left out to stay under the result-size budget. */
  truncated: boolean;
  generatedAt: string;
};

export function queueCatalogAgent(
  catalog: QueueCatalog | undefined,
  agent: string | null
): QueueCatalogAgent | null {
  if (!catalog || !agent) return null;
  return catalog.agents.find(candidate => candidate.key === agent) ?? null;
}

export function queueCatalogModel(
  agent: QueueCatalogAgent | null,
  model: string | null
): QueueCatalogModel | null {
  if (!agent || !model) return null;
  return agent.models.find(candidate => candidate.id === model) ?? null;
}

/** A settings change the widget sends, and the sentence the row shows about it. */
export type QueueSelection = { settings: QueueSettings; note: string | null };

/**
 * An agent change. The server clears model and effort that are not sent with the agent, so the
 * widget always sends all three: that agent's `defaultModel` and `defaultReasoningEffort`, and
 * says so. `manual` takes neither.
 */
export function queueAgentChange(catalog: QueueCatalog | undefined, agent: string): QueueSelection {
  if (agent === QUEUE_MANUAL_AGENT) {
    return {
      settings: { agent, model: null, reasoningEffort: null },
      note: 'A person does this objective, so it takes no model or thinking level.'
    };
  }
  const entry = queueCatalogAgent(catalog, agent);
  if (!entry) return { settings: { agent, model: null, reasoningEffort: null }, note: null };
  const model = queueCatalogModel(entry, entry.defaultModel);
  const effort =
    model &&
    entry.defaultReasoningEffort &&
    model.reasoningOptions.includes(entry.defaultReasoningEffort)
      ? entry.defaultReasoningEffort
      : null;
  return {
    settings: { agent, model: model?.id ?? null, reasoningEffort: effort },
    note: `Model and ${entry.reasoningLabel.toLowerCase()} set to the ${entry.label} defaults.`
  };
}

/**
 * A model change. The current level is kept when the new model accepts it; otherwise it resets
 * to the agent's default level (when the new model accepts that) or none, and says so.
 */
export function queueModelChange(
  catalog: QueueCatalog | undefined,
  current: QueueSettings,
  model: string
): QueueSelection {
  const agent = queueCatalogAgent(catalog, current.agent);
  const next = queueCatalogModel(agent, model);
  const options = next?.reasoningOptions ?? [];
  const keep = current.reasoningEffort !== null && options.includes(current.reasoningEffort);
  if (keep || current.reasoningEffort === null) {
    return {
      settings: { agent: current.agent, model, reasoningEffort: current.reasoningEffort },
      note: null
    };
  }
  const fallback =
    agent?.defaultReasoningEffort && options.includes(agent.defaultReasoningEffort)
      ? agent.defaultReasoningEffort
      : null;
  const name = agent?.reasoningLabel ?? 'Thinking';
  return {
    settings: { agent: current.agent, model, reasoningEffort: fallback },
    note: `${name} reset to ${fallback ?? 'default'}: ${next?.displayName ?? model} has no "${current.reasoningEffort}" level.`
  };
}

/** An effort change: agent and model are sent unchanged with it. */
export function queueEffortChange(
  current: QueueSettings,
  reasoningEffort: string | null
): QueueSelection {
  return {
    settings: { agent: current.agent, model: current.model, reasoningEffort },
    note: null
  };
}

/** "Claude Code · Opus 5.5 · High": the settings in words, with catalog labels when known. */
export function queueSettingsText(
  catalog: QueueCatalog | undefined,
  settings: QueueSettings
): string {
  if (!settings.agent) return 'no agent';
  const agent = queueCatalogAgent(catalog, settings.agent);
  const parts = [agent?.label ?? settings.agent];
  if (settings.model)
    parts.push(queueCatalogModel(agent, settings.model)?.displayName ?? settings.model);
  if (settings.reasoningEffort) {
    parts.push(
      `${settings.reasoningEffort.charAt(0).toUpperCase()}${settings.reasoningEffort.slice(1)}`
    );
  }
  return parts.join(' · ');
}

/** Whether two settings name the same agent, model and effort. */
export function sameQueueSettings(a: QueueSettings, b: QueueSettings): boolean {
  return a.agent === b.agent && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

/** A row that a run in flight uses: its settings are fixed and it cannot move or be removed. */
export function isQueueEntryLocked(entry: Pick<QueueEntry, 'state'>): boolean {
  return entry.state === 'dispatched' || entry.state === 'running';
}

/** The plain sentence for a blocked or waiting entry, shared by the text and the widget. */
export function queueEntryHoldText(
  entry: Pick<
    QueueEntry,
    'state' | 'blockedReason' | 'waitingReason' | 'waitingOnObjectiveDisplayId'
  >
): string | null {
  if (entry.state === 'blocked') {
    if (entry.blockedReason === 'no_agent') return 'Blocked: no agent. Choose one to let this run.';
    return `Blocked: ${entry.blockedReason ?? 'needs attention'}.`;
  }
  if (entry.state !== 'waiting' || !entry.waitingReason) return null;
  if (entry.waitingReason === 'mission_busy') {
    return entry.waitingOnObjectiveDisplayId
      ? `Waiting for ${entry.waitingOnObjectiveDisplayId} to finish.`
      : 'Waiting for its mission to finish the objective in progress.';
  }
  if (entry.waitingReason === 'resource_disconnected') {
    return 'Waiting: its resource is not connected.';
  }
  if (entry.waitingReason === 'retry_pending') return 'Waiting to retry a failed dispatch.';
  return `Waiting: ${entry.waitingReason}.`;
}

#!/usr/bin/env node

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const OVLD_BIN = process.env.OVLD_BIN?.trim() || 'ovld';
const PROTOCOL_VERSION = '2025-11-25';
const DEFAULT_AGENT = '__OVERLORD_ADAPTER_KEY__';
/**
 * `--hooks` serves only the harness hook tools (see "Hook tools" below) and lists no tools, so
 * the model never sees them. Without it the shim is the model-facing Overlord tool server.
 */
const HOOKS_MODE = process.argv.slice(2).includes('--hooks');
let buffer = Buffer.alloc(0);

/** The MCP stdio transport: one JSON-RPC message per line. */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function parseMessages(chunk) {
  buffer = Buffer.concat([buffer, chunk]);
  const messages = [];
  while (true) {
    const newline = buffer.indexOf(0x0a);
    if (newline === -1) break;
    const line = buffer.subarray(0, newline).toString('utf8').trim();
    buffer = buffer.subarray(newline + 1);
    if (!line) continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      // A malformed line has no id to answer; skip it and keep the stream usable.
    }
  }
  return messages;
}

function jsonToolResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data
  };
}

async function runProtocol(subcommand, args = {}, stdin) {
  const flags = Object.entries(args).flatMap(([key, value]) => {
    if (value === undefined || value === null) return [];
    if (typeof value === 'boolean') return value ? [`--${key}`] : [];
    if (Array.isArray(value)) return [`--${key}`, JSON.stringify(value)];
    if (typeof value === 'object') return [`--${key}-json`, JSON.stringify(value)];
    const text = String(value);
    // The CLI reads a separate argument that starts with a dash as the next flag,
    // so text such as a Markdown list is attached to its flag. `-` means stdin.
    if (text.startsWith('-') && text !== '-') return [`--${key}=${text}`];
    return [`--${key}`, text];
  });

  try {
    const pending = execFileAsync(OVLD_BIN, ['protocol', subcommand, ...flags], {
      env: {
        ...process.env,
        AGENT_IDENTIFIER: process.env.AGENT_IDENTIFIER ?? DEFAULT_AGENT
      },
      maxBuffer: 20 * 1024 * 1024
    });
    if (stdin !== undefined) {
      // The CLI can reject flags or fail to start before it reads the pipe.
      pending.child.stdin.on('error', () => {});
      pending.child.stdin.end(stdin);
    }
    const { stdout } = await pending;
    const data = stdout.trim() ? JSON.parse(stdout) : {};
    return jsonToolResult(data);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A self-servicing failure (for example mission_summary_conflict) prints its
    // JSON body, such as the fresh mission summary baseline, on stdout.
    const stdout =
      error && typeof error === 'object' && typeof error.stdout === 'string'
        ? error.stdout.trim()
        : '';
    const text = stdout ? `${message}\n${stdout}` : message;
    return { content: [{ type: 'text', text }], isError: true };
  }
}

function compactSearchResponse(response) {
  const value = response?.structuredContent;
  if (!value || value.version !== 3 || !Array.isArray(value.results)) return response;
  const compact = {
    ...value,
    results: value.results.map(result => ({
      ...result,
      matches: Array.isArray(result.matches)
        ? result.matches.slice(0, 2).map(match => {
            const compactMatch = { ...match };
            delete compactMatch.snippet;
            delete compactMatch.matchedTerms;
            delete compactMatch.createdAt;
            delete compactMatch.updatedAt;
            return compactMatch;
          })
        : result.matches
    }))
  };
  return {
    ...response,
    content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }],
    structuredContent: compact
  };
}

function compactRunQueueResponse(response) {
  const value = response?.structuredContent;
  if (!value || !Array.isArray(value.queues)) return response;
  const compact = {
    projectId: value.projectId,
    queues: value.queues.map(queue => ({
      id: queue.id,
      name: queue.name,
      isDefault: queue.isDefault,
      paused: queue.paused,
      entries: Array.isArray(queue.entries)
        ? queue.entries.map(entry => ({
            position: entry.position,
            state: entry.state,
            objectiveDisplayId: entry.objectiveDisplayId,
            objectiveTitle: entry.objectiveTitle,
            missionTitle: entry.missionTitle,
            blockedReason: entry.blockedReason
          }))
        : []
    }))
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }],
    structuredContent: compact
  };
}

// BEGIN GENERATED MCP TOOL CATALOG
// Generated from packages/contract/src/mcp-tools.ts — do not edit.
// Regenerate with `yarn connectors:mcp-tools`.
const tools = [
  {
    name: 'overlord_resolve_project',
    title: 'Resolve Overlord project',
    description:
      "Use this when the user identifies an Overlord project by id, slug, name, or exposed repository metadata. Names are matched case-insensitively across every workspace the caller can reach; when a name matches in more than one, this returns a 'project_selection_required' result listing the candidates with their workspaces — ask the user which one, then retry with workspaceId set. When resolving from .overlord/project.json, the result is the isPrimary project if the checkout is linked to more than one project; linkedProjects lists every linked project.",
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Explicit Overlord project id, slug, or project name.'
        },
        workspaceId: {
          type: 'string',
          description:
            "Optional workspace (id, slug, or name) that narrows an ambiguous projectId. Use this to retry after a 'project_selection_required' result."
        },
        directory: {
          type: 'string',
          description:
            'Optional repository directory path when the MCP client can expose one with .overlord/project.json.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_create_project',
    title: 'Create Overlord project',
    description:
      "Use this only when the user explicitly asks to create a new Overlord project (workspace project). If the user belongs to more than one workspace and none is specified, this returns a 'workspace_selection_required' result listing the workspaces — ask the user which one, then call again with workspaceId set to the chosen id, slug, or name.",
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'New project name.'
        },
        workspaceId: {
          type: 'string',
          description:
            'Workspace to create the project in (id, slug, or name). Required only when the caller belongs to multiple workspaces.'
        },
        description: {
          type: 'string',
          description: 'Optional project description.'
        },
        slug: {
          type: 'string',
          description: 'Optional project slug; defaults to a slug derived from the name.'
        }
      },
      required: ['name'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_list_project_statuses',
    title: 'List Overlord project statuses',
    description:
      "Use this to read one project's board columns. Status names and order are defined per project, so two projects in the same workspace can label the same lifecycle differently; this is the only way to discover a specific board’s columns. Each status carries a stable type (draft, next, execute, review, complete, blocked, cancelled) that does not vary by project — use the type for filtering and the name only for display.",
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description:
            "Overlord project id, slug, or name. An ambiguous name returns 'project_selection_required'; retry with workspaceId."
        },
        workspaceId: {
          type: 'string',
          description: 'Optional workspace (id, slug, or name) that narrows an ambiguous projectId.'
        }
      },
      required: ['projectId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_search_missions',
    title: 'Search Overlord missions',
    description:
      "Use this to find missions across the caller's authorized workspaces. Results are mission anchors with only the matching objectives and deliveries in matches; an objective displayId (for example coo:789.2nnh) can be passed directly to overlord_load_mission_context. matches is never the mission's complete objective list. Artifacts are not indexed; load mission context after locating the mission to read them. There is no relative-date parsing or implicit time window: compute absolute ISO bounds and pass from/to. Raise limit for broad questions and inspect workspaceCounts, entityCounts, and truncatedCandidates before claiming a list is complete. appliedFilters.mode 'fallback' means the query contributed nothing and results are a recency listing, not an answer. Compact detail is the default and retains navigation identity while reducing child payload; request full for snippets and child metadata. Ranked results can never prove that no mission mentions something. To prove absence or presence of an exact token (for example a canonical kb-feature: Knowledgebase Feature reference), pass reference with projectId instead: that mode is exhaustive, returns every mission in the project whose live objective text contains the exact token with its statusType, and pages with cursor until complete is true; it accepts only projectId, workspaceId, limit (1-100, default 50) and cursor. This tool draws nothing; to show missions to the person as cards, pass their ids to overlord_render_mission_cards.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query text.'
        },
        reference: {
          type: 'string',
          description:
            'Exact-reference mode: a case-sensitive token of 8-512 characters with no whitespace, matched as a whole token in live objective instruction text. Requires projectId; cannot be combined with query or other ranked filters. Returns MissionReferenceSearchResponse { results, nextCursor, complete }. Absence is proven only after following nextCursor to a page with complete: true.'
        },
        cursor: {
          type: 'string',
          description:
            'Exact-reference mode only: the nextCursor from the previous page for the same reference and projectId.'
        },
        status: {
          type: 'string',
          description:
            'Comma-separated status TYPES, such as draft,execute,review. Types are workspace-invariant (draft, next, execute, review, complete, blocked, cancelled). Project-defined status names — the board column labels read by overlord_list_project_statuses — are not accepted here.'
        },
        projectId: {
          type: 'string',
          description:
            "Optional project reference: a stable UUID, a slug, or the project name as the user said it. Names are matched case-insensitively against the projects the caller can reach. If the name matches in more than one workspace the call returns a 'project_selection_required' result listing the candidates with their workspaces — ask the user which one, then retry with workspaceId set."
        },
        workspaceId: {
          type: 'string',
          description:
            "Optional workspace (id, slug, or name) that narrows an ambiguous projectId. Use this to retry after a 'project_selection_required' result."
        },
        resourceKey: {
          type: 'string',
          description:
            'Optional logical resource key. Keys are matched by name within every selected project.'
        },
        dateField: {
          type: 'string',
          enum: ['createdAt', 'updatedAt', 'dueDatetime'],
          description:
            'Date column for an explicit range: createdAt, updatedAt, or dueDatetime. Defaults to updatedAt only when from or to is supplied. Use dueDatetime for questions about what is scheduled or due — a mission is scheduled by its due date, not by an execution timer. Missions with no due date are excluded from a dueDatetime range.'
        },
        from: {
          type: 'string',
          description: 'Optional inclusive ISO-8601 date/time lower bound.'
        },
        to: {
          type: 'string',
          description: 'Optional exclusive ISO-8601 date/time upper bound.'
        },
        limit: {
          type: 'number',
          description: 'Maximum result count. Defaults to 25.'
        },
        entityTypes: {
          type: 'string',
          description: 'Optional comma-separated v3 entity types: mission, objective, delivery.'
        },
        objectiveStates: {
          type: 'string',
          description: 'Optional comma-separated v3 objective states for matching objectives.'
        },
        matchesPerResult: {
          type: 'number',
          description:
            'Optional v3 child-match cap per mission (default 3, max 10; compact returns at most 2).'
        },
        detail: {
          type: 'string',
          enum: ['compact', 'full'],
          description:
            'Result detail: compact (default) keeps child navigation fields and removes child snippets/metadata; full returns the complete v3 child matches.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_list_agent_catalog',
    title: 'List agent catalog',
    description:
      'Use this to read the effective workspace agent catalog, including available models, thinking options and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description: 'Optional workspace id, slug or name.'
        },
        projectId: {
          type: 'string',
          description: 'Optional project id, slug or name to select its workspace.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_create_mission',
    title: 'Create Overlord mission',
    description:
      'Use this to create a draft mission with projectId. To intentionally create an account-owned inbox item, set unassignedToProject to true; omission of both is rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description:
            'Overlord project id, slug, or name. Required unless unassignedToProject is true.'
        },
        unassignedToProject: {
          type: 'boolean',
          description:
            'Set true only to intentionally create an account-owned inbox item instead of a project mission. Cannot be combined with projectId.'
        },
        objectiveInstructions: {
          type: 'string',
          description:
            'INSTRUCTIONS: the complete brief the executing agent receives (context, steps, done-when). Usually the LONGER of the two texts. The agent receives only this text. If the summary looks swapped with these instructions (3x longer, for example), the response carries an objective_fields_swapped warning.'
        },
        objectiveSummary: {
          type: 'string',
          description:
            'SUMMARY: a short overview for the people who decide whether to launch the objective, never sent to the executing agent. Usually the SHORTER text: one to three prose paragraphs (about 120 words) in Simplified Technical English style that open with the goal and close with the done-when sentence. No headings or numbered steps; those belong in the instructions. Omit it and Overlord writes one for long agent-written objectives. A possible swap and style issues come back as warnings; the text is stored as written.'
        },
        title: {
          type: 'string',
          description: 'Optional mission title.'
        },
        resourceKey: {
          type: 'string',
          description: 'Optional logical project resource key for the objective.'
        },
        agent: {
          type: 'string',
          description:
            'Optional agent identifier to assign to the initial objective, such as codex or claude, or manual (alias human) when a person will do it: manual takes no model and is never launched. Omitted leaves the project launch-preference default; set it here instead of appending a second objective just to name an agent.'
        },
        model: {
          type: 'string',
          description:
            'Optional model identifier for the assigned agent. Requires agent; rejected without it.'
        },
        reasoningEffort: {
          type: 'string',
          description:
            'Optional thinking level for the assigned agent. Requires agent; manual does not accept it.'
        },
        assignedTo: {
          type: 'string',
          description:
            'Optional workspace member to own the mission (workspace_users.id, profile UUID, orgid:username, bare username, or email). Rejected when the member is not in the workspace; meaningless for an unassigned inbox item.'
        },
        autoAdvance: {
          type: 'boolean',
          description:
            'When true, Overlord queues the next objective for execution after this one is delivered. Defaults to false.'
        }
      },
      required: ['objectiveInstructions'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_create_inbox_item',
    title: 'Create inbox item',
    description: 'Use this to create a private, account-owned unassigned task capture.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Inbox item title.'
        },
        objective: {
          type: 'string',
          description: 'The one objective captured in v1.'
        }
      },
      required: ['title', 'objective'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_load_mission_context',
    title: 'Load mission context',
    description:
      'Use this when the user wants to inspect one mission, its objectives, history, artifacts, or shared context. This tool draws nothing; to show the mission to the person as a card, use overlord_render_mission_cards.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Returns that objective as the current one instead of rediscovering the mission active objective — required on a mission running objectives in parallel.'
        },
        executionTargetId: {
          type: 'string',
          description:
            'Optional local execution target id for resolving sibling project resource paths.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_render_mission_cards',
    title: 'Show mission cards',
    description:
      'Use this when the person wants to SEE one or more missions, for example "show me the payroll extraction mission" or "show missions related to authentication". It draws interactive mission cards (title, display id, the project status name, live context such as the executing objective or a question waiting on the person, completed/total objective progress, and on tap the objectives with agent, model and state) and returns the same data as text and structuredContent for clients without widgets. Pass missionIds (UUIDs or display ids such as coo:1469) when you know them, or query (with optional projectId and status) to show what a mission search finds. Resolve names first: find a mission by its title with overlord_search_missions and a project by name with overlord_resolve_project; never guess ids. For a whole project board use overlord_render_project_missions instead. To only read or reason about missions without showing them, use overlord_search_missions, overlord_mission_status or overlord_load_mission_context, which draw nothing. Read-only. Missions that cannot be read are listed in missing, never dropped silently.',
    inputSchema: {
      type: 'object',
      properties: {
        missionIds: {
          type: 'array',
          minItems: 1,
          maxItems: 25,
          items: {
            type: 'string',
            description: 'Mission UUID or display id such as coo:1469.'
          },
          description:
            'Missions to show, in this order. Use for one mission or an explicit set. Cannot be combined with query.'
        },
        query: {
          type: 'string',
          description:
            'Search text; shows the missions overlord_search_missions ranks highest for it, best first. Cannot be combined with missionIds.'
        },
        projectId: {
          type: 'string',
          description:
            'With query: limit the search to one project (UUID, slug or name). An ambiguous name returns project_selection_required; ask, then retry with workspaceId.'
        },
        workspaceId: {
          type: 'string',
          description:
            'With query: workspace (id, slug or name) that narrows an ambiguous projectId.'
        },
        status: {
          type: 'string',
          description:
            'With query: comma-separated status TYPES such as execute,review (draft, next, execute, review, complete, blocked, cancelled).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'With query: most cards to show. Defaults to 10.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_render_project_missions',
    title: 'Show project missions',
    description:
      'Use this when the person wants to SEE the missions of one project, for example "show me Clear Comply", "show missions for Overlord" or "what have the agents finished?". It draws the project board stacked by what needs attention: first the review-type missions (the five most recently entered, with the full total and Show more), then every execute-type mission in board order, then every next-type mission in board order, using the project’s own status names. Each card expands to its objectives. It returns the same data as text and structuredContent for clients without widgets. Draft, complete, blocked and cancelled missions are not listed, only counted in excluded; show those with overlord_search_missions (status filter) and overlord_render_mission_cards. projectId accepts the project name as the person said it; resolve an unclear name with overlord_resolve_project first, and on project_selection_required ask which one, then retry with workspaceId. section with offset pages one section (each section reports total and nextOffset), so no mission is ever left out silently. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Project UUID, slug or name.'
        },
        workspaceId: {
          type: 'string',
          description: 'Optional workspace (id, slug or name) that narrows an ambiguous projectId.'
        },
        section: {
          type: 'string',
          enum: ['review', 'execute', 'next'],
          description: 'Only this section, to page it with offset. Omit for the whole view.'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'With section: where the page starts (a nextOffset from the last page).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Page size per section. Review defaults to 5, execute and next to 25.'
        }
      },
      required: ['projectId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_list_deliveries',
    title: 'List mission deliveries',
    description:
      "Use this to read a mission's delivered work after locating it. Returns a newest-first MissionDeliveriesDto page { items, total, limit } of normalized delivery records including summary, verification, follow-up notes, and authoritative human-action, tradeoff, risk, deferred-work, and assumption evidence; items are capped at 200 and total is the matching count before that cap. It never exposes raw delivery payloads.",
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Use a display id when that is the only identifier available.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_delivery_receipt',
    title: 'Read delivery receipt',
    description:
      'Use this to confirm whether your own deliver or record-work attempt was accepted, for example after a lost response. Give exactly one of deliveryId or operationId (with operationKind record_work for record-work). Returns the immutable accepted receipt; only the member who delivered can read it. A not-found answer does not prove a concurrent attempt failed: retry the original call with the same operationId instead of choosing a new one.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Optional mission UUID or display id the receipt must belong to.'
        },
        deliveryId: {
          type: 'string',
          description: 'Delivery id from an accepted delivery.'
        },
        operationId: {
          type: 'string',
          description: 'The operationId you sent with deliver or record-work.'
        },
        operationKind: {
          type: 'string',
          enum: ['deliver', 'record_work'],
          description: 'Namespace of operationId. Defaults to deliver.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_report_draft',
    title: 'Read report draft',
    description:
      'Use this before delivering when your session recorded draft evidence with overlord_update_session reportDraft. Returns your draft (state open, sealed or abandoned; revision; active entries; withdrawn entries when requested) and, while open, the final inspection: the normalized report deliver would seal now with exclusion warnings. Also lists abandoned drafts of the objective whose entries you may import explicitly. Read-only; drafts are provisional and never mission items.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id.'
        },
        objectiveId: {
          type: 'string',
          description: 'Objective UUID or display id such as coo:756.k7xm.'
        },
        sessionKey: {
          type: 'string',
          description: 'Session key returned by overlord_attach_session.'
        },
        draftId: {
          type: 'string',
          description:
            'Optional. Read an abandoned or sealed draft of the same objective instead of your own.'
        },
        includeWithdrawn: {
          type: 'boolean',
          description: 'Include withdrawn entries.'
        }
      },
      required: ['sessionKey'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_delivery_summary_context',
    title: 'Read delivery summary context',
    description:
      'Use this after your own accepted delivery when its mission summary was withheld or omitted. Returns the delivery publication opportunity (available, state, supersededReason), a fresh editing baseline with contentRevision and evidenceRevision, and an instruction. It grants no execution rights and works after the session ended. There is no deadline: the opportunity ends only when newer work, a follow-up or a reopen supersedes it, or it is published.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id of the delivery.'
        },
        deliveryId: {
          type: 'string',
          description: 'The accepted delivery id. Give this or publicationId.'
        },
        publicationId: {
          type: 'string',
          description: 'missionSummary.publication.id from the delivery result.'
        },
        sessionKey: {
          type: 'string',
          description:
            'The key of the session that delivered. Not needed for a record-work delivery.'
        }
      },
      required: ['missionId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_publish_delivery_summary',
    title: 'Publish delivery summary',
    description:
      'Use this once to publish a reconciled headline and summary for the whole mission, for your own accepted delivery whose summary was withheld or omitted. Read overlord_delivery_summary_context first and send its baseline contentRevision and evidenceRevision as bases. Writes only the narrative: no item closes, report fields or objective changes. On mission_summary_conflict nothing was written: reconcile from error details.missionSummary and try once more, then stop and say the summary is not updated. mission_summary_publication_superseded means newer work owns the next summary; do not deliver again or resume execution to update it.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id of the delivery.'
        },
        deliveryId: {
          type: 'string',
          description: 'The accepted delivery id. Give this or publicationId.'
        },
        publicationId: {
          type: 'string',
          description: 'missionSummary.publication.id from the delivery result.'
        },
        sessionKey: {
          type: 'string',
          description:
            'The key of the session that delivered. Not needed for a record-work delivery.'
        },
        operationId: {
          type: 'string',
          description:
            'Required retry identity for this publication: 8-128 letters, digits, ".", "_", ":" or "-". Choose it before the first call and reuse it on every retry of this publication; the same value and text after success returns the original result.'
        },
        baseContentRevision: {
          type: 'integer',
          minimum: 0,
          description: 'baseline.contentRevision from overlord_delivery_summary_context.'
        },
        baseEvidenceRevision: {
          type: 'integer',
          minimum: 0,
          description: 'baseline.evidenceRevision from overlord_delivery_summary_context.'
        },
        headline: {
          type: 'string',
          description: 'One sentence, at most 140 characters.'
        },
        summary: {
          type: 'string',
          description:
            'Markdown, at most 1,200 characters, rewritten for the whole mission to be true now. Say whether claims are implemented, tested or deployed.'
        }
      },
      required: [
        'missionId',
        'operationId',
        'baseContentRevision',
        'baseEvidenceRevision',
        'headline',
        'summary'
      ],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_project_items',
    title: 'Discover project open items',
    description:
      'Use this to discover accepted live open items in the attached session project, excluding its own mission by default. Ranks by the live objective change ledger plus explicit paths: strong full path, medium directory, weak non-generic basename, then newest delivery. Default 20, max 100; scans at most 2,000 rows with scanTruncated. query is a case-insensitive text substring, not an id lookup. Returns bounded text and at most five matched paths; ledger.captureGap suggests supplying paths. Draft observations are excluded. Restart paging after concurrent writes. Verify resolution in code before closing through overlord_close_items or delivery closeItems.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id; optional with objective display id.'
        },
        objectiveId: {
          type: 'string',
          description: 'Must match the attached session objective.'
        },
        sessionKey: {
          type: 'string',
          description: 'Live matching attached session key; ended sessions denied.'
        },
        kinds: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'string',
            enum: ['risk', 'human_action', 'suggestion']
          }
        },
        query: {
          type: 'string',
          maxLength: 200
        },
        paths: {
          type: 'array',
          maxItems: 200,
          items: {
            type: 'string',
            maxLength: 1000
          }
        },
        includeOwnMission: {
          type: 'boolean'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 20
        },
        offset: {
          type: 'integer',
          minimum: 0
        }
      },
      required: ['sessionKey'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_announcement_list',
    title: 'List contract announcements',
    description:
      'Use this before and while changing a contract rule or writing an ADR, to see what other objectives expect to change. Lists the active announcements of one board (repository resource and intended merge target branch), oldest first, with their active version and ADR claims, authors and the follow-up actions. Pass resourceKey when the project links several resources. Page until nextOffset is null.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionKey: {
          type: 'string',
          description:
            'Your live attached session key. The session’s objective is the author or reporter.'
        },
        missionId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own mission.'
        },
        objectiveId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own objective.'
        },
        targetBranch: {
          type: 'string',
          maxLength: 255,
          description: 'The intended merge target, such as main.'
        },
        resourceKey: {
          type: 'string',
          description: 'Project resource key that selects the board.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 50
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0
        }
      },
      required: ['sessionKey', 'targetBranch'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_announcement_show',
    title: 'Read an announcement thread',
    description:
      'Use this to read one announcement with every claim, active and ended, and a page of its replies, oldest first. Page the thread until thread.nextOffset is null.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionKey: {
          type: 'string',
          description:
            'Your live attached session key. The session’s objective is the author or reporter.'
        },
        missionId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own mission.'
        },
        objectiveId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own objective.'
        },
        announcementId: {
          type: 'string',
          description: 'Announcement id from list or post.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 50
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0
        }
      },
      required: ['sessionKey', 'announcementId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_announcement_post',
    title: 'Announce an expected contract change',
    description:
      'Use this to tell other objectives which contract rule you expect to change, optionally claiming a version or ADR numbers. The post and its claims are written together. announcement_claim_conflict means another post holds a value: read that post, then claim another value or post without the claim and refer to it. Send a clientRequestId so a retry returns the original post. The board is advisory and never blocks a merge.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionKey: {
          type: 'string',
          description:
            'Your live attached session key. The session’s objective is the author or reporter.'
        },
        missionId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own mission.'
        },
        objectiveId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own objective.'
        },
        targetBranch: {
          type: 'string',
          maxLength: 255,
          description: 'The intended merge target, such as main.'
        },
        resourceKey: {
          type: 'string',
          description: 'Project resource key that selects the board.'
        },
        rule: {
          type: 'string',
          maxLength: 500,
          description: 'The contract rule or section affected.'
        },
        expectedChange: {
          type: 'string',
          maxLength: 4000,
          description: 'What you expect to change.'
        },
        expectedDecision: {
          type: 'string',
          maxLength: 4000,
          description: 'The expected decision, with or without an ADR.'
        },
        versionClaims: {
          type: 'array',
          maxItems: 20,
          description: 'Versions you expect to take, at most one per version file and field.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                maxLength: 1000,
                description: 'Repository-relative path of the version file.'
              },
              field: {
                type: 'string',
                maxLength: 200,
                description: 'The field, when the file holds several versions.'
              },
              impact: {
                type: 'string',
                maxLength: 40,
                description: 'Bump classification, when the repository uses one.'
              },
              version: {
                type: 'string',
                maxLength: 100,
                description: 'Expected version, exactly as the repository writes it.'
              }
            },
            required: ['path', 'version'],
            additionalProperties: false
          }
        },
        adrClaims: {
          type: 'array',
          maxItems: 20,
          description: 'ADR numbers you expect to take.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                maxLength: 1000,
                description: 'Repository-relative ADR directory that owns the numbers.'
              },
              number: {
                type: 'integer',
                minimum: 0
              },
              title: {
                type: 'string',
                maxLength: 300,
                description: 'ADR title.'
              },
              expectedDecision: {
                type: 'string',
                maxLength: 4000,
                description: 'The decision the ADR is expected to record.'
              }
            },
            required: ['path', 'number', 'title', 'expectedDecision'],
            additionalProperties: false
          }
        },
        clientRequestId: {
          type: 'string',
          maxLength: 200,
          description: 'Your retry identity for this post.'
        }
      },
      required: ['sessionKey', 'targetBranch', 'rule', 'expectedChange'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_announcement_update',
    title: 'Update your announcement',
    description:
      'Use this to keep your own objective’s announcement true: edit its text, revise, withdraw or fulfill claims, add or replace claims, or close it once the change lands or is abandoned (which releases its remaining claims). Pass the revision you read as expectedRevision; on announcement_revision_conflict read it again.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionKey: {
          type: 'string',
          description:
            'Your live attached session key. The session’s objective is the author or reporter.'
        },
        missionId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own mission.'
        },
        objectiveId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own objective.'
        },
        announcementId: {
          type: 'string',
          description: 'Your announcement id.'
        },
        expectedRevision: {
          type: 'integer',
          minimum: 1
        },
        rule: {
          type: 'string',
          maxLength: 500,
          description: 'New affected rule or section.'
        },
        expectedChange: {
          type: 'string',
          maxLength: 4000,
          description: 'New expected change.'
        },
        expectedDecision: {
          type: 'string',
          maxLength: 4000,
          description: 'New expected decision.'
        },
        clearExpectedDecision: {
          type: 'boolean',
          description: 'Remove the expected decision. Do not combine with expectedDecision.'
        },
        versionClaims: {
          type: 'array',
          maxItems: 20,
          description: 'Versions you expect to take, at most one per version file and field.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                maxLength: 1000,
                description: 'Repository-relative path of the version file.'
              },
              field: {
                type: 'string',
                maxLength: 200,
                description: 'The field, when the file holds several versions.'
              },
              impact: {
                type: 'string',
                maxLength: 40,
                description: 'Bump classification, when the repository uses one.'
              },
              version: {
                type: 'string',
                maxLength: 100,
                description: 'Expected version, exactly as the repository writes it.'
              },
              replacesClaimId: {
                type: 'string',
                description: 'An ended claim of the same kind that this one replaces.'
              }
            },
            required: ['path', 'version'],
            additionalProperties: false
          }
        },
        adrClaims: {
          type: 'array',
          maxItems: 20,
          description: 'ADR numbers you expect to take.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                maxLength: 1000,
                description: 'Repository-relative ADR directory that owns the numbers.'
              },
              number: {
                type: 'integer',
                minimum: 0
              },
              title: {
                type: 'string',
                maxLength: 300,
                description: 'ADR title.'
              },
              expectedDecision: {
                type: 'string',
                maxLength: 4000,
                description: 'The decision the ADR is expected to record.'
              },
              replacesClaimId: {
                type: 'string',
                description: 'An ended claim of the same kind that this one replaces.'
              }
            },
            required: ['path', 'number', 'title', 'expectedDecision'],
            additionalProperties: false
          }
        },
        claimUpdates: {
          type: 'array',
          maxItems: 40,
          description:
            'Changes to existing claims. revise takes version and impact (version claim) or number, title and expectedDecision (ADR claim); withdraw and fulfill take no other field.',
          items: {
            type: 'object',
            properties: {
              claimId: {
                type: 'string',
                description: 'A claim of this announcement.'
              },
              action: {
                type: 'string',
                enum: ['revise', 'withdraw', 'fulfill']
              },
              version: {
                type: 'string',
                maxLength: 100,
                description: 'Revised version.'
              },
              impact: {
                type: 'string',
                maxLength: 40,
                description: 'Revised bump classification.'
              },
              number: {
                type: 'integer',
                minimum: 0
              },
              title: {
                type: 'string',
                maxLength: 300,
                description: 'Revised ADR title.'
              },
              expectedDecision: {
                type: 'string',
                maxLength: 4000,
                description: 'Revised ADR decision.'
              }
            },
            required: ['claimId', 'action'],
            additionalProperties: false
          }
        },
        close: {
          type: 'boolean',
          description: 'Close the announcement.'
        },
        closeNote: {
          type: 'string',
          maxLength: 1000,
          description: 'Why it closed; only with close.'
        }
      },
      required: ['sessionKey', 'announcementId', 'expectedRevision'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_announcement_flag_claim',
    title: 'Retire a stale claim with evidence',
    description:
      'Use this only when the target branch decisively shows that an active claim, yours or another objective’s, can no longer be used. It retires that reservation at once. A version claim takes reason stale, its own file and field, the observed version and a convention (semver_per_change: observed is equal or higher; repository_rule: state the rule). An ADR claim takes reason number_occupied and the committed ADR path with that exact number. If the observation is uncertain, use overlord_announcement_reply instead.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionKey: {
          type: 'string',
          description:
            'Your live attached session key. The session’s objective is the author or reporter.'
        },
        missionId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own mission.'
        },
        objectiveId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own objective.'
        },
        claimId: {
          type: 'string',
          description: 'The active claim to retire.'
        },
        expectedRevision: {
          type: 'integer',
          minimum: 1,
          description: 'The claim revision you read.'
        },
        targetCommit: {
          type: 'string',
          description: 'Full 40- or 64-character commit id of the target branch that you inspected.'
        },
        reason: {
          type: 'string',
          enum: ['stale', 'number_occupied']
        },
        evidencePath: {
          type: 'string',
          maxLength: 1000,
          description: 'The claimed version file, or the committed ADR.'
        },
        evidenceField: {
          type: 'string',
          maxLength: 200,
          description: 'The claimed field, for a version claim that has one.'
        },
        observedVersion: {
          type: 'string',
          maxLength: 100,
          description: 'Committed version, for a version claim.'
        },
        convention: {
          type: 'string',
          enum: ['semver_per_change', 'repository_rule']
        },
        repositoryRule: {
          type: 'string',
          maxLength: 2000,
          description:
            'The repository rule that makes the claimed value unusable (repository_rule only).'
        }
      },
      required: [
        'sessionKey',
        'claimId',
        'expectedRevision',
        'targetCommit',
        'reason',
        'evidencePath'
      ],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_announcement_reply',
    title: 'Reply on an announcement',
    description:
      'Use this to raise or answer a concrete conflict or question on an active announcement. Name claimId when it concerns one claim and replyingToReplyId when it answers one reply. Send a clientRequestId so a retry returns the original reply. A reply wakes no one.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionKey: {
          type: 'string',
          description:
            'Your live attached session key. The session’s objective is the author or reporter.'
        },
        missionId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own mission.'
        },
        objectiveId: {
          type: 'string',
          description: 'Optional; when sent it must be the session’s own objective.'
        },
        announcementId: {
          type: 'string',
          description: 'Announcement id.'
        },
        body: {
          type: 'string',
          maxLength: 4000,
          description: 'The reply text.'
        },
        claimId: {
          type: 'string',
          description: 'A claim of this announcement.'
        },
        replyingToReplyId: {
          type: 'string',
          description: 'The reply of this thread that you are answering.'
        },
        clientRequestId: {
          type: 'string',
          maxLength: 200,
          description: 'Your retry identity for this reply.'
        }
      },
      required: ['sessionKey', 'announcementId', 'body'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_mission_run',
    title: 'Coordinate a bounded mission run',
    description:
      'Use this to preview ordered objective IDs, worker and target assignments, queue effects and review stops. Start the accepted preview by runId. Inspect from a fresh chat or resume the named review with approveReview.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id.'
        },
        action: {
          type: 'string',
          enum: ['preview', 'start', 'inspect', 'resume']
        },
        objectiveIds: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'string'
          }
        },
        reviewAfter: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'string'
          }
        },
        parallelism: {
          type: 'integer',
          minimum: 1,
          maximum: 100
        },
        runId: {
          type: 'string',
          description: 'Durable preview/run UUID.'
        },
        approveReview: {
          type: 'string',
          description: 'Objective UUID of the completed review stop.'
        }
      },
      required: ['missionId', 'action'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_mission_status',
    title: 'Read or wait for mission status',
    description:
      'Use this to read every objective, including queue and launch blockers, responsible actors, available actions, human decision routes and worker answer delivery. Hand native approvals to a person. Reuse the cursor to check for changes or wait up to five seconds. On cursor_expired, read again without a cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id.'
        },
        cursor: {
          type: 'string',
          description: 'Opaque cursor from a previous read of this mission.'
        },
        waitMs: {
          type: 'integer',
          minimum: 0,
          maximum: 5000
        }
      },
      required: ['missionId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_mission_items',
    title: 'Read full mission items',
    description:
      'Use this to read all open items of an attached session’s mission with full text and detail (suggestion change, location, doneWhen; action command and verify). Blocking human actions come first. Returns items, total, limit, offset, truncated and nextOffset; page until nextOffset is null. If items change while paging, restart at offset 0; do not close items while paging.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id; optional with an objective display id.'
        },
        objectiveId: {
          type: 'string',
          description: 'Objective UUID or display id.'
        },
        sessionKey: {
          type: 'string',
          description: 'Attached live session key for this mission.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200
        },
        offset: {
          type: 'integer',
          minimum: 0
        }
      },
      required: ['sessionKey'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_close_items',
    title: 'Close verified mission items',
    description:
      'Use this to close verified open items of any mission in the attached session’s project as done or dismissed, with a reason, without delivering. Uses delivery closeItems rules and warnings. Returns closedItemIds and warnings; skipped entries carry recovery instructions. Repeat for more than 50 closures.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id; optional with an objective display id.'
        },
        objectiveId: {
          type: 'string',
          description: 'Objective UUID or display id.'
        },
        sessionKey: {
          type: 'string',
          description: 'Attached live session key for this mission.'
        },
        closeItems: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description:
                  'Open item id from attach, project-items or an authorized mission read.'
              },
              status: {
                type: 'string',
                enum: ['done', 'dismissed']
              },
              reason: {
                type: 'string',
                minLength: 1,
                maxLength: 280
              }
            },
            required: ['id', 'status', 'reason'],
            additionalProperties: false
          }
        }
      },
      required: ['sessionKey', 'closeItems'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_list_items',
    title: 'List live mission items',
    description:
      'Use this to triage the open risks, human actions (for example a migration to apply) and suggested objectives recorded on missions, without an attached session. Give projectId for every mission in a project, or missionId (or an objective display id) for one mission. Returns full text and detail with the source mission and objective, blocking human actions first, then newest delivery. Filter with kinds and a case-insensitive text query. Default 50, max 200; follow nextOffset until null and restart at offset 0 after closing items. Verify each item against the code or the user before deciding it with overlord_resolve_items.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description:
            'Project UUID, slug or name. Give this or missionId; with both, the mission must be in that project.'
        },
        workspaceId: {
          type: 'string',
          description: 'Workspace id, slug or name; only to answer project_selection_required.'
        },
        missionId: {
          type: 'string',
          description: 'Mission UUID or display id, to read one mission.'
        },
        objectiveId: {
          type: 'string',
          description: 'Objective display id such as coo:756.k7xm, naming its mission.'
        },
        kinds: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'string',
            enum: ['risk', 'human_action', 'suggestion']
          },
          description: 'Item kinds to return; default all. suggestion is a suggested objective.'
        },
        query: {
          type: 'string',
          maxLength: 200,
          description: 'Case-insensitive substring of the item text or detail.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 50
        },
        offset: {
          type: 'integer',
          minimum: 0
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_resolve_items',
    title: 'Resolve live mission items',
    description:
      'Use this to close open items you verified are finished or no longer relevant, without an attached session: done when the work or human action is complete, dismissed when a risk or suggested objective no longer applies (a dismissed suggestion is removed from every open list). Recorded as your own decision with the reason. Each item needs mission:update on its mission; refusals are skipped per item and never block the rest. Only open items close; an earlier decision is never overwritten. 1-50 entries per call. Returns closed and skipped [{ id, problem, currentStatus?, message }].',
    inputSchema: {
      type: 'object',
      properties: {
        closeItems: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'Open item id from overlord_list_items.'
              },
              status: {
                type: 'string',
                enum: ['done', 'dismissed']
              },
              reason: {
                type: 'string',
                minLength: 1,
                maxLength: 280,
                description: 'Why the item is finished or no longer applies, naming the evidence.'
              }
            },
            required: ['id', 'status', 'reason'],
            additionalProperties: false
          }
        }
      },
      required: ['closeItems'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_render_human_action_items',
    title: 'Show what needs a person',
    description:
      'Use this when the person wants to SEE what needs them, for example "what needs my attention?", "what do I need to do for Clear Comply?" or "anything blocking on the payroll mission?". It draws an interactive list of open human actions (from deliveries) and open question or choice requests from agents, across all the person’s projects by default, or one project (projectId) or one mission (missionId). Risks and suggested objectives are never listed. Order: blocking human actions first, then questions and choices, then the rest, newest first. Each row has the action or question, kind, the backend category, blocking, reason, command, verify, link and its project, mission, objective and report time. In the widget the person can tick rows to share them with you: the ticked ids arrive as model context (or as a message when they tap Ask agent about these); act on those ids without asking the person to repeat them. Ticking never resolves anything. Resolving is explicit: Mark done or Dismiss calls overlord_resolve_items after an in-place confirmation, Undo calls overlord_restore_items, and an answer to a question or choice calls overlord_answer_request. Do not call those yourself unless the person asks you to. It returns the same list as text and structuredContent for clients without widgets. filter (all, blocking, questions) and offset page the list; counts cover the whole scope. Read-only. To only read items without showing them, use overlord_list_items, which draws nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description:
            'Optional: only this project (UUID, slug or name as the person said it). An ambiguous name returns project_selection_required; ask, then retry with workspaceId. Omit for every project.'
        },
        workspaceId: {
          type: 'string',
          description: 'Optional workspace (id, slug or name) that narrows an ambiguous projectId.'
        },
        missionId: {
          type: 'string',
          description: 'Optional: only this mission (UUID or display id such as coo:1469).'
        },
        filter: {
          type: 'string',
          enum: ['all', 'blocking', 'questions'],
          description:
            'all (default), blocking (blocking human actions only) or questions (questions and choices only).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Rows per page. Defaults to 25.'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Where the page starts (a nextOffset from the last page).'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_restore_items',
    title: 'Reopen resolved mission items',
    description:
      'Use this to undo a resolution: reopen items that were marked done or dismissed, for example when the person taps Undo or says an item was closed by mistake. Only when the person asks. Recorded as the person’s own change. Each item needs mission:update on its mission; refusals are skipped per item and never block the rest. An item that is already open is returned unchanged; an item a newer delivery replaced (superseded) cannot be reopened. 1-50 ids per call. Returns restored [{ id, kind, status, changed, missionId }] and skipped [{ id, problem: not_found|forbidden|superseded|duplicate, currentStatus?, message }].',
    inputSchema: {
      type: 'object',
      properties: {
        itemIds: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'string',
            description: 'Item id from overlord_resolve_items or overlord_list_items.'
          }
        }
      },
      required: ['itemIds'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_answer_request',
    title: 'Answer an agent question',
    description:
      'Use this to answer an open question or choice request from an agent, as the person, when the person tells you the answer (or taps it in the Human Action Items widget). Never answer on your own judgement. Pass the requestId and the revision you last read (from overlord_render_human_action_items), and optionId (one of the request’s options) or text (only when the request allows free text). The answer is sent to the waiting agent session. Refusals: agent_request_conflict (409) when the request changed since you read it (re-read and ask again); request_not_deliverable (409) when the agent session can no longer receive an answer; invalid_resolution (400) for an unknown option or free text the request does not allow; request_not_found (404). Returns { resolved, request }: resolved is false when someone else answered or the request was released first; request is the current request with its delivery state.',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: {
          type: 'string',
          description: 'Open question or choice request id.'
        },
        expectedRevision: {
          type: 'integer',
          minimum: 0,
          description: 'The request revision you read; a stale value is refused.'
        },
        optionId: {
          type: 'string',
          description: 'The chosen option id.'
        },
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 4000,
          description: 'A typed answer, only when the request allows free text.'
        }
      },
      required: ['requestId', 'expectedRevision'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_changes',
    title: 'List objective file changes',
    description:
      'Use this to read the synchronized changed-file evidence of one objective across every session, resource, and device. Returns ObjectiveFileChangesDto { scope: "server_objective", items, total, limit, truncated, capture }: compact rows (resourceKey, filePath, source declared_edit | agent_declared | null for unknown, observedAt, hookHealth) ordered by resource then path and capped at 200, total as the pre-cap count, and persisted capture diagnostics with warnings, plus instruction (how to declare missed paths) when a warning needs action. It never includes unsynchronized local evidence, needs no attached session, and does not mutate anything.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Required objective UUID or display id such as coo:756.k7xm. An objective that does not belong to missionId is rejected.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_launch_objective',
    title: 'Launch objective execution',
    description:
      'Use this only when the user explicitly asks to start a particular objective. It queues the normal Overlord execution request; it does not attach this MCP agent to perform the work. The objective must be launchable, its workspace must authorize execution, and an existing active request is returned instead of duplicated. Manual (human) objectives cannot be launched; reassign an agent with overlord_update_objective first.',
    inputSchema: {
      type: 'object',
      properties: {
        objectiveId: {
          type: 'string',
          description: 'Objective UUID or display id such as coo:756.k7xm.'
        },
        agent: {
          type: 'string',
          description:
            'Agent identifier to launch, such as codex or claude. manual/human is rejected: a person does those objectives.'
        },
        model: {
          type: 'string',
          description: 'Optional model identifier to snapshot onto the execution request.'
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning-effort setting to snapshot onto the execution request.'
        },
        executionTargetId: {
          type: 'string',
          description:
            "Optional eligible execution target id. Omit to use the project's normal target selection."
        }
      },
      required: ['objectiveId', 'agent'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_reorder_objectives',
    title: 'Reorder draft objectives',
    description:
      "Use this only when the user explicitly asks to change the order of one mission's unstarted objectives. Supply every draft and submitted objective UUID exactly once, in the complete desired top-to-bottom order; launching, active, and completed objectives keep their positions and cannot be listed. A stale set is rejected; reload and retry.",
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID.'
        },
        orderedObjectiveIds: {
          type: 'array',
          description:
            'Complete desired top-to-bottom UUID order of every objective currently in the draft or submitted state.',
          items: {
            type: 'string',
            description: 'Draft or submitted objective UUID.'
          }
        }
      },
      required: ['missionId', 'orderedObjectiveIds'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_add_objectives',
    title: 'Add objectives',
    description:
      'Use this only when the user explicitly asks to append draft objectives to an existing mission.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Used only to supply missionId when it is omitted; the new objectives are appended to that objective mission.'
        },
        objectives: {
          type: 'array',
          description:
            'Objective objects with instructions (the complete brief for the executing agent) and optional summary (a short overview for people), title, agent/model launch selection, resourceKey, and autoAdvance.',
          items: {
            type: 'object',
            properties: {
              instructions: {
                type: 'string',
                description:
                  'INSTRUCTIONS: the complete brief the executing agent receives (context, steps, done-when). Usually the LONGER of the two texts. The agent receives only this text. If the summary looks swapped with these instructions (3x longer, for example), the response carries an objective_fields_swapped warning.'
              },
              title: {
                type: 'string',
                description: 'Optional objective title.'
              },
              summary: {
                type: 'string',
                description:
                  'SUMMARY: a short overview for the people who decide whether to launch the objective, never sent to the executing agent. Usually the SHORTER text: one to three prose paragraphs (about 120 words) in Simplified Technical English style that open with the goal and close with the done-when sentence. No headings or numbered steps; those belong in the instructions. Omit it and Overlord writes one for long agent-written objectives. A possible swap and style issues come back as warnings; the text is stored as written.'
              },
              agent: {
                type: 'string',
                description:
                  'Optional agent identifier to assign to this objective, such as codex or claude, or manual (alias human) when a person will do it: manual takes no model and is never launched.'
              },
              model: {
                type: 'string',
                description: 'Optional model identifier for this objective. Requires agent.'
              },
              resourceKey: {
                type: 'string',
                description: 'Optional logical project resource key.'
              },
              autoAdvance: {
                type: 'boolean',
                description:
                  'When true, Overlord queues the next objective for execution after this one is delivered. Defaults to false.'
              }
            },
            required: [],
            additionalProperties: false
          }
        }
      },
      required: ['objectives'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_update_mission_due_date',
    title: 'Update mission due date',
    description:
      'Use this to set, change, or remove a mission due date. Provide either dueDatetime or clearDueDate set to true. Requires mission:update. Clearing the due date preserves any linked schedule.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description: 'Mission UUID or workspace display id.'
        },
        dueDatetime: {
          type: 'string',
          description: 'ISO-8601 due date and time to set.'
        },
        clearDueDate: {
          type: 'boolean',
          description: 'Set true to remove the due date.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_update_objective',
    title: 'Update objective',
    description:
      'Use this to rewrite an objective title in any state, turn auto-advance on or off, edit instruction text or the human-facing summary on a draft objective, request a generated summary on a draft objective, and/or reassign the objective to another agent or to a person (agent manual, alias human).',
    inputSchema: {
      type: 'object',
      properties: {
        objectiveId: {
          type: 'string',
          description: 'Objective UUID or display id.'
        },
        title: {
          type: 'string',
          description:
            'Replacement objective title. An empty string clears the custom title and restores instruction-derived presentation.'
        },
        autoAdvance: {
          type: 'boolean',
          description:
            'When true, Overlord queues the next objective after this one is delivered. When false, delivery waits for approval.'
        },
        instructionText: {
          type: 'string',
          description:
            'Replacement INSTRUCTIONS: the complete brief the executing agent receives. Allowed only when the objective is in draft state; blank clears the text.'
        },
        summary: {
          type: 'string',
          description:
            'Replacement SUMMARY: a short overview for people, never sent to the executing agent; allowed only when the objective is in draft state: one to three short prose paragraphs in Simplified Technical English style that open with the goal and close with the done-when sentence. An empty string removes the summary; Overlord then writes none until a person selects Summarize. When a person has removed the summary, your text is not stored and a summary_suppressed warning is returned. A summary that looks swapped with the instructions returns an objective_fields_swapped warning.'
        },
        summaryRequest: {
          type: 'string',
          enum: ['summarize', 'regenerate', 'retry'],
          description:
            'Ask Overlord to write the summary (summarize/regenerate) or to retry a failed generation (retry). Allowed only in draft state and only for instructions of at least 280 characters. Refused with summary_suppressed when a person removed the summary: only a person can turn summaries back on. Cannot be combined with summary.'
        },
        agent: {
          type: 'string',
          description:
            'Agent to assign, such as codex or claude, or manual (alias human) so a person does the objective instead of an agent. Manual objectives are never launched and the Run Queue holds them until an agent is assigned. Changing agent clears any model or reasoning effort not passed alongside it, so send all three together (the agent’s defaultModel and defaultReasoningEffort from the catalog when the person names only the agent).'
        },
        model: {
          type: 'string',
          description:
            'Optional model identifier for the agent named in agent. Requires agent; rejected for manual. Must be a model the workspace agent catalog lists for that agent (overlord_render_queue or overlord_list_agent_catalog), else 400 unknown_model.'
        },
        reasoningEffort: {
          type: 'string',
          description:
            'Optional reasoning-effort setting for the agent named in agent. Requires agent; rejected for manual. Must be one of the reasoningOptions of the model (the one sent, else the agent’s default model), else 400 unsupported_reasoning_effort.'
        },
        expectedRevision: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional: the objective revision you last read (from overlord_render_queue). When the objective changed since, the write is refused with 409 objective_conflict and details { revision, assignedAgent, model, reasoningEffort }; re-read and ask again.'
        }
      },
      required: ['objectiveId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_delete_missions',
    title: 'Delete missions',
    description:
      'Use this only after showing the resolved mission list to the user and receiving an affirmative response. Soft-deletes one to 100 missions atomically; any missing, duplicate, deleted, or unauthorized target rejects the entire request. Deleting a mission also soft-deletes its live objectives.',
    inputSchema: {
      type: 'object',
      properties: {
        missionIds: {
          type: 'array',
          description: 'One to 100 unique mission UUIDs or display IDs to delete.',
          items: {
            type: 'string',
            description: 'Mission UUID or workspace display ID.'
          }
        },
        confirm: {
          type: 'boolean',
          description:
            'Must be true only after the user has reviewed the resolved mission list and affirmatively approved deletion.'
        }
      },
      required: ['missionIds', 'confirm'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_delete_objectives',
    title: 'Delete objectives',
    description:
      'Use this only after showing the resolved objective list to the user and receiving an affirmative response. Soft-deletes one to 100 objectives atomically; any missing, duplicate, deleted, or unauthorized target rejects the entire request. Deleting an objective also removes its live Run Queue membership.',
    inputSchema: {
      type: 'object',
      properties: {
        objectiveIds: {
          type: 'array',
          description: 'One to 100 unique objective UUIDs or display IDs to delete.',
          items: {
            type: 'string',
            description: 'Objective UUID or display ID.'
          }
        },
        confirm: {
          type: 'boolean',
          description:
            'Must be true only after the user has reviewed the resolved objective list and affirmatively approved deletion.'
        }
      },
      required: ['objectiveIds', 'confirm'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_render_queue',
    title: 'Show the Objective Queue',
    description:
      'Use this when the person wants to SEE queued objective executions, for example "show me objectives queued up in Clear Comply", "show all queued objectives" or "what is running next?". It draws the Run Queues of one project (projectId, as the person said it) or of every project with queued work (omit projectId), in authoritative execution order. Each row has its queue position, objective, mission, state (waiting, blocked with the reason, dispatched, running) and the objective’s agent, model and thinking level with inline menus. Agent, model and reasoning effort live on the OBJECTIVE: the dispatcher reads them when it dispatches the entry, so a change applies to the next run. A dispatched or running row is locked and shows the settings its run uses. The result also carries each workspace’s agent catalog (agents, models, per-model reasoningOptions, defaultModel, defaultReasoningEffort, reasoningLabel), each objective’s revision, and whether the caller may edit settings or manage the queue. For a request such as "set everything to high thinking", "switch the first three to Codex" or "move the payroll objective to the top": read this view, then call overlord_update_objective once per objective (always agent, model and reasoningEffort together, values from the catalog, expectedRevision from the row; skip dispatched and running rows), or overlord_reorder_run_queue with the whole order, then call overlord_render_queue again to show the result. Only change settings or order when the person explicitly asks; for "which objectives need a more powerful model?" recommend from the rows and change nothing. In the widget the person changes settings, reorders with up and down, and removes an entry with confirmation; those writes go through overlord_update_objective, overlord_reorder_run_queue and overlord_queue_objective. Returns the same queue as text and structuredContent for clients without widgets. Read-only. To read queue order without drawing anything, use overlord_list_run_queues.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description:
            'Optional: only this project (UUID, slug or name as the person said it). An ambiguous name returns project_selection_required; ask, then retry with workspaceId. Omit for every project with queued work.'
        },
        workspaceId: {
          type: 'string',
          description: 'Optional workspace (id, slug or name) that narrows an ambiguous projectId.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_list_run_queues',
    title: 'List Run Queues',
    description:
      "Use this to read a project's authoritative Run Queues before adding, moving, removing, or bulk-reordering entries. Compact detail is the default and includes ordering and blocking state; request full for the complete ProjectRunQueuesDto.",
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Optional project UUID, slug, or name.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Optional objective UUID or display id; derives the project when projectId is omitted.'
        },
        missionId: {
          type: 'string',
          description:
            'Optional mission UUID or display id; derives the project when projectId is omitted.'
        },
        queue: {
          type: 'string',
          description: 'Optional Run Queue UUID or unambiguous name to return by itself.'
        },
        detail: {
          type: 'string',
          enum: ['compact', 'full'],
          description:
            'Result detail: compact (default) returns queue ordering state; full returns the raw ProjectRunQueuesDto.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_reorder_run_queue',
    title: 'Reorder Run Queue entries',
    description:
      'Use this only when the user explicitly asks to reorder every entry in one Run Queue. Supply every live entry exactly once, using entry UUIDs, objective UUIDs, or objective display ids. Running and dispatched entries cannot move. On a mismatch, the error returns the current order; re-read the queue and retry.',
    inputSchema: {
      type: 'object',
      properties: {
        queue: {
          type: 'string',
          description: 'Run Queue UUID or unambiguous name.'
        },
        orderedObjectives: {
          type: 'array',
          description:
            'Complete desired top-to-bottom entry order. Each item may be an entry UUID, objective UUID, or objective display id.',
          items: {
            type: 'string',
            description: 'Run Queue entry UUID, objective UUID, or objective display id.'
          }
        },
        projectId: {
          type: 'string',
          description: 'Optional project UUID, slug, or name; disambiguates queue names.'
        }
      },
      required: ['queue', 'orderedObjectives'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_queue_objective',
    title: 'Queue objective',
    description:
      'Use this only when the user explicitly asks to add, move, or remove an objective in the project Run Queue. Queue membership is target-neutral and sequences delivery-driven launches; it does not directly launch the objective. Adding an objective also queues every not-yet-started objective after it in the mission; a removed objective moves to the end of its mission.',
    inputSchema: {
      type: 'object',
      properties: {
        objectiveId: {
          type: 'string',
          description: 'Objective UUID or display id such as coo:756.k7xm.'
        },
        queue: {
          type: 'string',
          description: 'Optional Run Queue UUID or unambiguous queue name.'
        },
        after: {
          type: 'string',
          description:
            'Optional queued predecessor entry id, objective UUID, or objective display id. Its queue is used when queue is omitted.'
        },
        front: {
          type: 'boolean',
          description: 'When true, place this objective first in the selected queue.'
        },
        position: {
          type: 'number',
          description: 'Optional one-based insertion position in the selected queue.'
        },
        remove: {
          type: 'boolean',
          description:
            'When true, remove this objective from the Run Queue instead of adding or moving it.'
        }
      },
      required: ['objectiveId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_manage_run_queue',
    title: 'Manage Run Queues',
    description:
      "Use this only when the user explicitly asks to create, rename, pause, resume, delete, or reorder the project's Run Queue definitions, or to retry one held queue entry. The queue-definition actions are administrative project-configuration and require a full-scope token; adding, moving, or removing objectives inside a queue uses overlord_queue_objective and overlord_reorder_run_queue instead.",
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'delete', 'reorder_queues', 'retry_entry'],
          description:
            "create a queue, update (rename/pause/resume) one, delete one, reorder the queue definitions, or retry_entry to clear one held entry's hold and attempt budget so the dispatcher tries it again."
        },
        projectId: {
          type: 'string',
          description: 'Project UUID, slug, or name. Required for create and reorder_queues.'
        },
        queue: {
          type: 'string',
          description: 'Run Queue UUID or unambiguous name. Required for update and delete.'
        },
        name: {
          type: 'string',
          description: 'New queue name for create, or the replacement name for update.'
        },
        paused: {
          type: 'boolean',
          description: 'update only: true pauses dispatching from the queue, false resumes it.'
        },
        moveEntriesTo: {
          type: 'string',
          description:
            'delete only: destination queue UUID or unambiguous name. Required when the queue still holds entries.'
        },
        entry: {
          type: 'string',
          description:
            'retry_entry only: entry UUID, objective UUID, or objective display id. One of entry or objectiveId is required.'
        },
        objectiveId: {
          type: 'string',
          description:
            'retry_entry only: objective UUID or display id whose live entry should be retried.'
        },
        orderedQueues: {
          type: 'array',
          description:
            'reorder_queues only: every live queue exactly once, top to bottom, by UUID or unambiguous name. The default queue must stay first.',
          items: {
            type: 'string',
            description: 'Run Queue UUID or unambiguous name.'
          }
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_attach_session',
    title: 'Attach to mission',
    description:
      'Use this only after the user asks the connected agent to begin work on a mission. It opens an MCP-hosted session for later updates and delivery. Returns compact objectives and current-objective directives (newest 10); full history is available through load mission context. Pass objectiveId when the caller already knows which objective to execute so attach does not rediscover another one.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Pins attach to that objective, and supplies missionId when it is omitted.'
        },
        agent: {
          type: 'string',
          description: 'Agent identifier. Defaults to __OVERLORD_ADAPTER_KEY__.'
        },
        model: {
          type: 'string',
          description: 'Optional model identifier.'
        },
        executionTargetId: {
          type: 'string',
          description:
            'Optional local execution target id for resolving sibling project resource paths.'
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_update_session',
    title: 'Update mission session',
    description:
      'Use this only to post the user-requested work update, alert, decision, or discussion summary to an attached mission session.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Supplies missionId when it is omitted; the session key still determines which objective the event lands on.'
        },
        sessionKey: {
          type: 'string',
          description: 'Session key returned by overlord_attach_session.'
        },
        summary: {
          type: 'string',
          description: 'Update text. Optional when reportDraft is sent.'
        },
        phase: {
          type: 'string',
          description: 'Optional protocol phase.'
        },
        eventType: {
          type: 'string',
          description: 'Optional event type. Defaults to update.'
        },
        declaredPaths: {
          type: 'array',
          description:
            'Optional paths written by shell commands, generators, or scripts that native capture could not name. Recorded as agent_declared evidence; never an exhaustive list.',
          items: {
            type: 'string',
            description:
              'Canonical repository-relative path. Deleted and renamed paths (both endpoints) are valid.'
          }
        },
        reportDraft: {
          type: 'object',
          properties: {
            operationId: {
              type: 'string',
              description:
                'Required. Your id for this batch (8-128 letters, digits, ".", "_", ":" or "-"). Choose it before the first call and send the same value on every retry of this batch; the server then returns the original receipt instead of applying it again, even after later batches or delivery.'
            },
            expectedRevision: {
              type: 'integer',
              minimum: 0,
              description:
                'The draft revision you last saw: 0 before your first batch, then reportDraft.revision from the previous result or overlord_report_draft. A stale value applies nothing and fails with report_draft_conflict carrying the fresh draft.'
            },
            operations: {
              type: 'array',
              maxItems: 50,
              description:
                '1-50 operations, at most one per entryId. At most 12 active entries per kind.',
              items: {
                type: 'object',
                properties: {
                  op: {
                    type: 'string',
                    enum: ['upsert', 'withdraw', 'import']
                  },
                  entryId: {
                    type: 'string',
                    description:
                      'Your stable id for one observation (1-100 letters, digits, ".", "_", ":" or "-"). Upsert the same id to amend it; its kind never changes.'
                  },
                  kind: {
                    type: 'string',
                    enum: ['human_action', 'tradeoff', 'known_risk', 'deferred_work', 'assumption'],
                    description: 'upsert only.'
                  },
                  content: {
                    type: 'object',
                    additionalProperties: true,
                    description:
                      'upsert only. human_action, tradeoff and deferred_work use the deliver item shapes (humanActions, tradeoffsMade, deferredWork); known_risk and assumption use { text }. A known_risk follows the deliver knownRisks rules: only a credible, consequential failure that could change whether the PM ships, narrows the rollout, or prioritizes follow-up.'
                  },
                  reason: {
                    type: 'string',
                    description:
                      'withdraw only. Why the observation no longer applies, at most 280 characters.'
                  },
                  sourceDraftId: {
                    type: 'string',
                    description:
                      'import only. An abandoned draft of this objective (from overlord_report_draft abandoned[]).'
                  },
                  sourceEntryId: {
                    type: 'string',
                    description: 'import only. The active entry of that draft to copy.'
                  }
                },
                required: ['op'],
                additionalProperties: false
              }
            }
          },
          required: ['operationId', 'expectedRevision', 'operations'],
          additionalProperties: false,
          description:
            'Optional, opt-in provisional report evidence for this session (ADR 0078). Batch discoveries instead of reporting after every tool call. Draft entries never become mission items, obligations or badges; deliver seals them into the accepted report.'
        }
      },
      required: ['sessionKey'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_deliver_session',
    title: 'Deliver mission session',
    description:
      'Use this only when the user-requested mission work is complete. It delivers the attached session with an explicit summary, optional declared shell/script output paths, and optional authoritative human-action/tradeoff evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Supplies missionId when it is omitted; the session key still determines which objective is delivered.'
        },
        sessionKey: {
          type: 'string',
          description: 'Session key returned by overlord_attach_session.'
        },
        summary: {
          type: 'string',
          description: 'Delivery summary.'
        },
        artifacts: {
          type: 'array',
          description:
            'Optional mission artifacts to persist with this delivery. Each artifact has type, label, optional content, and optional HTTP(S) url.',
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                description:
                  'Artifact type, such as note, next_steps, test_results, decision, migration, or url.'
              },
              label: {
                type: 'string',
                description: 'Human-facing artifact label.'
              },
              content: {
                type: 'string',
                description: 'Optional text or Markdown content.'
              },
              url: {
                type: 'string',
                description: 'Optional HTTP(S) URL.'
              }
            },
            required: ['type', 'label'],
            additionalProperties: false
          }
        },
        declaredPaths: {
          type: 'array',
          description:
            'Optional paths written by shell commands, generators, or scripts that native capture could not name. Recorded as agent_declared evidence; never an exhaustive list and never required.',
          items: {
            type: 'string',
            description:
              'Canonical repository-relative path. Deleted and renamed paths (both endpoints) are valid.'
          }
        },
        humanActions: {
          type: 'array',
          description:
            'Concrete actions a human must perform outside completed agent work. Exclude Git operations and routine review/testing. Each item is read on its own from the delivery card, so give every one an action, reason, and category, plus command, verify, and link whenever they exist. Vague: { action: "Set up the env var for Gemini." }. Good: { action: "Add GEMINI_API_KEY to the production backend service on Railway.", reason: "Compose falls back to the raw summary without it.", category: "environment", command: "railway variables set GEMINI_API_KEY=<key> --service backend", verify: "The next delivery card shows a composed presentation.", link: ".env.example" }.',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                description:
                  'Required. One imperative sentence naming what to do, where, and with which value.'
              },
              reason: {
                type: 'string',
                description:
                  'Expected. Why the step is needed and what stays broken until it is done.'
              },
              category: {
                type: 'string',
                description:
                  'Expected. environment, database, deployment, codegen, packaging, external_service, or other.'
              },
              blocking: {
                type: 'boolean',
                description: 'True when the delivered work does not function until this is done.'
              },
              command: {
                type: 'string',
                description:
                  'The exact command, setting name, or value to apply, verbatim; placeholders in <angle brackets>.'
              },
              verify: {
                type: 'string',
                description:
                  'How the operator confirms it worked: a command, a URL, or the state to observe.'
              },
              link: {
                type: 'string',
                description:
                  'An HTTP(S) URL or repository-relative file path relevant to the action. No other URI schemes.'
              }
            },
            required: ['action'],
            additionalProperties: false
          }
        },
        tradeoffsMade: {
          type: 'array',
          description: 'Implementation decisions and why the chosen approach was preferred.',
          items: {
            type: 'object',
            properties: {
              decision: {
                type: 'string',
                description: 'The chosen implementation decision.'
              },
              alternativesConsidered: {
                type: 'array',
                items: {
                  type: 'string',
                  description: 'Alternative considered.'
                }
              },
              rationale: {
                type: 'string',
                description: 'Why this approach was chosen.'
              },
              impact: {
                type: 'string',
                description: 'Resulting limitation or consequence.'
              }
            },
            required: [],
            additionalProperties: false
          }
        },
        knownRisks: {
          type: 'array',
          description:
            'Known risks are only credible, consequential failures the delivered change creates or materially increases: a functional regression or data loss; a security or authorization issue, including an intentional change to who can access or modify something, or to which identity or permissions govern an action, that merits review; or a meaningful performance, capacity, or operating-cost regression under realistic workloads. Report one only if knowing it could change whether the PM ships, narrows the rollout, or prioritizes follow-up. Each entry concisely says what could happen, who or what is affected, what makes it plausible, whether it was observed or inferred, and what decision or follow-up it warrants. An empty list is normal and correct when nothing qualifies. Routine verification gaps (a suite you did not run) belong in the summary’s verification notes and rollout steps in humanActions; list them as risks only when they point to a specific, credible, consequential failure. Skip generic caveats and speculative scenarios without a concrete failure path. Not a risk: "The Postgres conformance suite was not run locally." (a verification note for the summary). Risk: "Inferred from the migration: the new index build takes a write lock on mission_items, so on production-sized tables delivery writes can stall for minutes while it runs. Decide whether to ship it as a concurrent build or schedule it off-peak." Not a risk: "Run the new migration before deploying." (a humanActions step). Risk: "Inferred: the backend now writes the new non-null review_state column, so if it deploys before the migration runs every delivery write fails until the migration lands. Gate the rollout on migrating first, or make the column nullable." Report (intentional permission expansion): "Intentional, observed in tests: workspace members, not only admins, can now delete project webhooks, in every workspace. Confirm this expansion before rollout or restrict it to admins."',
          items: {
            type: 'string',
            description:
              'One risk: what could happen, who or what is affected, why it is plausible, observed or inferred, and the decision or follow-up it warrants.'
          }
        },
        deferredWork: {
          type: 'array',
          description:
            'Each deferredWork item is one recommended objective outside this mission. Be very concise. title names the work in an imperative phrase. change states only the specific change that is needed. location says where to find it in the code: the file, function, component, or command. doneWhen states the observable result in one sentence. Do not add instructions on how to do the work, background, or rationale. The operator turns the item into an objective or a mission as written, so it must read as a task, not as a note. Omit work already queued as later objectives of this mission, leftover current-objective work, and human follow-up (those belong in humanActions). Vague: { title: "Fix flaky test", change: "The sync worker has a flaky test.", location: "backend", doneWhen: "It passes." }. Good: { title: "Advance the fake clock before the second retry", change: "The test asserts the retry fired but never advances the fake clock between attempts, so it passes or fails on real time.", location: "backend/sync-worker.test.ts › retries after a 503", doneWhen: "The test passes 20 consecutive runs with the fake clock driving both attempts." }.',
          items: {
            type: 'object',
            properties: {
              title: {
                type: 'string',
                description: 'Required. The work as an imperative phrase, at most 80 characters.'
              },
              change: {
                type: 'string',
                description:
                  'Required. The specific change that is needed, one or two sentences, at most 400 characters.'
              },
              location: {
                type: 'string',
                description:
                  'Required. Where to find it: file, function, component, or command, at most 200 characters.'
              },
              doneWhen: {
                type: 'string',
                description:
                  'Required. The observable result in one sentence, at most 200 characters.'
              }
            },
            required: ['title', 'change', 'location', 'doneWhen'],
            additionalProperties: false
          }
        },
        assumptions: {
          type: 'array',
          items: {
            type: 'string',
            description: 'Material implementation assumption.'
          }
        },
        missionSummary: {
          type: 'object',
          properties: {
            baseContentRevision: {
              type: 'integer',
              minimum: 0,
              description:
                'missionSummary.contentRevision from attach. Required with headline and summary. If it is stale, the delivery is still accepted and your headline and summary are withheld.'
            },
            baseEvidenceRevision: {
              type: 'integer',
              minimum: 0,
              description:
                'missionSummary.evidenceRevision from attach. Without it, or if other accepted work changed the mission since, the delivery is still accepted and your headline and summary are withheld.'
            },
            headline: {
              type: 'string',
              description: 'One sentence, at most 140 characters. Send together with summary.'
            },
            summary: {
              type: 'string',
              description:
                'Markdown, at most 1,200 characters, rewritten to be true now: what the mission provides and why it matters, current limits, then what a person must do. Say whether claims are implemented, tested or deployed. Do not restate open actions or suggestions.'
            },
            closeItems: {
              type: 'array',
              maxItems: 50,
              description:
                'Open items of this mission (ids from the attach baseline openItems) that you checked are addressed (done) or no longer apply (dismissed). Unknown, foreign or already-closed ids are skipped with a warning.',
              items: {
                type: 'object',
                properties: {
                  id: {
                    type: 'string',
                    description: 'Item id from missionSummary.openItems.'
                  },
                  status: {
                    type: 'string',
                    enum: ['done', 'dismissed']
                  },
                  reason: {
                    type: 'string',
                    description: 'Required. Why, at most 280 characters. Shown to people.'
                  }
                },
                required: ['id', 'status', 'reason'],
                additionalProperties: false
              }
            }
          },
          required: [],
          additionalProperties: false,
          description:
            'Optional agent-written mission summary for people: a replacement headline and summary based on the attach baseline, and open items to close. Nothing else writes it. Stale or absent prose never rejects the delivery: missionSummary.publication and instruction then say how to publish once with overlord_publish_delivery_summary.'
        },
        operationId: {
          type: 'string',
          description:
            'Optional retry identity for this delivery: 8-128 letters, digits, ".", "_", ":" or "-". Choose it yourself before the first call and send the same value on every retry of this attempt (for example after a timeout or lost response); the server then returns the original result instead of delivering again. The same value with a different request is refused with delivery_operation_conflict. Without it, retries are not deduplicated (a second delivery of the session is still refused).'
        },
        reportDraft: {
          type: 'object',
          properties: {
            expectedRevision: {
              type: 'integer',
              minimum: 0,
              description:
                'The draft revision from your last overlord_report_draft read or update result.'
            },
            operations: {
              type: 'array',
              maxItems: 50,
              description:
                'Optional final draft operations applied before sealing (same shapes as overlord_update_session; no batch operationId: operationId above identifies this delivery).',
              items: {
                type: 'object',
                properties: {
                  op: {
                    type: 'string',
                    enum: ['upsert', 'withdraw', 'import']
                  },
                  entryId: {
                    type: 'string',
                    description:
                      'Your stable id for one observation (1-100 letters, digits, ".", "_", ":" or "-"). Upsert the same id to amend it; its kind never changes.'
                  },
                  kind: {
                    type: 'string',
                    enum: ['human_action', 'tradeoff', 'known_risk', 'deferred_work', 'assumption'],
                    description: 'upsert only.'
                  },
                  content: {
                    type: 'object',
                    additionalProperties: true,
                    description:
                      'upsert only. human_action, tradeoff and deferred_work use the deliver item shapes (humanActions, tradeoffsMade, deferredWork); known_risk and assumption use { text }. A known_risk follows the deliver knownRisks rules: only a credible, consequential failure that could change whether the PM ships, narrows the rollout, or prioritizes follow-up.'
                  },
                  reason: {
                    type: 'string',
                    description:
                      'withdraw only. Why the observation no longer applies, at most 280 characters.'
                  },
                  sourceDraftId: {
                    type: 'string',
                    description:
                      'import only. An abandoned draft of this objective (from overlord_report_draft abandoned[]).'
                  },
                  sourceEntryId: {
                    type: 'string',
                    description: 'import only. The active entry of that draft to copy.'
                  }
                },
                required: ['op'],
                additionalProperties: false
              }
            }
          },
          required: ['expectedRevision'],
          additionalProperties: false,
          description:
            'Required when this session recorded a report draft: read overlord_report_draft first, then send its revision. Without it, or with a stale revision, nothing is delivered (report_draft_conflict). Active entries become the accepted report, followed by humanActions/tradeoffsMade/knownRisks/deferredWork/assumptions items that match no entry; amend or remove entries by entryId, not by omission. More than 12 items of a kind is refused, never truncated.'
        }
      },
      required: ['sessionKey', 'summary'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_add_artifact',
    title: 'Add mission artifact',
    description:
      'Use this to create a mission artifact during a turn without delivering — for example a plan, notes, decision, or URL the reviewer should see while work continues. Provide type, label, and at least one of contentText or externalUrl. Optional sessionKey stamps session/objective provenance. Revise later with overlord_update_artifact. Delivery may still attach more artifacts.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Stamps objective provenance when no live sessionKey is available; sessionKey wins when both are given.'
        },
        type: {
          type: 'string',
          description: 'Artifact type: test_results, next_steps, note, url, decision, or migration.'
        },
        label: {
          type: 'string',
          description: 'Human-facing label for the artifact.'
        },
        contentText: {
          type: 'string',
          description: 'Optional Markdown/text content.'
        },
        externalUrl: {
          type: 'string',
          description: 'Optional HTTP(S) URL.'
        },
        sessionKey: {
          type: 'string',
          description:
            'Optional live session key from attach; stamps session/objective provenance when present.'
        }
      },
      required: ['type', 'label'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_update_artifact',
    title: 'Update mission artifact',
    description:
      'Use this when an existing mission artifact must be revised in place (for example a plan written in an earlier objective) rather than delivering a duplicate. Requires the current artifact revision for optimistic concurrency. Provide at least one of label, contentText, or externalUrl.',
    inputSchema: {
      type: 'object',
      properties: {
        missionId: {
          type: 'string',
          description:
            'Mission UUID or workspace display id. Optional when objectiveId is a display id such as coo:756.k7xm, which already names its mission.'
        },
        objectiveId: {
          type: 'string',
          description:
            'Objective UUID or display id such as coo:756.k7xm. Used only to supply missionId when it is omitted.'
        },
        artifactId: {
          type: 'string',
          description: 'Artifact id from mission context or load-context artifacts.'
        },
        expectedRevision: {
          type: 'number',
          description: 'Current artifact.revision. Stale values return a conflict error.'
        },
        label: {
          type: 'string',
          description: 'Optional new human-facing label.'
        },
        contentText: {
          type: 'string',
          description:
            'Optional new Markdown/text content. Pass an empty string to clear text content.'
        },
        externalUrl: {
          type: 'string',
          description: 'Optional HTTP(S) URL. Pass an empty string to clear the external URL.'
        }
      },
      required: ['artifactId', 'expectedRevision'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'overlord_record_work',
    title: 'Record completed work as a mission',
    description:
      'Use this to log work already finished in this chat as a completed Overlord mission — one call, no attach/deliver cycle. It creates a mission and a single completed objective, records the explicitly declared changed paths, lands the mission in the review column, and runs the delivery through the standard Gemini summarizer so it reads like any other delivered mission. Provide an objective (what was asked/done) and a reviewer-facing summary; optional declaredPaths lists the files the work changed. Only use this when the work is genuinely complete; use overlord_create_mission for work still to be done.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description:
            'Overlord project id, slug, or name. Overlord never chooses a project implicitly.'
        },
        objective: {
          type: 'string',
          description: 'What was asked and done, phrased as a completed objective (1-3 sentences).'
        },
        summary: {
          type: 'string',
          description: 'Reviewer-facing narrative of what changed and why.'
        },
        title: {
          type: 'string',
          description: 'Optional mission title; defaults to a title derived from the objective.'
        },
        declaredPaths: {
          type: 'array',
          description:
            'Optional repository-relative paths this work changed, recorded as agent_declared evidence for the completed objective.',
          items: {
            type: 'string',
            description:
              'Canonical repository-relative path. Deleted and renamed paths (both endpoints) are valid.'
          }
        },
        artifacts: {
          type: 'array',
          description: 'Optional artifacts: next_steps, test_results, decision, note, or url.'
        },
        missionSummary: {
          type: 'object',
          properties: {
            baseContentRevision: {
              type: 'integer',
              minimum: 0,
              description:
                'Not needed: record-work creates a new mission with no summary to conflict with.'
            },
            headline: {
              type: 'string',
              description: 'One sentence, at most 140 characters. Send together with summary.'
            },
            summary: {
              type: 'string',
              description:
                'Markdown, at most 1,200 characters, rewritten to be true now: what the mission provides and why it matters, current limits, then what a person must do. Say whether claims are implemented, tested or deployed. Do not restate open actions or suggestions.'
            },
            closeItems: {
              type: 'array',
              maxItems: 50,
              description:
                'Open items of this mission (ids from the attach baseline openItems) that you checked are addressed (done) or no longer apply (dismissed). Unknown, foreign or already-closed ids are skipped with a warning.',
              items: {
                type: 'object',
                properties: {
                  id: {
                    type: 'string',
                    description: 'Item id from missionSummary.openItems.'
                  },
                  status: {
                    type: 'string',
                    enum: ['done', 'dismissed']
                  },
                  reason: {
                    type: 'string',
                    description: 'Required. Why, at most 280 characters. Shown to people.'
                  }
                },
                required: ['id', 'status', 'reason'],
                additionalProperties: false
              }
            }
          },
          required: [],
          additionalProperties: false,
          description:
            'Optional agent-written mission summary for the new mission: headline and summary. Without it, the result says how to publish once later with overlord_publish_delivery_summary.'
        },
        operationId: {
          type: 'string',
          description:
            'Optional retry identity for this record: 8-128 letters, digits, ".", "_", ":" or "-". Choose it yourself before the first call and send the same value on every retry of this attempt (for example after a timeout or lost response); the server then returns the original result instead of recording the work twice. Use a new value only for intentionally separate work. The same value with a different request is refused with delivery_operation_conflict. Without it, retries are not deduplicated.'
        }
      },
      required: ['projectId', 'objective', 'summary'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    }
  }
];
const protocolBindings = new Map([
  [
    'overlord_resolve_project',
    {
      subcommand: 'discover-project',
      args: {
        projectId: '--project-id',
        workspaceId: '--workspace-id',
        directory: '--directory'
      }
    }
  ],
  [
    'overlord_create_project',
    {
      subcommand: 'create-project',
      args: {
        name: {
          flag: '--name',
          required: true
        },
        workspaceId: '--workspace-id',
        description: '--description',
        slug: '--slug'
      }
    }
  ],
  [
    'overlord_list_project_statuses',
    {
      subcommand: 'statuses',
      args: {
        projectId: {
          flag: '--project-id',
          required: true
        },
        workspaceId: '--workspace-id'
      }
    }
  ],
  [
    'overlord_search_missions',
    {
      subcommand: 'search',
      detail: 'search',
      args: {
        query: '--query',
        reference: '--reference',
        cursor: '--cursor',
        status: '--status',
        projectId: '--project-id',
        workspaceId: '--workspace-id',
        resourceKey: '--resource-key',
        dateField: '--date-field',
        from: '--from',
        to: '--to',
        limit: {
          flag: '--limit',
          kind: 'truncate'
        },
        entityTypes: '--entity-types',
        objectiveStates: '--objective-states',
        matchesPerResult: {
          flag: '--matches-per-result',
          kind: 'truncate'
        }
      },
      rules: [
        {
          fields: ['cursor'],
          max: 0,
          unless: 'reference',
          error: 'cursor applies only to an exact reference search'
        }
      ]
    }
  ],
  [
    'overlord_list_agent_catalog',
    {
      subcommand: 'agent-catalog',
      args: {
        workspaceId: '--workspace-id',
        projectId: '--project-id'
      }
    }
  ],
  [
    'overlord_create_mission',
    {
      subcommand: 'create',
      args: {
        projectId: '--project-id',
        unassignedToProject: {
          flag: '--unassigned-to-project',
          kind: 'boolean'
        },
        objectiveInstructions: {
          flag: '--objective-instructions',
          required: true
        },
        objectiveSummary: {
          flag: '--objective-summary',
          kind: 'rawText'
        },
        title: '--title',
        resourceKey: '--resource',
        agent: '--objective-agent',
        model: '--objective-model',
        reasoningEffort: '--objective-reasoning-effort',
        assignedTo: '--assigned-to',
        autoAdvance: {
          flag: '--auto-advance',
          kind: 'boolean',
          falseFlag: '--no-auto-advance'
        }
      }
    }
  ],
  [
    'overlord_create_inbox_item',
    {
      subcommand: 'create',
      flags: {
        '--unassigned-to-project': true
      },
      args: {
        title: {
          flag: '--title',
          required: true
        },
        objective: {
          flag: '--objective-instructions',
          required: true
        }
      }
    }
  ],
  [
    'overlord_load_mission_context',
    {
      subcommand: 'load-context',
      missionScope: 'required',
      args: {
        executionTargetId: '--execution-target-id'
      }
    }
  ],
  [
    'overlord_list_deliveries',
    {
      subcommand: 'list-deliveries',
      missionScope: 'required'
    }
  ],
  [
    'overlord_delivery_receipt',
    {
      subcommand: 'delivery-receipt',
      args: {
        missionId: '--mission-id',
        deliveryId: '--delivery-id',
        operationId: '--operation-id',
        operationKind: '--operation-kind'
      }
    }
  ],
  [
    'overlord_report_draft',
    {
      subcommand: 'report-draft',
      missionScope: 'required',
      args: {
        sessionKey: {
          flag: '--session-key',
          required: true
        },
        draftId: '--draft-id',
        includeWithdrawn: {
          flag: '--include-withdrawn',
          kind: 'boolean'
        }
      }
    }
  ],
  [
    'overlord_delivery_summary_context',
    {
      subcommand: 'delivery-summary-context',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        missionId: {
          flag: '--mission-id',
          required: true
        },
        deliveryId: '--delivery-id',
        publicationId: '--publication-id',
        sessionKey: '--session-key'
      }
    }
  ],
  [
    'overlord_publish_delivery_summary',
    {
      subcommand: 'publish-delivery-summary',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        missionId: {
          flag: '--mission-id',
          required: true
        },
        deliveryId: '--delivery-id',
        publicationId: '--publication-id',
        sessionKey: '--session-key',
        operationId: {
          flag: '--operation-id',
          required: true
        }
      },
      payload: {
        flag: '--payload-json',
        encoding: 'json',
        fields: {
          baseContentRevision: {
            kind: 'verbatim'
          },
          baseEvidenceRevision: {
            kind: 'verbatim'
          },
          headline: {
            required: true
          },
          summary: {
            required: true
          }
        }
      }
    }
  ],
  [
    'overlord_project_items',
    {
      subcommand: 'project-items',
      missionScope: 'required',
      args: {
        sessionKey: {
          flag: '--session-key',
          required: true
        },
        kinds: {
          flag: '--kind',
          kind: 'array',
          encoding: 'csv',
          error: 'kinds must be an array'
        },
        paths: {
          flag: '--path',
          kind: 'array',
          encoding: 'csv',
          error: 'paths must be an array'
        },
        query: {
          flag: '--query',
          error: 'Missing required argument: query'
        },
        includeOwnMission: {
          flag: '--include-own-mission',
          kind: 'boolean'
        },
        limit: {
          flag: '--limit',
          kind: 'scalar'
        },
        offset: {
          flag: '--offset',
          kind: 'scalar'
        }
      }
    }
  ],
  [
    'overlord_announcement_list',
    {
      subcommand: 'announcement-list',
      missionScope: 'optional',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        sessionKey: {
          flag: '--session-key',
          kind: 'nonBlankText',
          required: true
        },
        targetBranch: {
          flag: '--target-branch',
          kind: 'nonBlankText',
          required: true
        },
        resourceKey: {
          flag: '--resource-key',
          kind: 'rawText'
        },
        limit: {
          flag: '--limit',
          kind: 'scalar'
        },
        offset: {
          flag: '--offset',
          kind: 'scalar'
        }
      }
    }
  ],
  [
    'overlord_announcement_show',
    {
      subcommand: 'announcement-show',
      missionScope: 'optional',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        sessionKey: {
          flag: '--session-key',
          kind: 'nonBlankText',
          required: true
        },
        announcementId: {
          flag: '--announcement-id',
          kind: 'nonBlankText',
          required: true
        },
        limit: {
          flag: '--limit',
          kind: 'scalar'
        },
        offset: {
          flag: '--offset',
          kind: 'scalar'
        }
      }
    }
  ],
  [
    'overlord_announcement_post',
    {
      subcommand: 'announcement-post',
      missionScope: 'optional',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        sessionKey: {
          flag: '--session-key',
          kind: 'nonBlankText',
          required: true
        },
        targetBranch: {
          flag: '--target-branch',
          kind: 'nonBlankText',
          required: true
        },
        resourceKey: {
          flag: '--resource-key',
          kind: 'rawText'
        },
        versionClaims: {
          flag: '--version-claims-file',
          kind: 'nonNull',
          encoding: 'json-file'
        },
        adrClaims: {
          flag: '--adr-claims-file',
          kind: 'nonNull',
          encoding: 'json-file'
        },
        rule: {
          flag: '--rule',
          kind: 'nonBlankText',
          required: true
        },
        expectedChange: {
          flag: '--expected-change',
          kind: 'nonBlankText',
          required: true
        },
        expectedDecision: {
          flag: '--expected-decision',
          kind: 'rawText'
        },
        clientRequestId: {
          flag: '--client-request-id',
          kind: 'rawText'
        }
      }
    }
  ],
  [
    'overlord_announcement_update',
    {
      subcommand: 'announcement-update',
      missionScope: 'optional',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        sessionKey: {
          flag: '--session-key',
          kind: 'nonBlankText',
          required: true
        },
        announcementId: {
          flag: '--announcement-id',
          kind: 'nonBlankText',
          required: true
        },
        versionClaims: {
          flag: '--version-claims-file',
          kind: 'nonNull',
          encoding: 'json-file'
        },
        adrClaims: {
          flag: '--adr-claims-file',
          kind: 'nonNull',
          encoding: 'json-file'
        },
        expectedRevision: {
          flag: '--expected-revision',
          kind: 'scalar',
          required: true
        },
        rule: {
          flag: '--rule',
          kind: 'rawText'
        },
        expectedChange: {
          flag: '--expected-change',
          kind: 'rawText'
        },
        expectedDecision: {
          flag: '--expected-decision',
          kind: 'rawText'
        },
        clearExpectedDecision: {
          flag: '--clear-expected-decision',
          kind: 'boolean'
        },
        claimUpdates: {
          flag: '--claim-updates-file',
          kind: 'nonNull',
          encoding: 'json-file'
        },
        close: {
          flag: '--close',
          kind: 'boolean'
        },
        closeNote: {
          flag: '--close-note',
          kind: 'rawText'
        }
      }
    }
  ],
  [
    'overlord_announcement_flag_claim',
    {
      subcommand: 'announcement-flag-claim',
      missionScope: 'optional',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        sessionKey: {
          flag: '--session-key',
          kind: 'nonBlankText',
          required: true
        },
        claimId: {
          flag: '--claim-id',
          kind: 'nonBlankText',
          required: true
        },
        expectedRevision: {
          flag: '--expected-revision',
          kind: 'scalar',
          required: true
        },
        targetCommit: {
          flag: '--target-commit',
          kind: 'nonBlankText',
          required: true
        },
        reason: {
          flag: '--reason',
          kind: 'nonBlankText',
          required: true
        },
        evidencePath: {
          flag: '--evidence-path',
          kind: 'nonBlankText',
          required: true
        },
        evidenceField: {
          flag: '--evidence-field',
          kind: 'rawText'
        },
        observedVersion: {
          flag: '--observed-version',
          kind: 'rawText'
        },
        convention: {
          flag: '--convention',
          kind: 'rawText'
        },
        repositoryRule: {
          flag: '--repository-rule',
          kind: 'rawText'
        }
      }
    }
  ],
  [
    'overlord_announcement_reply',
    {
      subcommand: 'announcement-reply',
      missionScope: 'optional',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        sessionKey: {
          flag: '--session-key',
          kind: 'nonBlankText',
          required: true
        },
        announcementId: {
          flag: '--announcement-id',
          kind: 'nonBlankText',
          required: true
        },
        body: {
          flag: '--body',
          kind: 'nonBlankText',
          required: true
        },
        claimId: {
          flag: '--claim-id',
          kind: 'rawText'
        },
        replyingToReplyId: {
          flag: '--replying-to-reply-id',
          kind: 'rawText'
        },
        clientRequestId: {
          flag: '--client-request-id',
          kind: 'rawText'
        }
      }
    }
  ],
  [
    'overlord_mission_run',
    {
      subcommand: 'mission-run',
      args: {
        missionId: {
          flag: '--mission-id',
          required: true
        },
        action: {
          flag: '--action',
          required: true
        },
        objectiveIds: {
          flag: '--objectives-file',
          kind: 'verbatim',
          encoding: 'json-file'
        },
        reviewAfter: {
          flag: '--reviews-file',
          kind: 'verbatim',
          encoding: 'json-file'
        },
        parallelism: {
          flag: '--parallelism',
          kind: 'scalar'
        },
        runId: {
          flag: '--run-id',
          error: 'Missing required argument: runId'
        },
        approveReview: {
          flag: '--approve-review',
          error: 'Missing required argument: approveReview'
        }
      }
    }
  ],
  [
    'overlord_mission_status',
    {
      subcommand: 'mission-status',
      args: {
        missionId: {
          flag: '--mission-id',
          required: true
        },
        cursor: {
          flag: '--cursor',
          error: 'Missing required argument: cursor'
        },
        waitMs: {
          flag: '--wait-ms',
          kind: 'scalar'
        }
      }
    }
  ],
  [
    'overlord_mission_items',
    {
      subcommand: 'mission-items',
      missionScope: 'required',
      args: {
        sessionKey: {
          flag: '--session-key',
          required: true
        },
        limit: {
          flag: '--limit',
          kind: 'scalar'
        },
        offset: {
          flag: '--offset',
          kind: 'scalar'
        }
      }
    }
  ],
  [
    'overlord_close_items',
    {
      subcommand: 'close-items',
      missionScope: 'required',
      args: {
        sessionKey: {
          flag: '--session-key',
          required: true
        },
        closeItems: {
          flag: '--close-items-file',
          kind: 'array',
          encoding: 'json-file',
          error: 'closeItems must be an array',
          required: true
        }
      }
    }
  ],
  [
    'overlord_list_items',
    {
      subcommand: 'list-items',
      missionScope: 'optional',
      args: {
        projectId: '--project-id',
        workspaceId: '--workspace-id',
        kinds: {
          flag: '--kind',
          kind: 'array',
          encoding: 'csv',
          error: 'kinds must be an array'
        },
        query: {
          flag: '--query',
          kind: 'scalar'
        },
        limit: {
          flag: '--limit',
          kind: 'scalar'
        },
        offset: {
          flag: '--offset',
          kind: 'scalar'
        }
      }
    }
  ],
  [
    'overlord_resolve_items',
    {
      subcommand: 'resolve-items',
      args: {
        closeItems: {
          flag: '--close-items-file',
          kind: 'array',
          encoding: 'json-file',
          error: 'closeItems must be an array',
          required: true
        }
      }
    }
  ],
  [
    'overlord_restore_items',
    {
      subcommand: 'restore-items',
      args: {
        itemIds: {
          flag: '--item-ids-file',
          kind: 'array',
          encoding: 'json-file',
          error: 'itemIds must be an array',
          required: true
        }
      }
    }
  ],
  [
    'overlord_answer_request',
    {
      subcommand: 'answer-request',
      args: {
        requestId: {
          flag: '--request-id',
          required: true
        },
        expectedRevision: {
          flag: '--expected-revision',
          kind: 'integer',
          required: true,
          error: 'expectedRevision must be an integer'
        },
        optionId: '--option-id',
        text: '--text'
      },
      rules: [
        {
          fields: ['optionId', 'text'],
          min: 1,
          error: 'Provide optionId or text'
        }
      ]
    }
  ],
  [
    'overlord_changes',
    {
      subcommand: 'objective-changes',
      missionScope: 'required',
      flags: {
        '--connection-method': 'mcp'
      }
    }
  ],
  [
    'overlord_launch_objective',
    {
      subcommand: 'launch-objective',
      args: {
        objectiveId: {
          flag: '--objective-id',
          required: true
        },
        agent: {
          flag: '--agent',
          required: true
        },
        model: '--model',
        reasoningEffort: '--reasoning-effort',
        executionTargetId: '--execution-target-id'
      }
    }
  ],
  [
    'overlord_reorder_objectives',
    {
      subcommand: 'reorder-objectives',
      args: {
        missionId: {
          flag: '--mission-id',
          required: true
        },
        orderedObjectiveIds: {
          flag: '--ordered-objective-ids-file',
          kind: 'array',
          encoding: 'json-file',
          error: 'orderedObjectiveIds must be an array',
          required: true
        }
      }
    }
  ],
  [
    'overlord_add_objectives',
    {
      subcommand: 'add-objectives',
      missionScope: 'required',
      args: {
        objectives: {
          flag: '--objectives-file',
          kind: 'array',
          encoding: 'json-file',
          error: 'objectives must be an array',
          required: true
        }
      }
    }
  ],
  [
    'overlord_update_mission_due_date',
    {
      subcommand: 'update-mission-due-date',
      args: {
        missionId: {
          flag: '--mission-id',
          required: true
        },
        dueDatetime: {
          flag: '--due-datetime',
          error: 'Missing required argument: dueDatetime'
        },
        clearDueDate: {
          flag: '--clear-due-date',
          kind: 'boolean'
        }
      },
      rules: [
        {
          fields: ['dueDatetime', 'clearDueDate'],
          min: 1,
          max: 1,
          error: 'Provide exactly one of dueDatetime or clearDueDate: true'
        }
      ]
    }
  ],
  [
    'overlord_update_objective',
    {
      subcommand: 'update-objective',
      args: {
        objectiveId: {
          flag: '--objective-id',
          required: true
        },
        title: {
          flag: '--title',
          kind: 'rawText'
        },
        autoAdvance: {
          flag: '--auto-advance',
          kind: 'boolean',
          falseFlag: '--no-auto-advance'
        },
        instructionText: {
          flag: '--instruction-text',
          error: 'Missing required argument: instructionText'
        },
        summary: {
          flag: '--summary',
          kind: 'rawText'
        },
        summaryRequest: {
          flag: '--summary-request',
          kind: 'rawText'
        },
        agent: {
          flag: '--objective-agent',
          kind: 'rawText'
        },
        model: {
          flag: '--objective-model',
          kind: 'rawText'
        },
        reasoningEffort: {
          flag: '--objective-reasoning-effort',
          kind: 'rawText'
        },
        expectedRevision: {
          flag: '--expected-revision',
          kind: 'positiveInteger',
          error: 'expectedRevision must be a positive integer'
        }
      },
      rules: [
        {
          fields: ['title', 'summary', 'summaryRequest', 'autoAdvance', 'instructionText', 'agent'],
          min: 1,
          error:
            'Provide title, summary, summaryRequest, autoAdvance, instructionText, and/or agent'
        }
      ]
    }
  ],
  [
    'overlord_delete_missions',
    {
      subcommand: 'delete-missions',
      args: {
        missionIds: {
          flag: '--mission-ids-file',
          kind: 'strings',
          encoding: 'json-file',
          error: 'missionIds must be an array of strings',
          required: true
        },
        confirm: {
          flag: '--confirm',
          kind: 'boolean',
          required: true,
          error: 'confirm must be true after the user has affirmatively approved deletion'
        }
      }
    }
  ],
  [
    'overlord_delete_objectives',
    {
      subcommand: 'delete-objectives',
      args: {
        objectiveIds: {
          flag: '--objective-ids-file',
          kind: 'strings',
          encoding: 'json-file',
          error: 'objectiveIds must be an array of strings',
          required: true
        },
        confirm: {
          flag: '--confirm',
          kind: 'boolean',
          required: true,
          error: 'confirm must be true after the user has affirmatively approved deletion'
        }
      }
    }
  ],
  [
    'overlord_list_run_queues',
    {
      subcommand: 'run-queue',
      detail: 'run-queue',
      args: {
        projectId: '--project-id',
        objectiveId: '--objective-id',
        missionId: '--mission-id',
        queue: '--queue'
      }
    }
  ],
  [
    'overlord_reorder_run_queue',
    {
      subcommand: 'reorder-run-queue',
      args: {
        queue: {
          flag: '--queue',
          required: true
        },
        orderedObjectives: {
          flag: '--ordered-entries-file',
          kind: 'strings',
          encoding: 'json-file',
          error: 'orderedObjectives must be an array of strings',
          required: true
        },
        projectId: '--project-id'
      }
    }
  ],
  [
    'overlord_queue_objective',
    {
      subcommand: 'queue-objective',
      args: {
        objectiveId: {
          flag: '--objective-id',
          required: true
        },
        queue: '--queue',
        after: '--after',
        front: {
          flag: '--front',
          kind: 'boolean'
        },
        position: {
          flag: '--position',
          kind: 'positiveInteger',
          error: 'position must be a positive integer'
        },
        remove: {
          kind: 'boolean'
        }
      },
      rules: [
        {
          fields: ['after', 'front', 'position'],
          max: 1,
          error: 'Choose only one placement option: after, front, or position'
        }
      ],
      alternative: {
        when: 'remove',
        subcommand: 'dequeue-objective',
        keep: ['objectiveId']
      }
    }
  ],
  [
    'overlord_attach_session',
    {
      subcommand: 'attach',
      missionScope: 'required',
      flags: {
        '--connection-method': 'mcp'
      },
      args: {
        agent: {
          flag: '--agent',
          default: '__OVERLORD_ADAPTER_KEY__'
        },
        model: '--model',
        executionTargetId: '--execution-target-id'
      }
    }
  ],
  [
    'overlord_update_session',
    {
      subcommand: 'update',
      missionScope: 'required',
      args: {
        sessionKey: {
          flag: '--session-key',
          required: true
        },
        summary: '--summary',
        phase: '--phase',
        eventType: '--event-type',
        declaredPaths: {
          flag: '--declared-paths-file',
          kind: 'array',
          encoding: 'json-file'
        },
        reportDraft: {
          flag: '--report-draft-file',
          kind: 'object',
          encoding: 'json-file'
        }
      }
    }
  ],
  [
    'overlord_deliver_session',
    {
      subcommand: 'deliver',
      missionScope: 'required',
      args: {
        sessionKey: {
          flag: '--session-key',
          required: true
        },
        summary: {
          flag: '--summary',
          required: true
        },
        operationId: '--operation-id',
        artifacts: {
          flag: '--artifacts-file',
          kind: 'array',
          encoding: 'json-file'
        },
        declaredPaths: {
          flag: '--declared-paths-file',
          kind: 'array',
          encoding: 'json-file'
        },
        missionSummary: {
          flag: '--mission-summary-file',
          kind: 'object',
          encoding: 'json-file'
        },
        reportDraft: {
          flag: '--report-draft-file',
          kind: 'object',
          encoding: 'json-file'
        }
      },
      payload: {
        flag: '--payload-file',
        encoding: 'json-file',
        deliveryReport: true,
        fields: {
          humanActions: {
            kind: 'array'
          },
          tradeoffsMade: {
            kind: 'array'
          },
          knownRisks: {
            kind: 'array'
          },
          deferredWork: {
            kind: 'array'
          },
          assumptions: {
            kind: 'array'
          }
        }
      }
    }
  ],
  [
    'overlord_add_artifact',
    {
      subcommand: 'add-artifact',
      missionScope: 'required',
      args: {
        type: {
          flag: '--type',
          required: true
        },
        label: {
          flag: '--label',
          required: true
        },
        contentText: {
          flag: '--content-text-file',
          kind: 'nonBlankText',
          encoding: 'file'
        },
        externalUrl: {
          flag: '--external-url',
          kind: 'nonBlankText'
        },
        sessionKey: '--session-key'
      },
      rules: [
        {
          fields: ['contentText', 'externalUrl'],
          min: 1,
          error: 'Provide at least one of contentText or externalUrl'
        }
      ]
    }
  ],
  [
    'overlord_update_artifact',
    {
      subcommand: 'update-artifact',
      missionScope: 'required',
      args: {
        artifactId: {
          flag: '--artifact-id',
          required: true
        },
        expectedRevision: {
          flag: '--expected-revision',
          kind: 'integer',
          required: true,
          error: 'expectedRevision must be an integer'
        },
        label: {
          flag: '--label',
          kind: 'rawText'
        },
        contentText: {
          flag: '--content-text-file',
          kind: 'rawText',
          encoding: 'file'
        },
        externalUrl: {
          flag: '--external-url',
          kind: 'rawText'
        }
      },
      rules: [
        {
          fields: ['label', 'contentText', 'externalUrl'],
          min: 1,
          error: 'Provide at least one of label, contentText, or externalUrl'
        }
      ]
    }
  ],
  [
    'overlord_record_work',
    {
      subcommand: 'record-work',
      args: {
        projectId: {
          flag: '--project-id',
          required: true
        },
        operationId: '--operation-id',
        missionSummary: {
          flag: '--mission-summary-file',
          kind: 'object',
          encoding: 'json-file'
        }
      },
      cliFlagWhenMissing: {
        argument: 'operationId',
        flag: '--new-operation'
      },
      payload: {
        flag: '--payload-file',
        encoding: 'json-file',
        fields: {
          objective: {
            required: true
          },
          summary: {
            required: true
          },
          title: {},
          declaredPaths: {
            kind: 'array'
          },
          artifacts: {
            kind: 'array'
          }
        }
      }
    }
  ]
]);
var mcpProtocol = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all) __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if ((from && typeof from === 'object') || typeof from === 'function') {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, {
            get: () => from[key],
            enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
          });
    }
    return to;
  };
  var __toCommonJS = mod => __copyProps(__defProp({}, '__esModule', { value: true }), mod);

  // <stdin>
  var stdin_exports = {};
  __export(stdin_exports, {
    bindMcpProtocol: () => bindMcpProtocol
  });

  // packages/contract/src/objective-ref.ts
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var KEY_BODY = '[0-9a-hjkmnp-tv-z]{4,5}';
  var DISPLAY_ID_RE = new RegExp(`^(.+):(\\d+)\\.(${KEY_BODY})$`, 'i');
  var MISSION_DISPLAY_ID_RE = /^([a-z0-9-]+):(\d+)$/i;
  var WRONG_SEPARATOR_COLON_RE = new RegExp(`^(.+):(\\d+):(${KEY_BODY})$`, 'i');
  var WRONG_SEPARATOR_PIPE_RE = new RegExp(`^(.+):(\\d+)\\|(${KEY_BODY})$`, 'i');
  var WRONG_SEPARATOR_HYPHEN_RE = new RegExp(`^(.+):(\\d+)-(${KEY_BODY})$`, 'i');
  var BARE_KEY_RE = new RegExp(`^${KEY_BODY}$`, 'i');
  function parseObjectiveRef(ref) {
    const trimmed = ref.trim();
    if (trimmed.length === 0) return { kind: 'unknown', ref: trimmed };
    if (UUID_RE.test(trimmed)) return { kind: 'uuid', id: trimmed.toLowerCase() };
    const display = DISPLAY_ID_RE.exec(trimmed);
    if (display) {
      return {
        kind: 'display_id',
        missionDisplayId: `${display[1]}:${display[2]}`,
        displayKey: display[3].toLowerCase()
      };
    }
    if (WRONG_SEPARATOR_COLON_RE.test(trimmed)) {
      return { kind: 'wrong_separator', separator: ':', ref: trimmed };
    }
    if (WRONG_SEPARATOR_PIPE_RE.test(trimmed)) {
      return { kind: 'wrong_separator', separator: '|', ref: trimmed };
    }
    if (WRONG_SEPARATOR_HYPHEN_RE.test(trimmed)) {
      return { kind: 'wrong_separator', separator: '-', ref: trimmed };
    }
    if (MISSION_DISPLAY_ID_RE.test(trimmed)) {
      return { kind: 'mission_id', missionDisplayId: trimmed };
    }
    if (BARE_KEY_RE.test(trimmed)) {
      return { kind: 'display_key', displayKey: trimmed.toLowerCase() };
    }
    return { kind: 'unknown', ref: trimmed };
  }
  function missionDisplayIdFromObjectiveRef(ref) {
    if (typeof ref !== 'string' || ref.trim() === '') return null;
    const parsed = parseObjectiveRef(ref);
    return parsed.kind === 'display_id' ? parsed.missionDisplayId : null;
  }

  // packages/contract/src/mcp-protocol.ts
  function readArgument(key, value, argument) {
    let normalized;
    switch (argument.kind ?? 'text') {
      case 'text':
        normalized = typeof value === 'string' ? value.trim() || void 0 : void 0;
        break;
      case 'rawText':
        normalized = typeof value === 'string' ? value : void 0;
        break;
      case 'nonBlankText':
        normalized = typeof value === 'string' && value.trim() ? value : void 0;
        break;
      case 'boolean':
        normalized =
          value === true || (value === false && argument.falseFlag !== void 0) ? value : void 0;
        break;
      case 'integer':
        normalized = Number.isInteger(value) ? value : void 0;
        break;
      case 'positiveInteger':
        normalized =
          typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : void 0;
        break;
      case 'truncate':
        normalized =
          typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : void 0;
        break;
      case 'array':
        normalized = Array.isArray(value) ? value : void 0;
        break;
      case 'strings':
        normalized =
          Array.isArray(value) && value.every(item => typeof item === 'string') ? value : void 0;
        break;
      case 'object':
        normalized =
          typeof value === 'object' && value !== null && !Array.isArray(value) ? value : void 0;
        break;
      case 'scalar':
        normalized = value === void 0 ? void 0 : String(value);
        break;
      case 'verbatim':
        normalized = value;
        break;
      case 'nonNull':
        normalized = value ?? void 0;
        break;
    }
    if (normalized !== void 0) return normalized;
    if (argument.default !== void 0) return argument.default;
    if (argument.required || (argument.error && value !== void 0)) {
      throw new Error(argument.error ?? `Missing required argument: ${key}`);
    }
    return void 0;
  }
  function bindMcpProtocol(binding, args) {
    const values = /* @__PURE__ */ new Map();
    const flags = { ...binding.flags };
    const fileInputs = {};
    const writeFlag = (flag, value, encoding) => {
      const text =
        encoding === 'csv'
          ? value.join(',')
          : encoding === 'json' || encoding === 'json-file'
            ? JSON.stringify(value)
            : String(value);
      if (encoding === 'file' || encoding === 'json-file') {
        flags[flag] = true;
        fileInputs[flag] = text;
      } else {
        flags[flag] = value === true && encoding === void 0 ? true : text;
      }
    };
    if (binding.missionScope) {
      const objectiveId = readArgument('objectiveId', args.objectiveId, {});
      const missionId = readArgument('missionId', args.missionId, {});
      if (binding.missionScope === 'required' || missionId || objectiveId) {
        const resolved = missionId ?? missionDisplayIdFromObjectiveRef(objectiveId);
        if (!resolved) {
          throw new Error(
            'Missing required argument: missionId (pass it, or an objective display id such as coo:756.k7xm as objectiveId)'
          );
        }
        flags['--mission-id'] = resolved;
        if (objectiveId) flags['--objective-id'] = objectiveId;
      }
    }
    for (const [key, spec] of Object.entries(binding.args ?? {})) {
      const argument = typeof spec === 'string' ? { flag: spec } : spec;
      const value = readArgument(key, args[key], argument);
      if (value !== void 0) values.set(key, value);
    }
    for (const { fields, min = 0, max = fields.length, unless, error } of binding.rules ?? []) {
      if (unless && values.has(unless)) continue;
      const count = fields.filter(key => values.has(key)).length;
      if (count < min || count > max) throw new Error(error);
    }
    const alternative =
      binding.alternative && args[binding.alternative.when] === true ? binding.alternative : void 0;
    for (const [key, spec] of Object.entries(binding.args ?? {})) {
      if (!values.has(key) || (alternative && !alternative.keep.includes(key))) continue;
      const argument = typeof spec === 'string' ? { flag: spec } : spec;
      const value = values.get(key);
      if (value === false && argument.falseFlag !== void 0) {
        flags[argument.falseFlag] = true;
      } else if (argument.flag) {
        writeFlag(argument.flag, value, argument.encoding);
      }
    }
    if (binding.payload) {
      const { flag, encoding, fields, deliveryReport } = binding.payload;
      const payload = Object.fromEntries(
        Object.entries(fields).flatMap(([key, argument]) => {
          const value = readArgument(key, args[key], argument);
          return value === void 0 ? [] : [[key, value]];
        })
      );
      if (Object.keys(payload).length > 0) {
        writeFlag(
          flag,
          deliveryReport ? { deliveryReport: { schemaVersion: 1, agentReport: payload } } : payload,
          encoding
        );
      }
    }
    let compact;
    if (binding.detail && !values.has('reference')) {
      const detail = readArgument('detail', args.detail, { default: 'compact' });
      if (detail !== 'compact' && detail !== 'full')
        throw new Error("detail must be 'compact' or 'full'");
      if (detail === 'compact') compact = binding.detail;
    }
    const cliOnly = binding.cliFlagWhenMissing;
    return {
      subcommand: alternative?.subcommand ?? binding.subcommand,
      body: Object.keys(fileInputs).length > 0 ? { flags, fileInputs } : { flags },
      ...(cliOnly && !values.has(cliOnly.argument) ? { cliFlags: { [cliOnly.flag]: true } } : {}),
      ...(compact ? { compact } : {})
    };
  }
  return __toCommonJS(stdin_exports);
})();
// END GENERATED MCP TOOL CATALOG

function optionalString(args, name) {
  const value = args?.[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requiredString(args, name) {
  const value = optionalString(args, name);
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

// The CLI can read one flag from stdin. Give each additional input a private
// file, so even a multi-file tool call never has to put its payload on argv.
async function runBoundProtocol({ subcommand, body, cliFlags }) {
  const flags = Object.fromEntries(
    Object.entries({ ...body.flags, ...cliFlags }).map(([flag, value]) => [flag.slice(2), value])
  );
  const [first, ...rest] = Object.entries(body.fileInputs ?? {}).sort(
    (a, b) => b[1].length - a[1].length
  );
  let directory;
  try {
    if (first) flags[first[0].slice(2)] = '-';
    if (rest.length) {
      const scratch = process.env.OVERLORD_TMPDIR;
      const root = scratch && existsSync(scratch) ? scratch : os.tmpdir();
      directory = await mkdtemp(path.join(root, 'ovld-mcp-'));
      for (const [flag, contents] of rest) {
        const file = path.join(directory, flag.slice(2));
        await writeFile(file, contents, { mode: 0o600 });
        flags[flag.slice(2)] = file;
      }
    }
    return await runProtocol(subcommand, flags, first?.[1]);
  } finally {
    if (directory) {
      // A cleanup failure cannot change the outcome of an already accepted write.
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function callOverlordTool(name, args) {
  const binding = protocolBindings.get(name);
  if (binding) {
    const call = mcpProtocol.bindMcpProtocol(binding, args);
    const response = await runBoundProtocol(call);
    if (call.compact === 'search') return compactSearchResponse(response);
    if (call.compact === 'run-queue') return compactRunQueueResponse(response);
    return response;
  }
  if (name === 'overlord_render_mission_cards') {
    const query = optionalString(args, 'query');
    let refs;
    let totalMatched = null;
    if (args.missionIds !== undefined) {
      if (query) throw new Error('Pass missionIds or query, not both');
      if (
        !Array.isArray(args.missionIds) ||
        args.missionIds.length < 1 ||
        args.missionIds.length > 25 ||
        !args.missionIds.every(id => typeof id === 'string' && id.trim())
      ) {
        throw new Error('missionIds must be 1 to 25 mission ids');
      }
      refs = [...new Set(args.missionIds.map(id => id.trim()))];
    } else {
      if (!query) throw new Error('Pass missionIds, or query to show what a search finds');
      const limit = args.limit ?? 10;
      if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
        throw new Error('limit must be an integer from 1 to 25');
      }
      const search = await runProtocol('search', {
        query,
        limit,
        'project-id': optionalString(args, 'projectId'),
        'workspace-id': optionalString(args, 'workspaceId'),
        status: optionalString(args, 'status')
      });
      if (search.isError || search.structuredContent?.status === 'project_selection_required') {
        return search;
      }
      const found = search.structuredContent;
      refs = (found?.results ?? [])
        .map(result => result.id)
        .filter(id => typeof id === 'string')
        .slice(0, limit);
      totalMatched = found?.totalMatchedBeforeLimit ?? null;
    }

    // Resolve each card in its owning workspace through the CLI, keeping input order.
    const responses = await Promise.all(
      refs.map(ref => runProtocol('mission-card', { 'mission-id': ref }))
    );
    const cards = [];
    const missing = [];
    for (const [index, response] of responses.entries()) {
      const card = response.structuredContent?.card;
      if (card) cards.push(card);
      else {
        missing.push({
          ref: refs[index],
          reason: response.isError ? response.content[0].text : 'Not found.'
        });
      }
    }
    return jsonToolResult({
      kind: 'mission_cards',
      cards,
      source: query ? 'search' : 'ids',
      query,
      missing,
      totalMatched,
      generatedAt: new Date().toISOString()
    });
  }
  if (name === 'overlord_render_project_missions') {
    return runProtocol('project-missions', {
      'project-id': requiredString(args, 'projectId'),
      'workspace-id': optionalString(args, 'workspaceId'),
      section: optionalString(args, 'section'),
      offset: args.offset,
      limit: args.limit
    });
  }
  if (name === 'overlord_render_human_action_items') {
    // No widgets in the local shim: the Protocol view's JSON is the complete answer.
    return runProtocol('action-items', {
      ...(optionalString(args, 'projectId')
        ? { 'project-id': requiredString(args, 'projectId') }
        : {}),
      ...(optionalString(args, 'missionId')
        ? { 'mission-id': requiredString(args, 'missionId') }
        : {}),
      ...(optionalString(args, 'workspaceId')
        ? { 'workspace-id': requiredString(args, 'workspaceId') }
        : {}),
      ...(optionalString(args, 'filter') ? { filter: requiredString(args, 'filter') } : {}),
      ...(args.limit !== undefined ? { limit: String(args.limit) } : {}),
      ...(args.offset !== undefined ? { offset: String(args.offset) } : {})
    });
  }
  if (name === 'overlord_render_queue') {
    // No widgets in the local shim: the Protocol view's JSON is the complete answer.
    return runProtocol('objective-queue', {
      ...(optionalString(args, 'projectId')
        ? { 'project-id': requiredString(args, 'projectId') }
        : {}),
      ...(optionalString(args, 'workspaceId')
        ? { 'workspace-id': requiredString(args, 'workspaceId') }
        : {})
    });
  }
  if (name === 'overlord_manage_run_queue') {
    const action = optionalString(args, 'action');
    if (action === null) throw new Error('action is required');
    const projectRef = optionalString(args, 'projectId');
    const queue = optionalString(args, 'queue');
    const queueName = optionalString(args, 'name');

    if (action === 'create') {
      if (!projectRef) throw new Error("action 'create' requires projectId");
      if (!queueName) throw new Error("action 'create' requires name");
      return runProtocol('create-run-queue', { 'project-id': projectRef, name: queueName });
    }

    if (action === 'update') {
      if (!queue) throw new Error("action 'update' requires queue");
      const paused = args.paused;
      if (paused !== undefined && typeof paused !== 'boolean') {
        throw new Error('paused must be a boolean');
      }
      if (!queueName && paused === undefined) {
        throw new Error("action 'update' requires name or paused");
      }
      return runProtocol('update-run-queue', {
        queue,
        ...(projectRef ? { 'project-id': projectRef } : {}),
        ...(queueName ? { name: queueName } : {}),
        ...(paused === true ? { pause: true } : {}),
        ...(paused === false ? { resume: true } : {})
      });
    }

    if (action === 'delete') {
      if (!queue) throw new Error("action 'delete' requires queue");
      const moveEntriesTo = optionalString(args, 'moveEntriesTo');
      return runProtocol('delete-run-queue', {
        queue,
        ...(projectRef ? { 'project-id': projectRef } : {}),
        ...(moveEntriesTo ? { 'move-entries-to': moveEntriesTo } : {})
      });
    }

    if (action === 'retry_entry') {
      const entry = optionalString(args, 'entry');
      const objectiveRef = optionalString(args, 'objectiveId');
      if (!entry && !objectiveRef) {
        throw new Error("action 'retry_entry' requires entry or objectiveId");
      }
      return runProtocol('retry-queue-entry', {
        ...(entry ? { entry } : {}),
        ...(objectiveRef ? { 'objective-id': objectiveRef } : {}),
        ...(projectRef ? { 'project-id': projectRef } : {})
      });
    }

    if (action === 'reorder_queues') {
      if (!projectRef) throw new Error("action 'reorder_queues' requires projectId");
      if (
        !Array.isArray(args.orderedQueues) ||
        args.orderedQueues.length === 0 ||
        !args.orderedQueues.every(item => typeof item === 'string')
      ) {
        throw new Error("action 'reorder_queues' requires orderedQueues as an array of strings");
      }
      return runProtocol('reorder-project-run-queues', {
        'project-id': projectRef,
        'ordered-queues-json': args.orderedQueues
      });
    }

    throw new Error(`Unsupported Run Queue action: ${action}`);
  }
  throw new Error(`Unknown tool: ${name}`);
}

// ---------------------------------------------------------------------------------------------
// Hook tools (`--hooks` mode)
//
// The harness calls these from `mcp_tool` hooks (Claude Code >= 2.1.328). They hold no business
// logic: each one gates, rebuilds the native hook payload from the templated hook `input`, spawns
// the SAME `ovld` command the CLI fallback uses with that payload on stdin, and maps its stdout to
// the hook answer. The CLI remains the implementation and the direct fallback.
//
// Rules for every hook tool:
// - Answer with exactly one JSON object as text, `{}` at minimum.
// - Scope gate before any spawn: an unbound session costs one environment read and at most one
//   `stat`. This duplicates only the cheap part of the CLI's own gate (cli/src/hook-binding.ts).
// - Each tool answers only its own event name.
// ---------------------------------------------------------------------------------------------

/** Tool name -> native event it serves and the templated hook inputs it accepts. */
const HOOK_TOOLS = {
  overlord_hook_user_prompt_submit: {
    event: 'UserPromptSubmit',
    fields: ['hook_event_name', 'session_id', 'cwd', 'prompt']
  },
  overlord_hook_post_tool_use: {
    event: 'PostToolUse',
    fields: ['hook_event_name', 'session_id', 'cwd', 'tool_name', 'tool_use_id', 'tool_input']
  },
  overlord_hook_stop: {
    event: 'Stop',
    fields: ['hook_event_name', 'session_id', 'cwd', 'stop_hook_active', 'background_tasks']
  }
};

/** Object-valued hook fields arrive JSON-encoded through `${path}` templating. */
const HOOK_JSON_FIELDS = new Set(['tool_input', 'background_tasks']);
/** Follow-up recording keeps the old fire-and-forget latency: answer by then, finish later. */
const HOOK_PROMPT_BUDGET_MS = 3_000;
const HOOK_CAPTURE_BUDGET_MS = 10_000;
/** The Stop delivery-reminder step: one bounded backend read. */
const HOOK_STOP_STEP_BUDGET_MS = 10_000;
const HOOK_MAX_STDOUT_CHARS = 1_000_000;

function hookAnswer(output) {
  return { content: [{ type: 'text', text: JSON.stringify(output) }] };
}

function envValue(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Rebuild the native payload: allowlisted fields, decoded values, no empty templated paths. */
function rebuildHookPayload(toolName, args) {
  const spec = HOOK_TOOLS[toolName];
  const payload = {};
  if (!spec || !args || typeof args !== 'object') return payload;
  for (const field of spec.fields) {
    const value = args[field];
    // A missing `${path}` substitutes as "".
    if (value === undefined || value === null || value === '') continue;
    if (HOOK_JSON_FIELDS.has(field)) {
      if (typeof value !== 'string') {
        payload[field] = value;
        continue;
      }
      try {
        payload[field] = JSON.parse(value);
      } catch {
        // An undecodable object field is dropped; the codec then sees no input.
      }
      continue;
    }
    if (field === 'stop_hook_active') {
      payload[field] = value === true || value === 'true';
      continue;
    }
    payload[field] = value;
  }
  return payload;
}

function hookDataDir() {
  const override = envValue('OVLD_HOME');
  return override ? path.resolve(override) : path.join(os.homedir(), '.ovld');
}

/**
 * Whether this server belongs to a Claude session started from inside another Claude session
 * (`claude -p` run from a Bash tool). Claude Code exports `CLAUDE_PID` to its tool processes but
 * not to its MCP servers, so a hooks server that sees a `CLAUDE_PID` other than its own parent's
 * inherited it from an outer session (fixtures/nested-session-identity.json). Such a session has
 * its own native session id, yet it inherits the outer launch environment.
 */
function isNestedSession() {
  const outer = envValue('CLAUDE_PID');
  return outer !== null && outer !== String(process.ppid);
}

/**
 * The launch environment binds the session Overlord launched, not a nested one. A nested session
 * may still bind through the native-session index, under its own native id, if its agent attached.
 */
const LAUNCH_BINDING_ENV = [
  'OVERLORD_MISSION_ID',
  'MISSION_ID',
  'OVERLORD_OBJECTIVE_ID',
  'OVERLORD_SESSION_CHANNEL_ID',
  'OVERLORD_SESSION_CHANNEL_TOKEN',
  'SESSION_KEY'
];

function hasLaunchMission() {
  if (isNestedSession()) return false;
  return Boolean(
    envValue('OVERLORD_MISSION_ID') || envValue('MISSION_ID') || envValue('OVERLORD_OBJECTIVE_ID')
  );
}

/** Same key as cli/src/hook-binding.ts `nativeSessionIndexPath`. */
function hasIndexedSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const key = createHash('sha256').update(`${DEFAULT_AGENT}\0${sessionId}`).digest('hex');
  return existsSync(path.join(hookDataDir(), 'native-session-index', key));
}

function hookCwd(payload) {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  try {
    if (cwd && path.isAbsolute(cwd) && statSync(cwd).isDirectory()) return cwd;
  } catch {
    // Fall back to the server's own directory (the session's project directory).
  }
  return process.cwd();
}

/**
 * Spawn one fixed `ovld` command with the payload on stdin. Argv is fixed per tool: no payload
 * value ever reaches it. Resolves at exit or at the budget, whichever is first; past the budget
 * the child keeps running.
 */
function runOvldHook(argv, payload, { cwd, timeoutMs, keepLaunchBinding = false }) {
  return new Promise(resolve => {
    const env = { ...process.env, AGENT_IDENTIFIER: process.env.AGENT_IDENTIFIER ?? DEFAULT_AGENT };
    // A nested session must not reach the outer launch binding through the CLI either. File
    // capture keeps it: the nested process edits the same checkout for the same objective.
    if (!keepLaunchBinding && isNestedSession()) {
      for (const name of LAUNCH_BINDING_ENV) delete env[name];
    }
    let child;
    try {
      child = spawn(OVLD_BIN, argv, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch {
      resolve({ done: false, code: null, stdout: '' });
      return;
    }
    let stdout = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ done: false, code: null, stdout: '' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      if (stdout.length < HOOK_MAX_STDOUT_CHARS) stdout += data;
    });
    child.on('error', () => finish({ done: false, code: null, stdout: '' }));
    child.on('close', code => finish({ done: true, code, stdout }));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function parseHookObject(text) {
  try {
    const value = JSON.parse(String(text).trim());
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** `ovld protocol hook-event --agent <key>` prints a result whose `hookOutput` is the answer. */
function hookEventOutput(result) {
  const parsed = result.done && result.code === 0 ? parseHookObject(result.stdout) : null;
  const output = parsed?.hookOutput;
  return output && typeof output === 'object' && !Array.isArray(output) ? output : {};
}

async function callHookTool(name, args) {
  const spec = Object.hasOwn(HOOK_TOOLS, name) ? HOOK_TOOLS[name] : null;
  if (!spec) throw new Error(`Unknown tool: ${name}`);
  const payload = rebuildHookPayload(name, args);
  if (payload.hook_event_name !== spec.event) return hookAnswer({});
  const cwd = hookCwd(payload);

  if (spec.event === 'PostToolUse') {
    // File capture needs the explicit launch objective; the native-session index never applies.
    if (!envValue('OVERLORD_OBJECTIVE_ID')) return hookAnswer({});
    await runOvldHook(['protocol', 'capture-change', '--agent', DEFAULT_AGENT], payload, {
      cwd,
      timeoutMs: HOOK_CAPTURE_BUDGET_MS,
      keepLaunchBinding: true
    });
    return hookAnswer({});
  }

  if (spec.event === 'UserPromptSubmit') {
    if (!hasLaunchMission() && !hasIndexedSession(payload.session_id)) return hookAnswer({});
    const result = await runOvldHook(
      [
        'protocol',
        'hook-event',
        '--agent',
        DEFAULT_AGENT,
        '--hook-type',
        'UserPromptSubmit',
        '--payload-file',
        '-'
      ],
      payload,
      { cwd, timeoutMs: HOOK_PROMPT_BUDGET_MS }
    );
    return hookAnswer(hookEventOutput(result));
  }

  if (spec.event === 'Stop') {
    if (!hasLaunchMission() && !hasIndexedSession(payload.session_id)) return hookAnswer({});
    const result = await runOvldHook(
      [
        'protocol',
        'hook-event',
        '--agent',
        DEFAULT_AGENT,
        '--hook-type',
        'Stop',
        '--payload-file',
        '-'
      ],
      payload,
      { cwd, timeoutMs: HOOK_STOP_STEP_BUDGET_MS }
    );
    return hookAnswer(hookEventOutput(result));
  }
}

// ---------------------------------------------------------------- Codex status line
//
// `terminal.statusSurface` for Codex (0.171+, feature `tui_extensions_statusline`). Codex finds a
// statusline provider by a tool whose `_meta["openai/ui"].entrypoints` names a `statusline`
// resource, then polls `resources/read` on that URI with the displayed thread's state in
// `params._meta["com.openai/codex-statusline-state"]`: one read at a time, one second to answer,
// one second between reads, and an error or a timeout stops polling until the person reselects
// the provider. So a read never fails and never waits long:
//
// - The provider replaces Codex's built-in footer, so the read always renders the model, folder
//   and context from the state Codex sent, fresh on every read.
// - The Overlord segment comes from `ovld status-line --agent codex --native-session-id <thread>
//   --ui-tree`, the same local-only command Claude's status line runs (binding by the native
//   session index or the launch environment, never the working directory). Its answer is cached
//   per thread for STATUS_LINE_SEGMENT_TTL_MS; one command runs at a time per thread, and a read
//   waits at most STATUS_LINE_READ_BUDGET_MS for it before answering with the previous segment.

const STATUS_LINE_ENABLED = DEFAULT_AGENT === 'codex' && !HOOKS_MODE;
const STATUS_LINE_URI = 'ui://overlord/status-line';
const STATUS_LINE_TOOL_NAME = 'overlord_status_line';
const STATUS_LINE_STATE_META = 'com.openai/codex-statusline-state';
const STATUS_LINE_SEGMENT_TTL_MS = 10_000;
const STATUS_LINE_READ_BUDGET_MS = 500;
const STATUS_LINE_COMMAND_TIMEOUT_MS = 5_000;
const STATUS_LINE_MAX_THREADS = 32;
const STATUS_LINE_MAX_ITEM_CHARS = 80;
const STATUS_LINE_MAX_SEGMENT_CHARS = 16_384;

const statusLineTool = {
  name: STATUS_LINE_TOOL_NAME,
  title: 'Overlord mission',
  description:
    "Codex status line provider: shows the Overlord mission and objective bound to the thread in Codex's footer. Select it in /statusline. Calling it only returns this description.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
  _meta: {
    'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: STATUS_LINE_URI }] }
  }
};

/** threadKey -> { segment, at, pending } */
const statusLineSegments = new Map();

function boundedText(value, max = STATUS_LINE_MAX_ITEM_CHARS) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

function statusLineText(color, text) {
  return { type: 'text', props: { color }, children: [text] };
}

/** The built-in items the provider replaces: model and effort, folder, context left. */
function statusLineBaseItems(thread) {
  const items = [];
  const model = isPlainObject(thread.model) ? thread.model : {};
  const modelName = boundedText(model.display_name);
  if (modelName) {
    const effort = boundedText(model.reasoning_level, 16);
    items.push(statusLineText('status-model', effort ? `${modelName} ${effort}` : modelName));
  }
  const workspace = isPlainObject(thread.workspace) ? thread.workspace : {};
  if (typeof workspace.cwd === 'string' && workspace.cwd.trim()) {
    const folder = boundedText(path.basename(workspace.cwd.trim()) || workspace.cwd);
    if (folder) items.push(statusLineText('status-path', folder));
  }
  const context = isPlainObject(thread.usage?.context) ? thread.usage.context : {};
  const used = context.used_percentage;
  if (typeof used === 'number' && Number.isFinite(used)) {
    const left = Math.min(100, Math.max(0, Math.round(100 - used)));
    items.push(statusLineText('status-usage', `${left}% context left`));
  }
  return items;
}

/** Accept only what `ovld status-line --ui-tree` prints: `null` or one element object. */
function parseStatusLineSegment(stdout) {
  const text = String(stdout).trim();
  if (!text || text.length > STATUS_LINE_MAX_SEGMENT_CHARS) return null;
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) && typeof value.type === 'string' ? value : null;
  } catch {
    return null;
  }
}

function runStatusLineSegment(threadId) {
  return new Promise(resolve => {
    const argv = ['status-line', '--agent', DEFAULT_AGENT, '--ui-tree'];
    if (threadId) argv.push('--native-session-id', threadId);
    let child;
    try {
      child = spawn(OVLD_BIN, argv, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    let stdout = '';
    let settled = false;
    const finish = segment => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(segment);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, STATUS_LINE_COMMAND_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      if (stdout.length <= STATUS_LINE_MAX_SEGMENT_CHARS) stdout += data;
    });
    child.on('error', () => finish(null));
    child.on('close', code => finish(code === 0 ? parseStatusLineSegment(stdout) : null));
  });
}

/** The cached Overlord segment for a thread, refreshed in the background when it is old. */
async function statusLineSegment(threadId) {
  const key = threadId ?? '';
  let entry = statusLineSegments.get(key);
  if (!entry) {
    if (statusLineSegments.size >= STATUS_LINE_MAX_THREADS) {
      statusLineSegments.delete(statusLineSegments.keys().next().value);
    }
    entry = { segment: null, at: 0, pending: null };
    statusLineSegments.set(key, entry);
  }
  if (Date.now() - entry.at < STATUS_LINE_SEGMENT_TTL_MS) return entry.segment;
  if (!entry.pending) {
    const current = entry;
    current.pending = runStatusLineSegment(threadId).then(segment => {
      current.segment = segment;
      current.at = Date.now();
      current.pending = null;
    });
  }
  let budget;
  await Promise.race([
    entry.pending,
    new Promise(resolve => {
      budget = setTimeout(resolve, STATUS_LINE_READ_BUDGET_MS);
    })
  ]);
  clearTimeout(budget);
  return entry.segment;
}

/** The footer for one `resources/read`. Never throws. */
async function renderCodexStatusLine(params) {
  try {
    const state = isPlainObject(params?._meta?.[STATUS_LINE_STATE_META])
      ? params._meta[STATUS_LINE_STATE_META]
      : {};
    const thread = isPlainObject(state.thread) ? state.thread : {};
    const threadId =
      typeof thread.id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(thread.id)
        ? thread.id
        : null;
    const items = statusLineBaseItems(thread);
    const segment = await statusLineSegment(threadId);
    if (segment) items.push(segment);
    if (items.length === 0) return null;
    const children = [];
    for (const item of items) {
      if (children.length > 0) children.push(statusLineText('status-metadata', '·'));
      children.push(item);
    }
    return { type: 'row', props: { gap: 1, wrap: 'nowrap' }, children };
  } catch {
    return null;
  }
}

async function handleStatusLineMethod(message) {
  if (message.method === 'resources/list') {
    return {
      resources: [
        {
          name: 'overlord-status-line',
          title: 'Overlord mission',
          uri: STATUS_LINE_URI,
          mimeType: 'application/json'
        }
      ]
    };
  }
  if (message.method === 'resources/templates/list') return { resourceTemplates: [] };
  if (message.method === 'resources/read') {
    if (message.params?.uri !== STATUS_LINE_URI) {
      throw Object.assign(new Error(`Unknown resource: ${String(message.params?.uri)}`), {
        code: -32002
      });
    }
    const tree = await renderCodexStatusLine(message.params);
    return {
      contents: [{ uri: STATUS_LINE_URI, mimeType: 'application/json', text: JSON.stringify(tree) }]
    };
  }
  return undefined;
}

async function handleMessage(message) {
  if (!message || typeof message !== 'object' || !('id' in message)) return;
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: STATUS_LINE_ENABLED
          ? { tools: { listChanged: false }, resources: { listChanged: false } }
          : { tools: { listChanged: false } },
        serverInfo: { name: 'overlord-__OVERLORD_ADAPTER_KEY__', version: '0.3.105' }
      }
    });
    return;
  }
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      // Hook tools are answered on tools/call but never listed: the harness hook names them
      // directly, and the model must not see or call them.
      result: { tools: HOOKS_MODE ? [] : STATUS_LINE_ENABLED ? [...tools, statusLineTool] : tools }
    });
    return;
  }
  if (STATUS_LINE_ENABLED && typeof message.method === 'string') {
    if (message.method.startsWith('resources/')) {
      try {
        const result = await handleStatusLineMethod(message);
        if (result !== undefined) {
          send({ jsonrpc: '2.0', id: message.id, result });
          return;
        }
      } catch (error) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: typeof error?.code === 'number' ? error.code : -32603,
            message: error instanceof Error ? error.message : String(error)
          }
        });
        return;
      }
    }
    if (message.method === 'tools/call' && message.params?.name === STATUS_LINE_TOOL_NAME) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [
            {
              type: 'text',
              text: `The Overlord status line is the resource ${STATUS_LINE_URI}. Select "Overlord mission" in /statusline to show it in the footer.`
            }
          ]
        }
      });
      return;
    }
  }
  if (message.method === 'tools/call') {
    const toolName = message.params?.name;
    const args = message.params?.arguments ?? {};
    try {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: HOOKS_MODE
          ? await callHookTool(toolName, args)
          : await callOverlordTool(toolName, args)
      });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32602, message: error instanceof Error ? error.message : String(error) }
      });
    }
    return;
  }
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }
  send({
    jsonrpc: '2.0',
    id: message.id,
    error: { code: -32601, message: `Method not found: ${message.method}` }
  });
}

// Messages are handled concurrently: a held decision hook must not delay other hook calls.
process.stdin.on('data', chunk => {
  for (const message of parseMessages(chunk)) void handleMessage(message);
});

process.stdin.resume();

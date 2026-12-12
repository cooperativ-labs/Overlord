import {
  readProjectJsonLinks,
  writeProjectJson
} from '@overlord/core/service/local-target/project-metadata';
import path from 'node:path';

import { flagBoolean, flagValue } from '../args.js';
import { listAccessibleProjects, resolveProjectByIdOrName } from '../discover-project-local.js';
import { CliError } from '../errors.js';
import { printJson } from '../output.js';
import { promptForProject } from '../select-prompt.js';

import { asRecord, type ManagementCommand } from './shared.js';

/**
 * `--workspace-resource-id <id>` links the new or existing resource to a shared
 * workspace resource identity (coo:1478); without it the resource keeps (or
 * gets) its own.
 */
function workspaceResourceIdBody(value: string | true | undefined): {
  workspaceResourceId?: string;
} {
  if (value === undefined) return {};
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new CliError({ message: 'Missing value for --workspace-resource-id <id>.' });
  }
  return { workspaceResourceId: trimmed };
}

/**
 * Normalize an `--access` flag into a `{ accessMode }` request fragment (coo:368).
 * Accepts `read` / `ro` and `read_write` / `read-write` / `rw`; anything else
 * (including absent) omits the field so the backend applies its default (primary
 * → read_write, non-primary → read).
 */
function resourceAccessModeBody(value: string | true | undefined): {
  accessMode?: 'read' | 'read_write';
} {
  if (typeof value !== 'string') return {};
  const normalized = value.trim().toLowerCase();
  if (normalized === 'read' || normalized === 'ro') return { accessMode: 'read' };
  if (normalized === 'read_write' || normalized === 'read-write' || normalized === 'rw') {
    return { accessMode: 'read_write' };
  }
  throw new CliError({
    message: `Invalid --access "${value}". Use "read" or "read_write".`
  });
}

function writeProjectJsonFromResource({
  directory,
  projectId,
  projectName,
  resource
}: {
  directory: string;
  projectId: string;
  projectName?: string | null;
  resource: unknown;
}): void {
  const record = asRecord(resource);
  if (typeof record.id !== 'string') return;
  // coo:368: `read` (reference) resources are never linked into
  // `.overlord/project.json` — only read & write resources are.
  if (record.accessMode === 'read') return;
  writeProjectJson({
    directoryPath: directory,
    projectId,
    projectName,
    resourceId: record.id,
    resourceKey: typeof record.resourceKey === 'string' ? record.resourceKey : undefined,
    executionTargetId:
      typeof record.executionTargetId === 'string' ? record.executionTargetId : undefined,
    isPrimary: record.isPrimary !== false
  });
}

export async function createProject({ runtime, parsed, json }: ManagementCommand): Promise<void> {
  const name = flagValue(parsed.flags, '--name') ?? parsed.positional.join(' ');
  if (!name) throw new CliError({ message: 'Missing --name' });
  const project = await runtime.backend.post<unknown>({
    path: '/api/projects',
    body: { name }
  });
  const projectId = asRecord(project).id;
  if (!flagBoolean(parsed.flags, '--no-directory') && typeof projectId === 'string') {
    const directory = flagValue(parsed.flags, '--directory') ?? process.cwd();
    const resource = await runtime.backend.post({
      path: `/api/projects/${encodeURIComponent(projectId)}/resources`,
      body: {
        directoryPath: directory,
        isPrimary: true
      }
    });
    const createdName = asRecord(project).name;
    writeProjectJsonFromResource({
      directory,
      projectId,
      projectName: typeof createdName === 'string' ? createdName : null,
      resource
    });
  }
  if (json) printJson({ project });
  else console.log(`Created project ${asRecord(project).name ?? name} (${projectId ?? 'unknown'})`);
}

export async function linkDirectory({ runtime, parsed, json }: ManagementCommand): Promise<void> {
  const directory = flagValue(parsed.flags, '--directory') ?? process.cwd();
  const existingLinks = readProjectJsonLinks(path.join(directory, '.overlord', 'project.json'));
  let projectId = flagValue(parsed.flags, '--project-id');
  if (!projectId) {
    const allProjects = await listAccessibleProjects({ backend: runtime.backend });
    const projects = allProjects.filter(project => project.status !== 'archived');
    if (projects.length === 0) {
      throw new CliError({
        message: 'No project found. Create one with `ovld create-project`.'
      });
    }
    if (process.stdin.isTTY) {
      const chosen = await promptForProject({ projects, directoryPath: directory });
      if (!chosen) {
        console.log('Cancelled. No changes made.');
        return;
      }
      projectId = chosen.id;
    } else {
      projectId = projects[0]?.id;
    }
  }
  if (!projectId) throw new CliError({ message: 'No project selected.' });
  const matchingLink = existingLinks.find(link => link.projectId === projectId);
  const resourceKey =
    flagValue(parsed.flags, '--key') ?? matchingLink?.resourceKey ?? existingLinks[0]?.resourceKey;
  const resource = await runtime.backend.post({
    path: `/api/projects/${encodeURIComponent(projectId)}/resources`,
    body: {
      directoryPath: directory,
      ...(resourceKey ? { resourceKey } : {}),
      isPrimary: flagValue(parsed.flags, '--primary') !== 'false',
      ...resourceAccessModeBody(flagValue(parsed.flags, '--access')),
      ...workspaceResourceIdBody(flagValue(parsed.flags, '--workspace-resource-id'))
    }
  });
  writeProjectJsonFromResource({ directory, projectId, resource });
  if (json) printJson({ resource });
  else console.log(`Linked ${directory} to project ${projectId}`);
}

export async function linkUrl({ runtime, parsed, json }: ManagementCommand): Promise<void> {
  const sourceUrl = flagValue(parsed.flags, '--url');
  if (!sourceUrl) throw new CliError({ message: 'Missing --url <git-url>' });
  const projectId = flagValue(parsed.flags, '--project-id');
  if (!projectId) throw new CliError({ message: 'Missing --project-id for URL resources.' });
  const resource = await runtime.backend.post({
    path: `/api/projects/${encodeURIComponent(projectId)}/resources`,
    body: {
      sourceUrl,
      resourceKey: flagValue(parsed.flags, '--key'),
      isPrimary: flagValue(parsed.flags, '--primary') !== 'false',
      ...resourceAccessModeBody(flagValue(parsed.flags, '--access')),
      ...workspaceResourceIdBody(flagValue(parsed.flags, '--workspace-resource-id'))
    }
  });
  if (json) printJson({ resource });
  else console.log(`Linked ${sourceUrl} to project ${projectId}`);
}

export async function registerExecutionTarget({
  runtime,
  parsed,
  json,
  rest
}: ManagementCommand): Promise<void> {
  // Announce the acting machine as an execution target, independent of any
  // launch/claim/resource-linking activity. Routes through the parentless
  // `register-target` protocol handler; the backend client attaches this
  // device's fingerprint/label headers automatically, so the server
  // provisions (or reuses) the target for THIS machine.
  const name = flagValue(parsed.flags, '--name') ?? parsed.positional.join(' ');
  const protocolFlags: Record<string, string> = {};
  if (name) protocolFlags['--name'] = name;
  const workspaceId = flagValue(parsed.flags, '--workspace-id');
  if (workspaceId) protocolFlags['--workspace-id'] = workspaceId;

  const result = await runtime.backend.post<unknown>({
    path: '/api/protocol/register-target',
    body: { args: rest, positional: parsed.positional, flags: protocolFlags, fileInputs: {} }
  });
  const record = asRecord(result);

  if (record.status === 'workspace_selection_required') {
    if (json) {
      printJson({ result });
    } else {
      const workspaces = Array.isArray(record.workspaces) ? record.workspaces : [];
      console.log(
        'You belong to more than one workspace. Re-run with --workspace-id set to one of:'
      );
      for (const entry of workspaces) {
        const ws = asRecord(entry);
        console.log(`  - ${ws.name ?? ws.id} (${ws.slug ?? ws.id})`);
      }
    }
    return;
  }

  if (json) {
    printJson({ result });
  } else {
    const target = asRecord(record.executionTarget);
    const ws = asRecord(record.workspace);
    console.log(
      `Registered execution target ${target.label ?? name ?? ''} ` +
        `(${target.executionTargetId ?? 'unknown'}) in workspace ${ws.name ?? ws.id ?? ''}`
    );
  }
}

// Board columns are project-scoped (coo:752): two projects in one workspace
// may name and order their statuses differently, so the only way to discover
// a board's columns is to ask the project that owns them. Read-only —
// status definitions are edited in project settings.

export async function listStatuses({ runtime, parsed, json }: ManagementCommand): Promise<void> {
  const sub = parsed.positional[0];
  if (sub !== 'list') {
    throw new CliError({
      message: 'Usage: ovld statuses list --project-id <id|slug|name> [--json]'
    });
  }
  const projectRef = flagValue(parsed.flags, '--project-id');
  if (!projectRef) {
    throw new CliError({
      message: 'Missing --project-id (accepts a project id, slug, or name)'
    });
  }
  const project = await resolveProjectByIdOrName({
    backend: runtime.backend,
    projectRef,
    workspaceRef: flagValue(parsed.flags, '--workspace-id')
  });
  const statuses = await runtime.backend.get<unknown[]>(
    `/api/projects/${encodeURIComponent(project.id)}/statuses`
  );
  if (json) printJson({ projectId: project.id, statuses });
  else {
    for (const status of statuses) {
      const record = asRecord(status);
      const flags = [
        record.isDefault === true ? 'default' : null,
        record.isTerminal === true ? 'terminal' : null
      ]
        .filter(Boolean)
        .join(',');
      console.log(
        `${record.position ?? ''}\t${record.key ?? ''}\t${record.name ?? ''}\t${record.type ?? ''}\t${flags}`
      );
    }
  }
}

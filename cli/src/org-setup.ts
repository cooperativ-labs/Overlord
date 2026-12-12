import type { AuthorizedWorkspaceDiscoveryDto } from '@overlord/contract';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { flagBoolean, flagValue, type ParsedArgs } from './args.js';
import { CliError } from './errors.js';
import { printJson } from './output.js';
import type { CliRuntime } from './runtime.js';

/** Bare-bones slug suggestion shown to an interactive user; the server derives the canonical one. */
function suggestSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 3) || 'org';
}

function promptText({
  question,
  defaultValue
}: {
  question: string;
  defaultValue?: string;
}): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  return new Promise<string>(resolve => {
    rl.question(`${question}${suffix}: `, answer => {
      rl.close();
      const trimmed = answer.trim();
      resolve(trimmed || defaultValue || '');
    });
  });
}

const DEFAULT_WORKSPACE_NAME = 'general';

const LOGO_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
};

/**
 * The caller's memberships. Read from the authorization projection rather than `GET /api/meta`
 * because a token minted before onboarding is bound to no organization, and `/api/meta` lists
 * nothing for it even after the caller has joined a workspace.
 */
function readMemberships(runtime: CliRuntime): Promise<AuthorizedWorkspaceDiscoveryDto> {
  return runtime.backend.get<AuthorizedWorkspaceDiscoveryDto>('/api/authorized-workspaces');
}

/**
 * `ovld org-setup`: creates an organization + first workspace for an
 * authenticated user with zero workspace memberships, via the same
 * `POST /api/onboarding` endpoint the web onboarding screen uses, so the two
 * clients cannot drift. A failed logo upload is a warning, not a rollback.
 */
export async function runOrgSetupCommand({
  runtime,
  parsed
}: {
  runtime: CliRuntime;
  parsed: ParsedArgs;
}): Promise<void> {
  const json = flagBoolean(parsed.flags, '--json');
  const noInput = flagBoolean(parsed.flags, '--no-input');
  const ifNeeded = flagBoolean(parsed.flags, '--if-needed');
  const interactive = !noInput && process.stdin.isTTY;

  const existing = await readMemberships(runtime);
  if (existing.workspaces.length > 0) {
    if (ifNeeded) {
      if (json) printJson({ skipped: true, reason: 'already has a workspace membership' });
      else console.log('Already a member of a workspace — nothing to do (--if-needed).');
      return;
    }
    throw new CliError({
      message:
        'You already belong to a workspace, so `ovld org-setup` does not apply.\n' +
        'Use `ovld create-project` to add a project to an existing workspace instead.'
    });
  }

  let organizationName = flagValue(parsed.flags, '--org-name');
  if (!organizationName && interactive) {
    organizationName = await promptText({ question: 'Organization name' });
  }
  if (!organizationName) {
    throw new CliError({ message: 'Missing --org-name' });
  }

  let workspaceName = flagValue(parsed.flags, '--workspace-name');
  if (!workspaceName && interactive) {
    workspaceName = await promptText({
      question: 'Workspace name',
      defaultValue: DEFAULT_WORKSPACE_NAME
    });
  }
  workspaceName = workspaceName || DEFAULT_WORKSPACE_NAME;

  let workspaceSlug = flagValue(parsed.flags, '--workspace-slug');
  if (!workspaceSlug && interactive) {
    workspaceSlug = await promptText({
      question: 'Workspace slug (advanced, leave blank to auto-derive)',
      defaultValue: suggestSlug(workspaceName)
    });
    if (workspaceSlug === suggestSlug(workspaceName)) workspaceSlug = undefined;
  }

  await runtime.backend.post({
    path: '/api/onboarding',
    body: {
      organizationName,
      workspaceName,
      ...(workspaceSlug ? { workspaceSlug } : {})
    }
  });

  // The onboarding response reflects the caller's authorization from before the call, so it never
  // selects the new organization or workspace. Onboarding requires zero memberships, so the only
  // membership now is the one it created.
  const created = await readMemberships(runtime);
  const membership = created.workspaces[0];
  if (!membership) {
    throw new CliError({
      message: 'Onboarding succeeded, but the new workspace is not listed in your memberships yet.'
    });
  }
  const organization = {
    id: membership.organizationId,
    // A token bound to no organization is not shown the organization itself.
    name:
      created.organizations.find(candidate => candidate.id === membership.organizationId)?.name ??
      organizationName.trim()
  };
  const workspace = {
    id: membership.workspaceId,
    slug: membership.slug,
    name: membership.name
  };

  const logoPath = flagValue(parsed.flags, '--logo');
  let logoWarning: string | null = null;
  if (logoPath) {
    try {
      const resolvedPath = path.resolve(logoPath);
      const bytes = readFileSync(resolvedPath);
      const contentType = LOGO_CONTENT_TYPES[path.extname(resolvedPath).toLowerCase()];
      if (!contentType) {
        throw new CliError({
          message: 'Logo must be a PNG, JPEG, GIF, or WebP image.'
        });
      }
      const stored = await runtime.backend.postRaw<{ url: string }>({
        path: '/api/uploads/organization-images',
        body: bytes,
        contentType,
        filename: path.basename(resolvedPath)
      });
      await runtime.backend.patch({
        path: `/api/organizations/${encodeURIComponent(organization.id)}`,
        body: { logoUrl: stored.url }
      });
    } catch (error) {
      logoWarning = error instanceof Error ? error.message : String(error);
    }
  }

  if (json) {
    printJson({ organization, workspace, logoWarning });
    return;
  }

  console.log(`Created organization "${organization.name}" (${organization.id})`);
  console.log(`Created workspace "${workspace.name}" (${workspace.slug})`);
  if (logoWarning) console.warn(`Warning: logo upload failed — ${logoWarning}`);
}

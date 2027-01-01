// Shared setup for the project resource write suites. The suites bind their database
// before importing `app.ts`, so this module must not import `app.ts`, `db.ts` or
// `repository.ts`; pass what it needs in instead.
import type { ProjectResourceReadCatalog, ProjectResourceWriteReceipt } from '@overlord/contract';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';

import type { createIntegrationTestDb } from './test-helpers.ts';

/**
 * Point Git at a fixed identity and no user or system config. Call the returned function
 * from the suite's `test.after` to put the environment back.
 */
export function isolateGitEnv() {
  const isolatedGit = {
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1'
  };
  const savedEnv = Object.fromEntries(Object.keys(isolatedGit).map(key => [key, process.env[key]]));
  Object.assign(process.env, isolatedGit);

  return () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

export function commitFile(cwd: string, file: string, content: string, message: string) {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, ['add', '--', file]);
  git(cwd, ['commit', '-qm', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

/** The signed-in HTTP calls the suites make against one project's resource routes. */
export function projectResourceClient({
  baseUrl,
  projectId,
  secret,
  db
}: {
  baseUrl: string;
  projectId: string;
  secret: string;
  db: Awaited<ReturnType<typeof createIntegrationTestDb>>['db'];
}) {
  const headers = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };
  const base = `${baseUrl}/api/projects/${projectId}`;
  const catalog = async () =>
    (await (
      await fetch(`${base}/resource-reads`, { headers })
    ).json()) as ProjectResourceReadCatalog;
  const post = (
    body: unknown,
    options: { signal?: AbortSignal; headers?: Record<string, string> } = {}
  ) =>
    fetch(`${base}/resource-writes`, {
      method: 'POST',
      headers: options.headers ?? headers,
      body: JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {})
    });
  const receipt = async (operationId: string) => {
    const response = await fetch(`${base}/resource-writes/${operationId}`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return (await response.json()) as ProjectResourceWriteReceipt;
  };
  const queuedCount = () =>
    (
      db
        .prepare('SELECT count(*) AS total FROM execution_requests WHERE project_id = ?')
        .get(projectId) as { total: number }
    ).total;

  return { headers, base, catalog, post, receipt, queuedCount };
}

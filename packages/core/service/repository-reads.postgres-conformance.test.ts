import { PERMISSIONS } from '@overlord/auth';
import { PROJECT_RESOURCE_READ_CAPABILITY } from '@overlord/contract';
import {
  createPostgresSessionClient,
  createSqliteClient,
  type DatabaseClient,
  migratePostgres,
  openInMemoryDatabase
} from '@overlord/database';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { InProcessProvider } from './local-target/in-process-provider.ts';
import { RunnerQueueProvider } from './local-target/runner-queue-provider.ts';
import { createServiceContext, type ServiceContext } from './context.ts';
import { ServiceError } from './errors.ts';
import { claimNextExecutionRequest } from './execution-requests.ts';
import { recordRunnerHeartbeat } from './execution-target-runners.ts';
import { backendHostFingerprint } from './execution-targets.ts';
import { executeLocalTargetMutation } from './local-target-mutation-runner.ts';
import {
  completeLocalTargetMutationRequest,
  createLocalTargetMutationRequest,
  parseLocalTargetMutation
} from './local-target-mutations.ts';
import {
  listProjectResourceReadCatalog,
  READ_PROJECT_RESOURCE,
  resolveProjectResourceReadSource,
  WRITE_PROJECT_RESOURCE
} from './project-resource-read-bindings.ts';
import { createProject } from './projects.ts';
import { parseRepositoryReadRequest, performRepositoryRead } from './repository-reads.ts';
import { seedServiceOperator } from './test-helpers.ts';
import { newId, nowIso } from './util.ts';

/**
 * Repository reads (coo:1108.zg8m) on both editions: a remote target holding
 * two resources, the gateway queueing a mission-less read for the non-primary
 * one, the real claim resolving that resource (not the primary) to a
 * directory, and the stored result coming back — plus operation-id reuse.
 */

interface Adapter {
  label: string;
  create: () => Promise<{ client: DatabaseClient; teardown: () => Promise<void> }>;
}

const adapters: Adapter[] = [
  {
    label: 'sqlite',
    create: async () => {
      const client = createSqliteClient(openInMemoryDatabase());
      await seedServiceOperator({ db: client });
      return { client, teardown: () => client.close() };
    }
  }
];
const pgUrl = process.env.TEST_DATABASE_URL;
if (pgUrl) {
  adapters.push({
    label: 'postgres',
    create: async () => {
      const pg = await import('pg');
      const Pool = (pg.default ?? pg).Pool;
      const schema = `ovld_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const admin = new Pool({ connectionString: pgUrl });
      await admin.query(`CREATE SCHEMA ${schema}`);
      const scoped = new Pool({ connectionString: pgUrl });
      const session = await scoped.connect();
      await session.query(`SET search_path TO ${schema}`);
      const client = createPostgresSessionClient(session);
      await migratePostgres(client);
      await seedServiceOperator({ db: client });
      return {
        client,
        teardown: async () => {
          session.release();
          await scoped.end();
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          await admin.end();
        }
      };
    }
  });
}

function gitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ovld-rr-conf-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@e',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@e'
  };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env });
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  execFileSync('git', ['add', '.'], { cwd: dir, env });
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir, env });
  return dir;
}

/** A remote target (not this machine) with a live runner and two linked resources. */
async function seedRemoteTarget(ctx: ServiceContext) {
  const now = nowIso();
  const project = await createProject({ ctx, name: `Reads ${randomUUID().slice(0, 6)}` });
  const deviceId = newId();
  const executionTargetId = newId();
  const fingerprint = `fp-${randomUUID()}`;
  await ctx.db.run(
    `INSERT INTO devices (id, workspace_id, fingerprint, label, platform, status, last_seen_at,
        metadata_json, created_at, updated_at, revision)
      VALUES (?, ?, ?, 'Remote Mac', 'darwin', 'active', ?, '{}', ?, ?, 1)`,
    [deviceId, ctx.workspace.id, fingerprint, now, now, now]
  );
  await ctx.db.run(
    `INSERT INTO execution_targets (id, workspace_id, device_id, owner_workspace_user_id, type,
        label, status, connection_json, created_at, updated_at, revision)
      VALUES (?, ?, ?, ?, 'local', 'Remote Mac', 'active', '{}', ?, ?, 1)`,
    [executionTargetId, ctx.workspace.id, deviceId, ctx.actorWorkspaceUserId, now, now]
  );
  await ctx.db.run(
    `INSERT INTO workspace_user_execution_targets (id, workspace_id, workspace_user_id,
        execution_target_id, access_status, created_at, updated_at, revision)
      VALUES (?, ?, ?, ?, 'active', ?, ?, 1)`,
    [newId(), ctx.workspace.id, ctx.actorWorkspaceUserId, executionTargetId, now, now]
  );
  const dirs = {
    primary: gitRepo({ 'primary.txt': 'primary\n' }),
    mobile: gitRepo({ 'mobile.swift': 'let mobile = true\n' })
  };
  for (const [key, dir] of Object.entries(dirs)) {
    const resourceId = newId();
    await ctx.db.run(
      `INSERT INTO project_resources (id, workspace_id, project_id, resource_key, label, is_primary,
          status, metadata_json, created_at, updated_at, revision)
        VALUES (?, ?, ?, ?, ?, ?, 'active', '{}', ?, ?, 1)`,
      [resourceId, ctx.workspace.id, project.id, key, key, key === 'primary' ? 1 : 0, now, now]
    );
    await ctx.db.run(
      `INSERT INTO project_resource_sources (id, workspace_id, project_id, resource_id,
          execution_target_id, source_kind, descriptor_json, created_at, updated_at, revision)
        VALUES (?, ?, ?, ?, ?, 'local_checkout', ?, ?, ?, 1)`,
      [
        newId(),
        ctx.workspace.id,
        project.id,
        resourceId,
        executionTargetId,
        JSON.stringify({ path: dir }),
        now,
        now
      ]
    );
  }
  await recordRunnerHeartbeat({
    ctx,
    executionTargetId,
    runnerInstanceId: 'conformance-runner',
    relation: 'adopted'
  });
  return { projectId: project.id, executionTargetId, dirs, fingerprint };
}

async function drain(ctx: ServiceContext, executionTargetId: string): Promise<string | null> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const claimed = await claimNextExecutionRequest({
      ctx,
      runner: { executionTargetId, runnerInstanceId: 'conformance-runner', relation: 'adopted' }
    });
    if (claimed) {
      const mutation = parseLocalTargetMutation(claimed.metadata);
      assert.ok(mutation);
      const result = await executeLocalTargetMutation({
        mutation,
        provider: new InProcessProvider({
          executionTargetId,
          deviceLabel: null,
          transport: 'in_process'
        }),
        workingDirectory: claimed.workingDirectory
      });
      await completeLocalTargetMutationRequest({ ctx, requestId: claimed.id, result });
      return claimed.workingDirectory;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return null;
}

for (const adapter of adapters) {
  describe(`repository reads conformance [${adapter.label}]`, () => {
    it('reads a non-primary resource on a remote target through the real claim, and reuses the operation id', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const ctx = await createServiceContext({ db: client, source: 'webapp' });
        const seeded = await seedRemoteTarget(ctx);
        const request = parseRepositoryReadRequest({
          operation: 'read_file',
          operationId: `op-conf-${randomUUID()}`,
          projectId: seeded.projectId,
          executionTargetId: seeded.executionTargetId,
          resourceKey: 'mobile',
          relativePath: 'mobile.swift'
        });
        const [result, workingDirectory] = await Promise.all([
          performRepositoryRead({
            ctx,
            request,
            scopeKey: 'conformance',
            timeoutMs: 10_000,
            queueOptions: { pollIntervalMs: 10 }
          }),
          drain(ctx, seeded.executionTargetId)
        ]);
        assert.equal(workingDirectory, path.resolve(seeded.dirs.mobile));
        assert.equal(result.outcome, 'ok');
        assert.equal((result.data as { content: string }).content, 'let mobile = true');

        const retried = await performRepositoryRead({
          ctx,
          request,
          scopeKey: 'conformance',
          timeoutMs: 2_000
        });
        assert.equal(retried.outcome, 'ok');
        const rows = await client.all<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM execution_requests WHERE workspace_id = ? AND mission_id IS NULL`,
          [ctx.workspace.id]
        );
        assert.equal(Number(rows[0]?.n), 1);

        await assert.rejects(
          performRepositoryRead({
            ctx,
            request: { ...request, relativePath: 'other.swift' },
            scopeKey: 'conformance'
          }),
          (error: unknown) => error instanceof ServiceError && error.code === 'operation_conflict'
        );
      } finally {
        await teardown();
      }
    });

    it('intersects resource read and write permissions with the requester token scope', async () => {
      const { client, teardown } = await adapter.create();
      let dirs: Awaited<ReturnType<typeof seedRemoteTarget>>['dirs'] | undefined;
      try {
        const ctx = await createServiceContext({ db: client, source: 'webapp' });
        const { projectId, executionTargetId, dirs: checkouts } = await seedRemoteTarget(ctx);
        dirs = checkouts;
        const [resource] = await listProjectResourceReadCatalog(ctx, projectId);
        assert.ok(resource?.canWrite);
        const { sourceId, sourceRevision } = resource.sources[0]!;
        const source = {
          sourceId,
          sourceRevision,
          resourceKey: resource.resourceKey,
          executionTargetId
        };
        const readOnly = {
          ...ctx,
          actorTokenId: 'scoped-token',
          actorTokenScopes: [PERMISSIONS.PROJECT_READ]
        };
        const noProjectAccess = { ...readOnly, actorTokenScopes: [PERMISSIONS.MISSION_READ] };

        assert.ok(await resolveProjectResourceReadSource({ ctx: readOnly, projectId, source }));
        assert.equal(
          (await listProjectResourceReadCatalog(readOnly, projectId))[0]?.canWrite,
          false
        );
        assert.equal(
          await resolveProjectResourceReadSource({ ctx: noProjectAccess, projectId, source }),
          null
        );
        assert.equal(
          await resolveProjectResourceReadSource({
            ctx: readOnly,
            projectId,
            source,
            access: 'write'
          }),
          null
        );
        for (const [requester, capability] of [
          [noProjectAccess, READ_PROJECT_RESOURCE],
          [readOnly, WRITE_PROJECT_RESOURCE]
        ] as const) {
          await assert.rejects(
            createLocalTargetMutationRequest({
              ctx: requester,
              projectId,
              executionTargetId,
              kind: 'capability_call',
              capability,
              input: source
            }),
            (error: unknown) => error instanceof ServiceError && error.status === 403
          );
        }
      } finally {
        if (dirs)
          for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true });
        await teardown();
      }
    });

    it('serves web resource reads through the owning native registration and clears queue content', async () => {
      const { client, teardown } = await adapter.create();
      let dirs: Awaited<ReturnType<typeof seedRemoteTarget>>['dirs'] | undefined;
      try {
        const ctx = await createServiceContext({ db: client, source: 'webapp' });
        const {
          projectId,
          executionTargetId,
          fingerprint,
          dirs: checkouts
        } = await seedRemoteTarget(ctx);
        dirs = checkouts;
        const capabilities = { [PROJECT_RESOURCE_READ_CAPABILITY]: true };
        const runner = {
          executionTargetId,
          runnerInstanceId: 'native-read-conformance',
          relation: 'native' as const,
          capabilities
        };
        if (client.dialect === 'sqlite') {
          await client.run(
            'UPDATE devices SET fingerprint = ? WHERE workspace_id = ? AND fingerprint = ?',
            [backendHostFingerprint(), ctx.workspace.id, fingerprint]
          );
        }
        const runnerCtx = {
          ...ctx,
          clientDevice: {
            deviceFingerprint: fingerprint,
            deviceLabel: 'Remote Mac',
            devicePlatform: 'darwin'
          }
        };
        await recordRunnerHeartbeat({ ctx, ...runner });
        const catalog = await listProjectResourceReadCatalog(ctx, projectId);
        const mobile = catalog.find(resource => resource.resourceKey === 'mobile')!;
        const { sourceId, sourceRevision, availability } = mobile.sources[0]!;
        assert.equal(availability, 'ready');
        const binding = {
          sourceId,
          sourceRevision,
          resourceKey: mobile.resourceKey,
          executionTargetId
        };
        assert.deepEqual(
          await resolveProjectResourceReadSource({ ctx, projectId, source: binding }),
          {
            resourceId: mobile.id,
            repoPath: dirs.mobile
          }
        );
        const queue = new RunnerQueueProvider(
          { executionTargetId, deviceLabel: null, transport: 'runner_queue' },
          {
            ctx: {
              ...ctx,
              actorTokenId: 'scoped-read-token',
              actorTokenScopes: [PERMISSIONS.PROJECT_READ]
            },
            projectId,
            resourceKey: mobile.resourceKey,
            pollIntervalMs: 10,
            readTimeoutMs: 3000
          }
        );
        const waiting = queue.readProjectResource({
          ...binding,
          operation: 'read_file',
          relativePath: 'mobile.swift',
          repoPath: '',
          resourceId: mobile.id
        });
        let claimed: Awaited<ReturnType<typeof claimNextExecutionRequest>> = null;
        for (let attempt = 0; attempt < 100 && !claimed; attempt++) {
          claimed = await claimNextExecutionRequest({ ctx: runnerCtx, projectId, runner });
          if (!claimed) await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!claimed) await waiting;
        assert.ok(claimed);
        assert.equal(claimed.workingDirectory, dirs.mobile);
        const mutation = parseLocalTargetMutation(claimed.metadata);
        assert.ok(mutation);
        const result = await executeLocalTargetMutation({
          mutation,
          workingDirectory: claimed.workingDirectory
        });
        await completeLocalTargetMutationRequest({ ctx: runnerCtx, requestId: claimed.id, result });
        const completed = await waiting;
        assert.ok(completed.ok);
        assert.equal(completed.value.outcome, 'ok');
        assert.equal((completed.value.data as { content: string }).content, 'let mobile = true');
        const row = await client.get<{
          metadata_json: string;
          resolved_working_directory: string | null;
        }>(
          'SELECT metadata_json, resolved_working_directory FROM execution_requests WHERE id = ?',
          [claimed.id]
        );
        assert.equal(row?.metadata_json, '{}');
        assert.equal(row?.resolved_working_directory, null);
      } finally {
        if (dirs)
          for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true });
        await teardown();
      }
    });
  });
}

import { createSqliteClient, openInMemoryDatabase } from '@overlord/database';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createServiceContext, type ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { recordResolvedLaunchConfigEvent } from './execution-requests.js';
import { recordRunnerHeartbeat } from './execution-target-runners.js';
import { ensureCallerDeviceTarget, ensureClientDeviceTarget } from './execution-targets.js';
import { createMissionWithObjectives } from './missions.js';
import {
  deleteWorkspaceExecutionTarget,
  getProjectExecutionTargetSelection,
  listEligibleProjectExecutionTargets,
  listWorkspaceExecutionTargets,
  parseAgentConfigs,
  PROJECT_EXECUTION_TARGET_PREFERENCE_KEY,
  registerActingExecutionTarget,
  renameWorkspaceExecutionTarget,
  resolveClaimLaunchConfig,
  resolveLaunchConfig,
  resolveLaunchExecutionTarget,
  resolveProjectExecutionTargetForLaunch,
  updateProjectExecutionTargetSelection,
  updateWorkspaceExecutionTargetStatus
} from './project-execution-target.js';
import { addProjectResource, createProject } from './projects.js';
import { createIsolatedCheckout } from './test-checkout.ts';
import { seedServiceOperator } from './test-helpers.js';
import { newId, nowIso } from './util.js';

async function setup() {
  const db = createSqliteClient(openInMemoryDatabase());
  await seedServiceOperator({ db });
  const ctx = await createServiceContext({ db, source: 'cli' });
  return { db, ctx };
}

async function insertPrimaryResource({
  ctx,
  projectId,
  executionTargetId,
  resourcePath
}: {
  ctx: Awaited<ReturnType<typeof createServiceContext>>;
  projectId: string;
  executionTargetId: string;
  resourcePath: string;
}): Promise<string> {
  const now = nowIso();
  const resourceId = newId();
  await ctx.db.run(
    `INSERT INTO project_resources
         (id, workspace_id, project_id, resource_key, label, is_primary, status,
          metadata_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, 'primary', 'Primary', 1, 'active', '{}', ?, ?, 1)`,
    [resourceId, ctx.workspace.id, projectId, now, now]
  );
  await ctx.db.run(
    `INSERT INTO project_resource_sources
         (id, workspace_id, project_id, resource_id, execution_target_id, source_kind, descriptor_json,
          created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, 'local_checkout', ?, ?, ?, 1)`,
    [
      newId(),
      ctx.workspace.id,
      projectId,
      resourceId,
      executionTargetId,
      JSON.stringify({ path: resourcePath }),
      now,
      now
    ]
  );
  return resourceId;
}

async function seedSecondTarget(
  ctx: Awaited<ReturnType<typeof createServiceContext>>,
  label: string
): Promise<string> {
  const now = nowIso();
  const deviceId = newId();
  await ctx.db.run(
    `INSERT INTO devices
         (id, workspace_id, fingerprint, label, platform, status, last_seen_at,
          metadata_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, 'linux', 'active', ?, '{}', ?, ?, 1)`,
    [deviceId, ctx.workspace.id, `fp-${label}`, label, now, now, now]
  );
  const targetId = newId();
  await ctx.db.run(
    `INSERT INTO execution_targets
         (id, workspace_id, device_id, owner_workspace_user_id, type, label, status,
          connection_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, 'local', ?, 'active', '{}', ?, ?, 1)`,
    [targetId, ctx.workspace.id, deviceId, ctx.actorWorkspaceUserId, label, now, now]
  );
  await ctx.db.run(
    `INSERT INTO workspace_user_execution_targets
         (id, workspace_id, workspace_user_id, execution_target_id, access_status,
          created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, 'active', ?, ?, 1)`,
    [newId(), ctx.workspace.id, ctx.actorWorkspaceUserId, targetId, now, now]
  );
  return targetId;
}

describe('project execution target selection', () => {
  it('listing eligible targets does not provision the caller device target', async () => {
    const { ctx, db } = await setup();
    const project = await createProject({ ctx, name: 'Read-only list' });
    const before = (await db.get(
      `SELECT COUNT(*) AS n FROM execution_targets WHERE workspace_id = ? AND deleted_at IS NULL`,
      [ctx.workspace.id]
    )) as { n: number };

    await listEligibleProjectExecutionTargets({ ctx, projectId: project.id });

    const after = (await db.get(
      `SELECT COUNT(*) AS n FROM execution_targets WHERE workspace_id = ? AND deleted_at IS NULL`,
      [ctx.workspace.id]
    )) as { n: number };
    assert.equal(after.n, before.n);
  });

  it('lists eligible targets that have a primary resource on the target', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Target Select' });
    const caller = await ensureCallerDeviceTarget({ ctx });
    const resourcePath = createIsolatedCheckout('ovld-target-select-');
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: resourcePath,
      isPrimary: true
    });

    const vmTargetId = await seedSecondTarget(ctx, 'CI VM');
    await insertPrimaryResource({
      ctx,
      projectId: project.id,
      executionTargetId: vmTargetId,
      resourcePath: createIsolatedCheckout('ovld-target-select-vm-')
    });

    const selection = await getProjectExecutionTargetSelection({ ctx, projectId: project.id });
    const ids = selection.eligibleTargets.map(t => t.executionTargetId).sort();
    assert.deepEqual(ids, [caller.executionTargetId, vmTargetId].sort());
    assert.equal(selection.selectedExecutionTargetId, null);
  });

  it('persists and resolves the selected execution target for launch', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Launch Target' });
    const caller = await ensureCallerDeviceTarget({ ctx });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-launch-target-'),
      isPrimary: true
    });
    const vmTargetId = await seedSecondTarget(ctx, 'Remote VM');
    await insertPrimaryResource({
      ctx,
      projectId: project.id,
      executionTargetId: vmTargetId,
      resourcePath: createIsolatedCheckout('ovld-launch-target-vm-')
    });

    await updateProjectExecutionTargetSelection({
      ctx,
      projectId: project.id,
      executionTargetId: vmTargetId
    });

    const selection = await getProjectExecutionTargetSelection({ ctx, projectId: project.id });
    assert.equal(selection.selectedExecutionTargetId, vmTargetId);

    const stamped = await resolveProjectExecutionTargetForLaunch({ ctx, projectId: project.id });
    assert.equal(stamped, vmTargetId);

    await updateProjectExecutionTargetSelection({
      ctx,
      projectId: project.id,
      executionTargetId: null
    });
    const fallback = await resolveProjectExecutionTargetForLaunch({ ctx, projectId: project.id });
    assert.equal(fallback, null);
    assert.notEqual(caller.executionTargetId, vmTargetId);
  });

  it('auto-selects when exactly one eligible target exists', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Single Target' });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-single-target-'),
      isPrimary: true
    });
    const caller = await ensureCallerDeviceTarget({ ctx });
    const stamped = await resolveProjectExecutionTargetForLaunch({ ctx, projectId: project.id });
    assert.equal(stamped, caller.executionTargetId);
  });

  it('resolveLaunchExecutionTarget does not fall back to caller device configs when ambiguous', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Ambiguous Launch' });
    const caller = await ensureCallerDeviceTarget({ ctx });
    await ctx.db.run(
      `UPDATE user_execution_target_preferences
          SET agent_configs_json = ?
        WHERE id = ?`,
      [
        JSON.stringify({ codex: { preCommand: 'caller-only', flags: ['--x'] } }),
        caller.preferenceId
      ]
    );
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-ambiguous-launch-'),
      isPrimary: true
    });
    const vmTargetId = await seedSecondTarget(ctx, 'Other VM');
    await insertPrimaryResource({
      ctx,
      projectId: project.id,
      executionTargetId: vmTargetId,
      resourcePath: createIsolatedCheckout('ovld-ambiguous-launch-vm-')
    });

    const launch = await resolveLaunchExecutionTarget({ ctx, projectId: project.id });
    assert.equal(launch.executionTargetId, null);
    assert.deepEqual(launch.agentConfigs, {});
  });

  it('resolveLaunchExecutionTarget loads configs for the stamped target', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Stamped Configs' });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-stamped-configs-'),
      isPrimary: true
    });
    const caller = await ensureCallerDeviceTarget({ ctx });
    await ctx.db.run(
      `UPDATE user_execution_target_preferences
          SET agent_configs_json = ?
        WHERE id = ?`,
      [JSON.stringify({ codex: { preCommand: 'run-it', flags: [] } }), caller.preferenceId]
    );

    const launch = await resolveLaunchExecutionTarget({ ctx, projectId: project.id });
    assert.equal(launch.executionTargetId, caller.executionTargetId);
    assert.deepEqual(launch.agentConfigs.codex, { preCommand: 'run-it', flags: [] });
  });

  it('stamps an explicit reachable target and rejects a disabled override', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Explicit launch target' });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-explicit-launch-'),
      isPrimary: true
    });
    const target = await ensureCallerDeviceTarget({ ctx });

    await recordRunnerHeartbeat({
      ctx,
      executionTargetId: target.executionTargetId,
      runnerInstanceId: 'explicit-launch-runner',
      relation: 'native'
    });

    const launch = await resolveLaunchExecutionTarget({
      ctx,
      projectId: project.id,
      executionTargetId: target.executionTargetId
    });
    assert.equal(launch.executionTargetId, target.executionTargetId);

    await updateWorkspaceExecutionTargetStatus({
      ctx,
      executionTargetId: target.executionTargetId,
      status: 'disabled'
    });
    await assert.rejects(
      () =>
        resolveLaunchExecutionTarget({
          ctx,
          projectId: project.id,
          executionTargetId: target.executionTargetId
        }),
      (error: unknown) =>
        error instanceof ServiceError && error.code === 'execution_target_not_eligible'
    );
  });

  it('rejects selecting a target that cannot reach a primary resource', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Ineligible' });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-ineligible-'),
      isPrimary: true
    });
    const orphanTargetId = await seedSecondTarget(ctx, 'Orphan');

    await assert.rejects(
      () =>
        updateProjectExecutionTargetSelection({
          ctx,
          projectId: project.id,
          executionTargetId: orphanTargetId
        }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'execution_target_not_eligible');
        return true;
      }
    );
  });

  it('keeps workspace setup targets separate from eligibility and scopes saved defaults', async () => {
    const { ctx, db } = await setup();
    const project = await createProject({ ctx, name: 'Shared checkout' });
    const otherProject = await createProject({ ctx, name: 'Other project' });
    const first = await seedSecondTarget(ctx, 'Computer A');
    const second = await seedSecondTarget(ctx, 'Computer B');
    const firstPath = createIsolatedCheckout('ovld-setup-first-');
    const secondPath = createIsolatedCheckout('ovld-setup-second-');
    const resourceId = await insertPrimaryResource({
      ctx,
      projectId: project.id,
      executionTargetId: first,
      resourcePath: firstPath
    });
    await insertPrimaryResource({
      ctx,
      projectId: otherProject.id,
      executionTargetId: first,
      resourcePath: firstPath
    });
    assert.deepEqual(
      (await listWorkspaceExecutionTargets({ ctx }))
        .filter(target => target.hasCurrentUserAccess)
        .map(target => target.id),
      [first, second]
    );
    assert.deepEqual(
      (await listEligibleProjectExecutionTargets({ ctx, projectId: project.id })).map(
        target => target.executionTargetId
      ),
      [first]
    );

    const now = nowIso();
    await db.run(
      `INSERT INTO project_resource_sources
         (id, workspace_id, project_id, resource_id, execution_target_id, source_kind,
          descriptor_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, 'local_checkout', ?, ?, ?, 1)`,
      [
        newId(),
        ctx.workspace.id,
        project.id,
        resourceId,
        second,
        JSON.stringify({ path: secondPath }),
        now,
        now
      ]
    );
    await updateProjectExecutionTargetSelection({
      ctx,
      projectId: project.id,
      executionTargetId: second
    });
    const reloaded = await getProjectExecutionTargetSelection({ ctx, projectId: project.id });
    assert.equal(reloaded.selectedExecutionTargetId, second);
    assert.deepEqual(
      reloaded.eligibleTargets.map(target => target.executionTargetId),
      [first, second]
    );
    assert.equal(
      (
        await getProjectExecutionTargetSelection({
          ctx,
          projectId: otherProject.id
        })
      ).selectedExecutionTargetId,
      first
    );

    const otherUser = await seedServiceOperator({
      db,
      workspaceId: ctx.workspace.id,
      profileId: 'other-user',
      workspaceUserId: 'other-member'
    });
    for (const target of [first, second]) {
      await db.run(
        `INSERT INTO workspace_user_execution_targets
           (id, workspace_id, workspace_user_id, execution_target_id, access_status,
            created_at, updated_at, revision)
         VALUES (?, ?, ?, ?, 'active', ?, ?, 1)`,
        [newId(), ctx.workspace.id, otherUser, target, now, now]
      );
    }
    const otherSelection = await getProjectExecutionTargetSelection({
      ctx: { ...ctx, actorWorkspaceUserId: otherUser },
      projectId: project.id
    });
    assert.equal(otherSelection.selectedExecutionTargetId, null);
    assert.deepEqual(
      otherSelection.eligibleTargets.map(target => target.executionTargetId),
      [first, second]
    );
  });

  it('stores preference under the documented preferences_json key', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Pref Key' });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-pref-key-'),
      isPrimary: true
    });
    const caller = await ensureCallerDeviceTarget({ ctx });
    await updateProjectExecutionTargetSelection({
      ctx,
      projectId: project.id,
      executionTargetId: caller.executionTargetId
    });
    const row = (await ctx.db.get(
      `SELECT preferences_json FROM project_user_preferences
          WHERE project_id = ? AND workspace_user_id = ? AND deleted_at IS NULL`,
      [project.id, ctx.actorWorkspaceUserId]
    )) as { preferences_json: string };
    const prefs = JSON.parse(row.preferences_json) as Record<string, string>;
    assert.equal(prefs[PROJECT_EXECUTION_TARGET_PREFERENCE_KEY], caller.executionTargetId);
  });
});

describe('resolveClaimLaunchConfig', () => {
  it('prefers an objective override, then the selected resource source default', async () => {
    const { ctx } = await setup();
    const caller = await ensureCallerDeviceTarget({ ctx });
    const project = await createProject({ ctx, name: 'Resource source defaults' });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: createIsolatedCheckout('ovld-source-default-'),
      resourceKey: 'ios',
      isPrimary: true
    });
    await ctx.db.run(
      `UPDATE project_resource_sources
          SET descriptor_json = ?
        WHERE project_id = ? AND execution_target_id = ? AND source_kind = 'local_checkout'`,
      [
        JSON.stringify({
          path: '/tmp/ios',
          launchDefaults: {
            codex: { preCommand: 'xcrun', flags: [{ name: '--ios' }] }
          }
        }),
        project.id,
        caller.executionTargetId
      ]
    );

    const fromSource = await resolveLaunchConfig({
      ctx,
      objectiveLaunchConfigJson: null,
      executionTargetId: caller.executionTargetId,
      agentKey: 'codex',
      userConfigs: { codex: { preCommand: 'user-default', flags: [] } },
      projectId: project.id,
      objectiveResourceKey: 'ios'
    });
    assert.equal(fromSource.source, 'resource_source');
    assert.deepEqual(fromSource.config, {
      preCommand: 'xcrun',
      flags: [{ name: '--ios', value: null }]
    });

    const explicit = await resolveLaunchConfig({
      ctx,
      objectiveLaunchConfigJson: JSON.stringify({
        '*': { codex: { preCommand: 'objective', flags: [{ name: '--explicit' }] } }
      }),
      executionTargetId: caller.executionTargetId,
      agentKey: 'codex',
      userConfigs: {},
      projectId: project.id,
      objectiveResourceKey: 'ios'
    });
    assert.equal(explicit.source, 'objective');
    assert.deepEqual(explicit.config, {
      preCommand: 'objective',
      flags: [{ name: '--explicit', value: null }]
    });
  });

  it('returns the queue-time snapshot unchanged when it carries pre-command or flags', async () => {
    const { ctx } = await setup();
    const caller = await ensureCallerDeviceTarget({ ctx });
    // Seed a different per-target config to prove it is NOT consulted when the
    // snapshot already carries mechanics (preserves explicit queue-time resolution).
    await ctx.db.run(
      `UPDATE user_execution_target_preferences SET agent_configs_json = ? WHERE id = ?`,
      [
        JSON.stringify({ codex: { preCommand: 'device-config', flags: ['--device'] } }),
        caller.preferenceId
      ]
    );
    const project = await createProject({ ctx, name: 'Snapshot Wins' });
    const mission = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'x' }]
    });
    const snapshot = { preCommand: 'from-snapshot', flags: [{ name: '--snap' }] };

    const resolved = await resolveClaimLaunchConfig({
      ctx,
      snapshot,
      agentKey: 'codex',
      claimingExecutionTargetId: caller.executionTargetId,
      objectiveId: mission.objectives[0]!.id
    });

    assert.deepEqual(resolved, snapshot);
  });

  it('recovers the user per-target config at claim time when the snapshot is empty', async () => {
    const { ctx } = await setup();
    const caller = await ensureCallerDeviceTarget({ ctx });
    await ctx.db.run(
      `UPDATE user_execution_target_preferences SET agent_configs_json = ? WHERE id = ?`,
      [
        JSON.stringify({ codex: { preCommand: 'nvm use 20', flags: ['--permission-mode auto'] } }),
        caller.preferenceId
      ]
    );
    const project = await createProject({ ctx, name: 'Claim Recovers' });
    const mission = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'x' }]
    });

    const resolved = await resolveClaimLaunchConfig({
      ctx,
      snapshot: { preCommand: '', flags: [] },
      agentKey: 'codex',
      claimingExecutionTargetId: caller.executionTargetId,
      objectiveId: mission.objectives[0]!.id
    });

    assert.deepEqual(resolved, {
      preCommand: 'nvm use 20',
      flags: [{ name: '--permission-mode', value: 'auto' }]
    });
  });

  it('prefers an objective override for the claiming target over the user config', async () => {
    const { ctx } = await setup();
    const caller = await ensureCallerDeviceTarget({ ctx });
    await ctx.db.run(
      `UPDATE user_execution_target_preferences SET agent_configs_json = ? WHERE id = ?`,
      [JSON.stringify({ codex: { preCommand: 'user-config', flags: [] } }), caller.preferenceId]
    );
    const project = await createProject({ ctx, name: 'Override Wins' });
    const mission = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'x' }]
    });
    const objectiveId = mission.objectives[0]!.id;
    await ctx.db.run(`UPDATE objectives SET launch_config_json = ? WHERE id = ?`, [
      JSON.stringify({
        [caller.executionTargetId]: {
          codex: { preCommand: 'override', flags: [{ name: '--yolo' }] }
        }
      }),
      objectiveId
    ]);

    const resolved = await resolveClaimLaunchConfig({
      ctx,
      snapshot: { preCommand: '', flags: [] },
      agentKey: 'codex',
      claimingExecutionTargetId: caller.executionTargetId,
      objectiveId
    });

    assert.deepEqual(resolved, {
      preCommand: 'override',
      flags: [{ name: '--yolo', value: null }]
    });
  });

  it('returns the empty snapshot when the claiming target or agent is unknown', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Unknown Target' });
    const mission = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'x' }]
    });
    const objectiveId = mission.objectives[0]!.id;
    const empty = { preCommand: '', flags: [] };

    assert.deepEqual(
      await resolveClaimLaunchConfig({
        ctx,
        snapshot: empty,
        agentKey: 'codex',
        claimingExecutionTargetId: null,
        objectiveId
      }),
      empty
    );

    const caller = await ensureCallerDeviceTarget({ ctx });
    assert.deepEqual(
      await resolveClaimLaunchConfig({
        ctx,
        snapshot: empty,
        agentKey: null,
        claimingExecutionTargetId: caller.executionTargetId,
        objectiveId
      }),
      empty
    );
  });
});

describe('recordResolvedLaunchConfigEvent', () => {
  async function latestLaunchParamsEvent(
    ctx: Awaited<ReturnType<typeof createServiceContext>>,
    missionId: string
  ): Promise<{ summary: string; payload_json: string; type: string; phase: string }> {
    return (await ctx.db.get(
      `SELECT summary, payload_json, type, phase FROM mission_events
          WHERE mission_id = ? AND summary LIKE 'Launch parameters%'
          ORDER BY created_at DESC LIMIT 1`,
      [missionId]
    )) as { summary: string; payload_json: string; type: string; phase: string };
  }

  it('records the injected pre-command and flags as a mission event', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Launch Params Event' });
    const mission = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'x' }]
    });
    const launchConfig = {
      preCommand: 'nvm use 20',
      flags: [
        { name: '--permission-mode', value: 'auto' },
        { name: '--verbose', value: null }
      ]
    };

    await recordResolvedLaunchConfigEvent({
      ctx,
      request: {
        id: 'exec-req-1',
        projectId: project.id,
        missionId: mission.mission.id,
        objectiveId: mission.objectives[0]!.id,
        requestedAgent: 'claude'
      },
      launchConfig
    });

    const event = await latestLaunchParamsEvent(ctx, mission.mission.id);
    assert.match(event.summary, /Launch parameters for claude:/);
    assert.match(event.summary, /pre-command `nvm use 20`/);
    assert.match(event.summary, /flags `--permission-mode auto --verbose`/);
    assert.equal(event.type, 'status_change');
    assert.equal(event.phase, 'execute');
    const payload = JSON.parse(event.payload_json) as {
      executionRequestId: string;
      launchConfig: typeof launchConfig;
    };
    assert.equal(payload.executionRequestId, 'exec-req-1');
    assert.deepEqual(payload.launchConfig, launchConfig);
  });

  it('records "no pre-command or flags" when the resolved config is empty', async () => {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Empty Launch Params Event' });
    const mission = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'x' }]
    });

    await recordResolvedLaunchConfigEvent({
      ctx,
      request: {
        id: 'exec-req-2',
        projectId: project.id,
        missionId: mission.mission.id,
        objectiveId: mission.objectives[0]!.id,
        requestedAgent: 'codex'
      },
      launchConfig: { preCommand: '', flags: [] }
    });

    const event = await latestLaunchParamsEvent(ctx, mission.mission.id);
    assert.match(event.summary, /Launch parameters for codex: no pre-command or flags\./);
    const payload = JSON.parse(event.payload_json) as {
      launchConfig: { preCommand: string; flags: unknown[] };
    };
    assert.deepEqual(payload.launchConfig, { preCommand: '', flags: [] });
  });
});

describe('execution target lifecycle', () => {
  it('refuses to provision browser clients as execution targets', async () => {
    const { ctx } = await setup();
    await assert.rejects(
      () =>
        ensureClientDeviceTarget({
          ctx,
          deviceFingerprint: 'browser-fingerprint-abc',
          deviceLabel: 'browser',
          devicePlatform: 'browser'
        }),
      (error: unknown) =>
        error instanceof ServiceError && error.code === 'browser_not_execution_target'
    );
  });

  it('excludes browser device targets from workspace listing', async () => {
    const { ctx } = await setup();
    const now = nowIso();
    const deviceId = newId();
    await ctx.db.run(
      `INSERT INTO devices
           (id, workspace_id, fingerprint, label, platform, status, last_seen_at,
            metadata_json, created_at, updated_at, revision)
         VALUES (?, ?, ?, 'browser', 'browser', 'active', ?, '{}', ?, ?, 1)`,
      [deviceId, ctx.workspace.id, 'browser-only-fp', now, now, now]
    );
    const targetId = newId();
    await ctx.db.run(
      `INSERT INTO execution_targets
           (id, workspace_id, device_id, owner_workspace_user_id, type, label, status,
            connection_json, created_at, updated_at, revision)
         VALUES (?, ?, ?, ?, 'local', 'browser', 'active', '{}', ?, ?, 1)`,
      [targetId, ctx.workspace.id, deviceId, ctx.actorWorkspaceUserId, now, now]
    );

    const listed = await listWorkspaceExecutionTargets({ ctx });
    assert.equal(
      listed.some(target => target.id === targetId),
      false
    );
  });

  it('soft-deletes a workspace execution target and clears project preferences', async () => {
    const { ctx, db } = await setup();
    const project = await createProject({ ctx, name: 'Delete target project' });
    const staleTargetId = await seedSecondTarget(ctx, 'stale-runner');
    await insertPrimaryResource({
      ctx,
      projectId: project.id,
      executionTargetId: staleTargetId,
      resourcePath: createIsolatedCheckout('ovld-delete-target-')
    });
    await updateProjectExecutionTargetSelection({
      ctx,
      projectId: project.id,
      executionTargetId: staleTargetId
    });

    await deleteWorkspaceExecutionTarget({ ctx, executionTargetId: staleTargetId });

    const row = (await db.get(`SELECT deleted_at, device_id FROM execution_targets WHERE id = ?`, [
      staleTargetId
    ])) as { deleted_at: string | null; device_id: string | null };
    assert.ok(row.deleted_at);

    const deviceRow = (await db.get(`SELECT deleted_at FROM devices WHERE id = ?`, [
      row.device_id
    ])) as { deleted_at: string | null };
    assert.ok(deviceRow.deleted_at, 'linked device should be soft-deleted when orphaned');

    const sourceRow = (await db.get(
      `SELECT deleted_at FROM project_resource_sources
        WHERE execution_target_id = ? AND deleted_at IS NOT NULL`,
      [staleTargetId]
    )) as { deleted_at: string | null } | undefined;
    assert.ok(sourceRow?.deleted_at);

    const selection = await getProjectExecutionTargetSelection({ ctx, projectId: project.id });
    assert.equal(selection.selectedExecutionTargetId, null);
  });

  it('listWorkspaceExecutionTargets soft-deletes orphan devices', async () => {
    const { ctx, db } = await setup();
    const now = nowIso();
    const orphanDeviceId = newId();
    await db.run(
      `INSERT INTO devices
         (id, workspace_id, fingerprint, label, platform, status, last_seen_at,
          metadata_json, created_at, updated_at, revision)
       VALUES (?, ?, 'fp-orphan-list', 'orphan-device', 'linux', 'active', ?, '{}', ?, ?, 1)`,
      [orphanDeviceId, ctx.workspace.id, now, now, now]
    );

    await listWorkspaceExecutionTargets({ ctx });

    const deviceRow = (await db.get(`SELECT deleted_at FROM devices WHERE id = ?`, [
      orphanDeviceId
    ])) as { deleted_at: string | null };
    assert.ok(deviceRow.deleted_at);
  });

  it('re-registering a soft-deleted device fingerprint revives the device and target', async () => {
    const { ctx, db } = await setup();
    const fingerprint = 'fp-revive-me';
    const first = await ensureClientDeviceTarget({
      ctx,
      deviceFingerprint: fingerprint,
      deviceLabel: 'revive-host',
      devicePlatform: 'linux'
    });

    await deleteWorkspaceExecutionTarget({ ctx, executionTargetId: first.executionTargetId });

    const tombstonedDevice = (await db.get(`SELECT deleted_at FROM devices WHERE id = ?`, [
      first.deviceId
    ])) as { deleted_at: string | null };
    assert.ok(tombstonedDevice.deleted_at);

    const second = await ensureClientDeviceTarget({
      ctx,
      deviceFingerprint: fingerprint,
      deviceLabel: 'revive-host-again',
      devicePlatform: 'linux'
    });

    assert.equal(second.deviceId, first.deviceId);
    assert.equal(second.executionTargetId, first.executionTargetId);

    const liveDevice = (await db.get(`SELECT deleted_at, label FROM devices WHERE id = ?`, [
      first.deviceId
    ])) as { deleted_at: string | null; label: string };
    assert.equal(liveDevice.deleted_at, null);
    assert.equal(liveDevice.label, 'revive-host-again');

    const liveTarget = (await db.get(`SELECT deleted_at FROM execution_targets WHERE id = ?`, [
      first.executionTargetId
    ])) as { deleted_at: string | null };
    assert.equal(liveTarget.deleted_at, null);
  });

  it('renames a workspace execution target', async () => {
    const { ctx, db } = await setup();
    const targetId = await seedSecondTarget(ctx, 'old-name');

    const updated = await renameWorkspaceExecutionTarget({
      ctx,
      executionTargetId: targetId,
      label: 'renamed-runner'
    });
    assert.equal(updated.id, targetId);
    assert.equal(updated.label, 'renamed-runner');

    const row = (await db.get(`SELECT label FROM execution_targets WHERE id = ?`, [targetId])) as {
      label: string;
    };
    assert.equal(row.label, 'renamed-runner');
  });

  it('projects disabled reason and safely omits runner diagnostics when none are registered', async () => {
    const { ctx } = await setup();
    const targetId = await seedSecondTarget(ctx, 'disabled-runner');
    await updateWorkspaceExecutionTargetStatus({
      ctx,
      executionTargetId: targetId,
      status: 'disabled'
    });
    const target = (await listWorkspaceExecutionTargets({ ctx })).find(
      entry => entry.id === targetId
    );
    assert.equal(target?.unavailableReason, 'Disabled by a workspace administrator.');
    assert.deepEqual(target?.runnerRegistrations, []);
  });

  it('rejects renaming with a blank label', async () => {
    const { ctx } = await setup();
    const targetId = await seedSecondTarget(ctx, 'keep-name');
    await assert.rejects(
      () => renameWorkspaceExecutionTarget({ ctx, executionTargetId: targetId, label: '   ' }),
      (error: unknown) => error instanceof ServiceError && error.code === 'validation_error'
    );
  });

  it('registers the acting machine as an execution target with the given name', async () => {
    const { ctx, db } = await setup();

    const registered = await registerActingExecutionTarget({ ctx, label: 'ci-runner-01' });

    assert.ok(registered.executionTargetId);
    assert.equal(registered.label, 'ci-runner-01');

    const row = (await db.get(`SELECT label, type, status FROM execution_targets WHERE id = ?`, [
      registered.executionTargetId
    ])) as { label: string; type: string; status: string };
    assert.equal(row.label, 'ci-runner-01');
    assert.equal(row.type, 'local');
    assert.equal(row.status, 'active');
  });

  it('re-registering the same machine is idempotent and can rename', async () => {
    const { ctx, db } = await setup();

    const first = await registerActingExecutionTarget({ ctx, label: 'first-name' });
    const second = await registerActingExecutionTarget({ ctx, label: 'second-name' });

    assert.equal(second.executionTargetId, first.executionTargetId);
    assert.equal(second.label, 'second-name');

    const count = (await db.get(
      `SELECT COUNT(*) AS n FROM execution_targets WHERE workspace_id = ? AND deleted_at IS NULL`,
      [ctx.workspace.id]
    )) as { n: number };
    assert.equal(count.n, 1);
  });

  it('registers with the device default label when no name is given', async () => {
    const { ctx } = await setup();

    const registered = await registerActingExecutionTarget({ ctx });

    assert.ok(registered.executionTargetId);
    assert.ok(registered.label.trim().length > 0);
  });

  it('blocks delete when active queue rows reference the target', async () => {
    const { ctx, db } = await setup();
    const caller = await ensureCallerDeviceTarget({ ctx });
    const project = await createProject({ ctx, name: 'Queued target project' });
    const mission = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Queued work' }]
    });
    const now = nowIso();
    await db.run(
      `INSERT INTO execution_requests
         (id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
          launch_mode, launch_flags_json, requested_source, status,
          attempt_count, metadata_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, 'run', '{}', 'manual_run', 'queued',
               0, '{}', ?, ?, 1)`,
      [
        newId(),
        ctx.workspace.id,
        project.id,
        mission.mission.id,
        mission.objectives[0]!.id,
        caller.executionTargetId,
        now,
        now
      ]
    );

    await assert.rejects(
      () => deleteWorkspaceExecutionTarget({ ctx, executionTargetId: caller.executionTargetId }),
      (error: unknown) =>
        error instanceof ServiceError && error.code === 'execution_target_has_active_queue'
    );
  });

  it('parseAgentConfigs normalizes legacy string flags into name/value pairs', () => {
    assert.deepEqual(
      parseAgentConfigs(
        JSON.stringify({
          claude: {
            preCommand: 'nvm use 20',
            flags: ['--verbose', '--permission-mode auto']
          }
        })
      ),
      {
        claude: {
          preCommand: 'nvm use 20',
          flags: [{ name: '--verbose' }, { name: '--permission-mode', value: 'auto' }]
        }
      }
    );
  });
});

describe('project scope in the execution target lookup', () => {
  const operations = {
    list: (ctx: ServiceContext, projectId: string) =>
      listEligibleProjectExecutionTargets({ ctx, projectId }),
    get: (ctx: ServiceContext, projectId: string) =>
      getProjectExecutionTargetSelection({ ctx, projectId }),
    update: (ctx: ServiceContext, projectId: string) =>
      updateProjectExecutionTargetSelection({ ctx, projectId, executionTargetId: null })
  };

  async function scopedSetup() {
    const { ctx } = await setup();
    const project = await createProject({ ctx, name: 'Scoped' });
    return { ctx, projectId: project.id };
  }

  for (const [name, run] of Object.entries(operations)) {
    it(`${name} allows unrestricted contexts and a scope that includes the project`, async () => {
      const { ctx, projectId } = await scopedSetup();
      for (const allowedProjectIds of [undefined, null, [projectId], ['other', projectId]]) {
        await run({ ...ctx, allowedProjectIds }, projectId);
      }
    });

    it(`${name} refuses an out-of-scope project exactly like an unknown one`, async () => {
      const { ctx, projectId } = await scopedSetup();
      const unknown = { code: 'not_found', message: 'Project not found', status: 404 };
      await assert.rejects(run(ctx, newId()), unknown);
      for (const allowedProjectIds of [[], ['other']]) {
        await assert.rejects(run({ ...ctx, allowedProjectIds }, projectId), unknown);
      }
      const written = (await ctx.db.get(
        `SELECT COUNT(*) AS n FROM project_user_preferences WHERE project_id = ?`,
        [projectId]
      )) as { n: number };
      assert.equal(Number(written.n), 0);
    });
  }
});

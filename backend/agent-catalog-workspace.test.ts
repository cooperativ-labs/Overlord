import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// coo:324: each workspace owns its own `settings_json.agentCatalog`, and the
// workspace-scoped catalog functions must authorize against the *target*
// workspace's membership — independent of which workspace the caller currently
// has active. Previously every catalog read/write silently targeted the active
// workspace, so the settings modal could only ever manage the first workspace.
describe('workspace-scoped agent catalog', () => {
  it('reads, edits, and refreshes a secondary workspace catalog while another workspace is active', async () => {
    const dir = mkdtempSync(path.join('/tmp', 'ovld-agent-catalog-ws-'));
    const { bootstrapIntegrationTestDb, seedAuthenticatedOperator, DEFAULT_TEST_ORGANIZATION_ID } =
      await import('./test-helpers.ts');
    const { db, WORKSPACE, setActiveWorkspaceUser, operatorWorkspaceUserId } =
      await bootstrapIntegrationTestDb({
        sqlitePath: path.join(dir, 'Overlord.sqlite')
      });
    // `WORKSPACE` is a live getter over the current active workspace — capture
    // the id as a plain string before `createWorkspace` re-points it.
    const workspaceAId = WORKSPACE.id;

    const { setActiveWorkspace } = await import('./db.ts');
    const { createWorkspace } = await import('./workspaces.ts');
    const { getAgentCatalog, updateAgentCatalog, refreshAgentCatalog } =
      await import('./agent-catalog.ts');
    const { ApiError } = await import('./errors.ts');
    const { runProtocolSubcommand } = await import('./protocol.ts');

    // A second workspace in the same org; the operator (org admin) is
    // auto-granted ADMIN there. `createWorkspace` activates the new workspace,
    // so switch back to A — everything below runs with A active while the
    // catalog being managed belongs to B.
    const secondary = await createWorkspace({
      organizationId: DEFAULT_TEST_ORGANIZATION_ID,
      name: 'Catalog Secondary'
    });
    assert.notEqual(secondary.id, workspaceAId);
    await setActiveWorkspace(workspaceAId);
    setActiveWorkspaceUser(operatorWorkspaceUserId);

    const storedCatalogOf = (workspaceId: string): unknown => {
      const row = db
        .prepare(`SELECT settings_json FROM workspaces WHERE id = ?`)
        .get(workspaceId) as { settings_json: string };
      return (JSON.parse(row.settings_json) as Record<string, unknown>).agentCatalog;
    };

    // Reading B's catalog seeds it into B's own settings_json, not A's.
    const secondaryCatalog = await getAgentCatalog(secondary.id);
    assert.ok(secondaryCatalog.agents.length > 0);
    assert.ok(storedCatalogOf(secondary.id), 'secondary workspace must hold its own catalog');

    // Editing B's catalog lands on B and leaves A's catalog untouched.
    const editedAgents = secondaryCatalog.agents.map((agent, index) =>
      index === 0
        ? {
            ...agent,
            label: 'Secondary Only Label',
            defaultModel: 'test-model',
            defaultReasoningEffort: 'high',
            models: [
              {
                id: 'test-model',
                displayName: 'Test Model',
                enabled: true,
                reasoningOptions: ['low', 'high']
              }
            ]
          }
        : agent
    );
    const updated = await updateAgentCatalog({ agents: editedAgents }, secondary.id);
    assert.equal(updated.agents[0]?.label, 'Secondary Only Label');
    assert.ok(JSON.stringify(storedCatalogOf(secondary.id)).includes('Secondary Only Label'));

    const protocolCatalog = (await runProtocolSubcommand('agent-catalog', {
      flags: { '--workspace-id': secondary.id }
    })) as typeof secondaryCatalog;
    assert.equal(protocolCatalog.agents[0]?.label, 'Secondary Only Label');
    assert.equal(protocolCatalog.agents[0]?.defaultReasoningEffort, 'high');
    assert.deepEqual(protocolCatalog.agents[0]?.models[0]?.reasoningOptions, ['low', 'high']);
    const { createProject } = await import('./repository.ts');
    const project = await createProject({ name: 'Catalog protocol project' });
    const created = (await runProtocolSubcommand('create', {
      flags: {
        '--project-id': project.id,
        '--objective-instructions': 'Create with effort',
        '--objective-agent': 'codex',
        '--objective-model': 'test-model',
        '--objective-reasoning-effort': 'high'
      }
    })) as { objectives: Array<{ id: string; reasoningEffort: string | null }> };
    assert.equal(created.objectives[0]?.reasoningEffort, 'high');
    const persisted = db
      .prepare('SELECT reasoning_effort FROM objectives WHERE id = ?')
      .get(created.objectives[0]!.id) as { reasoning_effort: string };
    assert.equal(persisted.reasoning_effort, 'high');
    const activeCatalog = await getAgentCatalog();
    assert.ok(
      !JSON.stringify(storedCatalogOf(workspaceAId)).includes('Secondary Only Label'),
      "editing a secondary workspace's catalog must not write to the active workspace"
    );
    assert.ok(activeCatalog.agents.length > 0);

    // Clearing the default effort persists on a fresh read and stays in B.
    const activeBefore = storedCatalogOf(workspaceAId);
    await updateAgentCatalog(
      {
        agents: editedAgents.map((agent, index) =>
          index === 0 ? { ...agent, defaultReasoningEffort: null } : agent
        )
      },
      secondary.id
    );
    assert.equal((await getAgentCatalog(secondary.id)).agents[0]?.defaultReasoningEffort, null);
    assert.deepEqual(storedCatalogOf(workspaceAId), activeBefore);

    // Refreshing B's catalog merges bundled defaults but keeps B's edits.
    const refreshed = await refreshAgentCatalog(secondary.id);
    assert.equal(refreshed.agents[0]?.label, 'Secondary Only Label');

    // A member of A with no membership in B gets a 404 (existence must not
    // leak), for reads and writes alike.
    seedAuthenticatedOperator({
      db,
      workspaceId: workspaceAId,
      profileId: 'catalog-outsider-user',
      workspaceUserId: 'catalog-outsider-workspace-user'
    });
    setActiveWorkspaceUser('catalog-outsider-workspace-user');
    await assert.rejects(
      runProtocolSubcommand('agent-catalog', { flags: { '--workspace-id': secondary.id } }),
      (err: unknown) => err instanceof ApiError && err.status === 404
    );
    await assert.rejects(
      getAgentCatalog(secondary.id),
      (err: unknown) => err instanceof ApiError && err.status === 404
    );
    await assert.rejects(
      updateAgentCatalog({ agents: editedAgents }, secondary.id),
      (err: unknown) => err instanceof ApiError && err.status === 404
    );
    await assert.rejects(
      refreshAgentCatalog(secondary.id),
      (err: unknown) => err instanceof ApiError && err.status === 404
    );
    setActiveWorkspaceUser(operatorWorkspaceUserId);
  });
});

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

const { createIntegrationTestDb } = await import('./test-helpers.ts');
const { tempDir, operatorWorkspaceUserId } = await createIntegrationTestDb(
  'overlord-caller-profile-'
);

const {
  requireCallerProfileId,
  requireDatabaseClient,
  resolveCallerProfileIdOrLoopbackOperator,
  setActiveProfileId,
  setActiveWorkspaceUser,
  setAuthorizedWorkspacesContext,
  withRequestContextAsync
} = await import('./db.ts');
const { ApiError } = await import('./errors.ts');

const db = requireDatabaseClient();

const oldestHuman = await db.get<{ id: string }>(
  `SELECT id FROM profiles
    WHERE kind = 'human' AND status = 'active' AND deleted_at IS NULL
    ORDER BY created_at ASC LIMIT 1`
);
assert.ok(oldestHuman);

function isApiError(status: number, message: string) {
  return (error: unknown) =>
    error instanceof ApiError && error.status === status && error.message === message;
}

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

test('an active profile resolves directly', async () => {
  await withRequestContextAsync(async () => {
    setActiveProfileId('some-profile');
    assert.equal(await requireCallerProfileId(), 'some-profile');
    assert.equal(await resolveCallerProfileIdOrLoopbackOperator(), 'some-profile');
  });
});

test('an attributed workspace_user resolves to its profile', async () => {
  await withRequestContextAsync(async () => {
    setActiveWorkspaceUser(operatorWorkspaceUserId);
    const expected = await db.get<{ profile_id: string }>(
      `SELECT profile_id FROM workspace_users WHERE id = ?`,
      [operatorWorkspaceUserId]
    );
    assert.ok(expected);
    assert.equal(await requireCallerProfileId(), expected.profile_id);
    assert.equal(await resolveCallerProfileIdOrLoopbackOperator(), expected.profile_id);
  });
});

test('a snapshot without a profile answers 401 and never falls back', async () => {
  await withRequestContextAsync(async () => {
    setActiveWorkspaceUser(null);
    setAuthorizedWorkspacesContext({ organizationId: null, workspaces: [] });
    await assert.rejects(requireCallerProfileId(), isApiError(401, 'Authentication required'));
    await assert.rejects(
      resolveCallerProfileIdOrLoopbackOperator(),
      isApiError(401, 'Authentication required')
    );
  });
});

test('loopback with no snapshot falls back to the oldest active human', async () => {
  await withRequestContextAsync(async () => {
    setActiveWorkspaceUser(null);
    await assert.rejects(requireCallerProfileId(), isApiError(401, 'Authentication required'));
    assert.equal(await resolveCallerProfileIdOrLoopbackOperator(), oldestHuman.id);
  });
});

test('an empty database answers 409', async () => {
  await db.run(`UPDATE profiles SET deleted_at = ? WHERE deleted_at IS NULL`, [
    new Date().toISOString()
  ]);
  try {
    await withRequestContextAsync(async () => {
      setActiveWorkspaceUser(null);
      await assert.rejects(
        resolveCallerProfileIdOrLoopbackOperator(),
        isApiError(409, 'No local user profile exists')
      );
    });
  } finally {
    await db.run(`UPDATE profiles SET deleted_at = NULL`);
  }
});

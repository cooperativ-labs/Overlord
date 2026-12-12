import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

const tempDir = mkdtempSync(path.join(tmpdir(), 'overlord-push-notifications-'));
const { bootstrapIntegrationTestDb, seedAuthenticatedOperator } = await import('./test-helpers.ts');
const { db } = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'push-notifications.sqlite')
});

const { requireDatabaseClient, setActiveProfileId, withRequestContextAsync } =
  await import('./db.ts');
const { createMission, createObjective, createProject, listProjectStatuses, updateMission } =
  await import('./repository.ts');
const {
  buildPushNotificationPresentation,
  getNotificationPreferences,
  registerDevicePushToken,
  resolveNotificationMode,
  revokeDevicePushToken,
  unreadBadgeCount,
  updateNotificationPreferences
} = await import('./push-notifications.ts');
const { __testables } = await import('./push-notification-dispatcher.ts');
const { __testables: notificationTestables } = await import('./notification-dispatcher.ts');
const { emitNotification } =
  await import('../packages/core/service/notifications/notifications.ts');
const { NotificationDispatcher } = notificationTestables;

const REGISTRATION = {
  deviceToken: 'aabbccdd11223344',
  environment: 'sandbox' as const,
  bundleId: 'io.cooperativ.overlord',
  appVersion: '0.1.0'
};

test('registers, rotates, and revokes a device token privately', async () => {
  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await registerDevicePushToken(REGISTRATION);
    await registerDevicePushToken({
      ...REGISTRATION,
      environment: 'production',
      appVersion: '2.0'
    });
  });

  const rows = db
    .prepare(`SELECT profile_id, environment, app_version, platform FROM device_push_tokens`)
    .all() as Array<{
    profile_id: string;
    environment: string;
    app_version: string;
    platform: string;
  }>;
  assert.equal(rows.length, 1, 're-registering the same device must not create a second row');
  assert.equal(rows[0]?.environment, 'production');
  assert.equal(rows[0]?.app_version, '2.0');
  assert.equal(rows[0]?.platform, 'ios');

  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await revokeDevicePushToken({ deviceToken: REGISTRATION.deviceToken });
    // Revocation is idempotent so a retried sign-out cannot fail.
    await revokeDevicePushToken({ deviceToken: REGISTRATION.deviceToken });
  });
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS count FROM device_push_tokens`).get() as { count: number })
      .count,
    0
  );
});

test('rejects malformed registrations', async () => {
  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await assert.rejects(() => registerDevicePushToken({ ...REGISTRATION, deviceToken: '  ' }), {
      status: 400
    });
    await assert.rejects(
      () => registerDevicePushToken({ ...REGISTRATION, environment: 'staging' }),
      { status: 400 }
    );
    await assert.rejects(() => registerDevicePushToken({ ...REGISTRATION, bundleId: '' }), {
      status: 400
    });
  });
});

test('reassigns a device token when another account signs in on the device', async () => {
  seedAuthenticatedOperator({
    db,
    profileId: 'second-user',
    workspaceUserId: 'second-workspace-user'
  });

  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await registerDevicePushToken(REGISTRATION);
  });
  await withRequestContextAsync(async () => {
    setActiveProfileId('second-user');
    await registerDevicePushToken(REGISTRATION);
  });

  const rows = db.prepare(`SELECT profile_id FROM device_push_tokens`).all() as Array<{
    profile_id: string;
  }>;
  assert.deepEqual(
    rows.map(row => row.profile_id),
    ['second-user'],
    'a shared device must not keep delivering the previous account notifications'
  );

  // The previous owner revoking its (now reassigned) token must not steal the row.
  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await revokeDevicePushToken({ deviceToken: REGISTRATION.deviceToken });
  });
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS count FROM device_push_tokens`).get() as { count: number })
      .count,
    1
  );
  db.prepare(`DELETE FROM device_push_tokens`).run();
});

test('defaults every category to alert and merges partial preference updates', async () => {
  const defaults = await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    return getNotificationPreferences();
  });
  assert.equal(defaults.enabled, true);
  assert.deepEqual(
    defaults.categories.map(entry => entry.mode),
    ['alert', 'alert', 'alert', 'alert']
  );

  const merged = await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    return updateNotificationPreferences({
      categories: [{ category: 'mission_complete', mode: 'silent' }]
    });
  });
  assert.equal(merged.enabled, true);
  assert.equal(
    merged.categories.find(entry => entry.category === 'mission_complete')?.mode,
    'silent'
  );
  assert.equal(
    merged.categories.find(entry => entry.category === 'agent_question')?.mode,
    'alert',
    'an omitted category keeps its stored value'
  );

  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await assert.rejects(
      () => updateNotificationPreferences({ categories: [{ category: 'nope', mode: 'alert' }] }),
      { status: 400 }
    );
    await assert.rejects(
      () =>
        updateNotificationPreferences({
          categories: [{ category: 'agent_question', mode: 'vibrate' }]
        }),
      { status: 400 }
    );
    await assert.rejects(() => updateNotificationPreferences({ enabled: 'yes' }), { status: 400 });
  });
});

test('uses catalog type and transport pairs as the canonical preference shape', async () => {
  const defaults = await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    return getNotificationPreferences();
  });
  // 16 mission type/transport pairs plus the two v152 conversation types on three transports.
  assert.equal(defaults.preferences.length, 22);
  assert.deepEqual(
    defaults.preferences.find(
      entry => entry.type === 'chat_needs_answer' && entry.transport === 'apns'
    ),
    { type: 'chat_needs_answer', transport: 'apns', mode: 'alert' }
  );
  assert.ok(
    defaults.categories.every(entry => !entry.category.startsWith('chat_')),
    'the legacy APNs categories alias stays mission-only'
  );
  assert.deepEqual(
    defaults.preferences.find(
      entry => entry.type === 'agent_started' && entry.transport === 'realtime'
    ),
    { type: 'agent_started', transport: 'realtime', mode: 'silent' }
  );

  const updated = await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    return updateNotificationPreferences({
      preferences: [
        { type: 'agent_question', transport: 'realtime', mode: 'silent' },
        { type: 'agent_started', transport: 'realtime', mode: 'alert' }
      ]
    });
  });
  assert.equal(
    updated.preferences.find(
      entry => entry.type === 'agent_question' && entry.transport === 'realtime'
    )?.mode,
    'silent'
  );
  assert.equal(
    updated.preferences.find(entry => entry.type === 'agent_question' && entry.transport === 'apns')
      ?.mode,
    'alert',
    'transport-specific updates must not overwrite another transport'
  );

  const chat = await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    return updateNotificationPreferences({
      preferences: [{ type: 'chat_finished', transport: 'apns', mode: 'silent' }]
    });
  });
  assert.equal(
    chat.preferences.find(entry => entry.type === 'chat_finished' && entry.transport === 'apns')
      ?.mode,
    'silent'
  );
  assert.equal(
    await resolveNotificationMode(
      requireDatabaseClient(),
      'operator-user',
      'chat_finished',
      'apns'
    ),
    'silent'
  );

  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await assert.rejects(
      () =>
        updateNotificationPreferences({
          preferences: [{ type: 'unknown', transport: 'realtime', mode: 'alert' }]
        }),
      { status: 400 }
    );
    await assert.rejects(
      () =>
        updateNotificationPreferences({
          preferences: [{ type: 'agent_started', transport: 'apns', mode: 'alert' }]
        }),
      { status: 400 }
    );
    await assert.rejects(
      () =>
        updateNotificationPreferences({
          preferences: [{ type: 'agent_question', transport: 'realtime', mode: 'vibrate' }]
        }),
      { status: 400 }
    );
  });
});

test('the master switch suppresses every category without touching stored modes', async () => {
  const client = requireDatabaseClient();
  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await updateNotificationPreferences({ enabled: false });
  });

  assert.equal(
    await resolveNotificationMode(client, 'operator-user', 'agent_question', 'apns'),
    'off'
  );
  assert.equal(
    await resolveNotificationMode(client, 'operator-user', 'mission_complete', 'apns'),
    'off'
  );

  const restored = await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    return updateNotificationPreferences({ enabled: true });
  });
  assert.equal(restored.enabled, true);
  assert.equal(
    restored.categories.find(entry => entry.category === 'mission_complete')?.mode,
    'silent',
    'the master switch must not overwrite per-category modes'
  );
  assert.equal(
    await resolveNotificationMode(client, 'operator-user', 'mission_complete', 'apns'),
    'silent'
  );
});

test('builds a bounded, allowlisted payload snapshot', async () => {
  const project = await createProject({
    name: 'A Very Long Project Name That Exceeds The Forty Character Payload Bound',
    color: '#123456'
  });
  const mission = await createMission({
    projectId: project.id,
    title: '**Ship** [the thing](https://example.com/secret-url)',
    firstObjective: 'Do not leak this instruction text'
  });

  const presentation = await buildPushNotificationPresentation({
    db: requireDatabaseClient(),
    profileId: 'operator-user',
    missionId: mission.id,
    category: 'mission_awaiting_review'
  });
  assert.ok(presentation);
  assert.equal(presentation.title.length, 40, 'project name is bounded to the payload limit');
  assert.match(presentation.body, /Ship the thing is ready for review$/);
  assert.doesNotMatch(presentation.body, /example\.com/, 'markdown link targets are stripped');
  assert.doesNotMatch(
    JSON.stringify(presentation),
    /Do not leak this instruction text/,
    'objective instruction text is never part of a payload'
  );
  assert.equal(presentation.deepLink, `overlord://missions/${mission.id}`);
  assert.deepEqual(Object.keys(presentation).sort(), [
    'badge',
    'body',
    'category',
    'deepLink',
    'missionId',
    'objectiveDisplayId',
    'objectiveId',
    'title'
  ]);
  assert.equal(presentation.objectiveId, null, 'a mission-scoped push names no objective');
  assert.equal(presentation.objectiveDisplayId, null);

  const foreign = await buildPushNotificationPresentation({
    db: requireDatabaseClient(),
    profileId: 'second-user',
    missionId: mission.id,
    category: 'mission_awaiting_review'
  });
  assert.equal(foreign, null, 'a profile that is not the assignee never gets a snapshot');
});

test('an objective-scoped push leads with the objective display id and title', async () => {
  const project = await createProject({ name: 'Objective Push', color: '#123456' });
  const mission = await createMission({
    projectId: project.id,
    title: 'Objective-centric execution',
    firstObjective: 'Placeholder'
  });
  // An explicit title skips the async title generator, which would otherwise
  // race this test and rewrite the label back to the instruction text.
  const objective = await createObjective({
    missionId: mission.id,
    title: 'Phase C: Activity surfaces',
    instructionText: 'Do not leak this instruction text',
    state: 'draft'
  });

  const presentation = await buildPushNotificationPresentation({
    db: requireDatabaseClient(),
    profileId: 'operator-user',
    missionId: mission.id,
    objectiveId: objective.id,
    category: 'agent_question'
  });
  assert.ok(presentation);
  assert.equal(presentation.objectiveId, objective.id);
  assert.equal(
    presentation.objectiveDisplayId,
    `${mission.displayId}.${objective.displayKey}`,
    'the push names the objective by its stable display id'
  );
  assert.equal(
    presentation.body,
    `⚠️ ${mission.displayId}.${objective.displayKey}: Phase C: Activity surfaces needs your input`
  );
  assert.equal(
    presentation.deepLink,
    `overlord://objectives/${mission.displayId}.${objective.displayKey}`
  );
  assert.doesNotMatch(
    JSON.stringify(presentation),
    /Do not leak this instruction text/,
    'objective instruction text is never part of a payload'
  );
});

test('APNs badge counts unread notifications, not missions in review', async () => {
  const client = requireDatabaseClient();
  const project = await createProject({ name: 'Badge Project', color: '#abcdef' });
  const mission = await createMission({
    projectId: project.id,
    title: 'Needs review',
    firstObjective: 'Ship'
  });
  // Put several missions in review so a missions-in-review counter would diverge.
  for (let index = 0; index < 3; index += 1) {
    const extra = await createMission({
      projectId: project.id,
      title: `Review queue ${index}`,
      firstObjective: 'Work'
    });
    db.prepare(`UPDATE missions SET status_type = 'review' WHERE id = ?`).run(extra.id);
  }
  db.prepare(`UPDATE missions SET status_type = 'review' WHERE id = ?`).run(mission.id);

  db.prepare(`DELETE FROM notifications`).run();
  const now = '2026-08-09T10:00:00.000Z';
  db.prepare(
    `INSERT INTO notifications
       (id, workspace_id, recipient_profile_id, type, mission_id, objective_id,
        created_at, read_at, revision, deleted_at)
     VALUES (?, 'local-workspace', 'operator-user', 'mission_awaiting_review', ?, NULL, ?, NULL, 1, NULL)`
  ).run('notif-unread-1', mission.id, now);
  db.prepare(
    `INSERT INTO notifications
       (id, workspace_id, recipient_profile_id, type, mission_id, objective_id,
        created_at, read_at, revision, deleted_at)
     VALUES (?, 'local-workspace', 'operator-user', 'agent_question', ?, NULL, ?, ?, 1, NULL)`
  ).run('notif-read-1', mission.id, now, now);

  const presentation = await buildPushNotificationPresentation({
    db: client,
    profileId: 'operator-user',
    missionId: mission.id,
    category: 'mission_awaiting_review'
  });
  assert.ok(presentation);
  assert.equal(
    presentation.badge,
    1,
    'badge must equal unread notification rows, ignoring the larger review queue'
  );
});

test('APNs badge adds unread dispatched conversation notifications to mission ones', async () => {
  const client = requireDatabaseClient();
  const { Conversations } = await import('../packages/core/service/chat/conversations.ts');
  const { ChatRuns } = await import('../packages/core/service/chat/runs.ts');
  const { organization_id: organizationId } = db
    .prepare(`SELECT organization_id FROM workspaces WHERE id = 'local-workspace'`)
    .get() as { organization_id: string };
  const owner = { profileId: 'operator-user', organizationId };
  const created = await new Conversations(client).create(owner, {
    clientRequestId: 'badge-chat',
    text: 'Badge chat'
  });
  const runs = new ChatRuns(client);
  const attempt = await runs.claim('badge-worker', {
    provider: 'fake',
    model: 'fake-1',
    configDigest: 'c',
    checkpointVersion: 1
  });
  assert.equal(attempt?.runId, created.run!.id);
  await runs.complete(attempt!);
  const before = await unreadBadgeCount(client, 'operator-user');
  const now = '2026-10-04T12:00:00.000Z';
  db.prepare(
    `UPDATE chat_notifications SET state = 'dispatched', dispatched_at = ?, thread_title = 'Badge chat'
      WHERE thread_id = ?`
  ).run(now, created.thread.id);
  assert.equal(await unreadBadgeCount(client, 'operator-user'), before + 1);
  db.prepare(`UPDATE chat_notifications SET read_at = ? WHERE thread_id = ?`).run(
    now,
    created.thread.id
  );
  assert.equal(await unreadBadgeCount(client, 'operator-user'), before);
});

test('alert and silent payloads carry only the allowlisted APNs fields', () => {
  const presentation = {
    title: 'Overlord',
    body: 'coo:1.k7xm: Ship it is ready for review',
    badge: 3,
    missionId: 'mission-1',
    objectiveId: 'objective-1',
    objectiveDisplayId: 'coo:1.k7xm',
    category: 'mission_awaiting_review' as const,
    deepLink: 'overlord://objectives/coo:1.k7xm'
  };

  const alert = JSON.parse(__testables.apnsBody(presentation, 'alert').body) as {
    aps: Record<string, unknown>;
    data: Record<string, unknown>;
  };
  assert.deepEqual(alert.aps.alert, { title: 'Overlord', body: presentation.body });
  assert.equal(alert.aps.sound, 'default');
  assert.equal(alert.aps.badge, 3);
  assert.equal(alert.aps['thread-id'], 'mission-1');
  assert.deepEqual(alert.data, {
    missionId: 'mission-1',
    objectiveId: 'objective-1',
    objectiveDisplayId: 'coo:1.k7xm',
    category: 'mission_awaiting_review',
    deepLink: 'overlord://objectives/coo:1.k7xm'
  });

  const silent = JSON.parse(__testables.apnsBody(presentation, 'silent').body) as {
    aps: Record<string, unknown>;
  };
  assert.equal(silent.aps['content-available'], 1);
  assert.equal(silent.aps.alert, undefined, 'a silent push must not carry a visible alert');
  assert.equal(silent.aps.sound, undefined);
});

test('closing a mission emits mission_complete exactly once', async () => {
  db.prepare(`DELETE FROM worker_jobs WHERE type = 'overlord.notification.dispatch.v1'`).run();
  db.prepare(`DELETE FROM notifications`).run();
  const project = await createProject({ name: 'Completion Project' });
  const mission = await createMission({ projectId: project.id, firstObjective: 'Work' });
  const doneStatus = (await listProjectStatuses(project.id)).find(status => status.key === 'done')!;

  await updateMission(mission.id, { statusId: doneStatus.id });
  await updateMission(mission.id, { statusId: doneStatus.id });

  const notifications = db
    .prepare(`SELECT type FROM notifications WHERE mission_id = ? ORDER BY created_at ASC`)
    .all(mission.id) as Array<{ type: string }>;
  assert.deepEqual(
    notifications.map(notification => notification.type),
    ['mission_complete'],
    're-saving the same status must not emit a second notification'
  );
});

function fakeApns(responses: Array<{ status: number; body: string }>) {
  const requests: Array<{ path: string; pushType: string }> = [];
  mock.method(http2, 'connect', (() => {
    const client = Object.assign(new EventEmitter(), { close() {} });
    return Object.assign(client, {
      request(headers: Record<string, string>) {
        const response = responses.shift() ?? { status: 200, body: '' };
        requests.push({ path: headers[':path']!, pushType: headers['apns-push-type']! });
        const request = Object.assign(new EventEmitter(), {
          setEncoding() {},
          end() {
            queueMicrotask(() => {
              request.emit('response', { ':status': response.status });
              if (response.body) request.emit('data', response.body);
              request.emit('end');
            });
          }
        });
        return request;
      }
    });
  }) as unknown as typeof http2.connect);
  return requests;
}

async function seedDelivery(name: string) {
  const project = await createProject({ name });
  const mission = await createMission({ projectId: project.id, firstObjective: 'Work' });
  await withRequestContextAsync(async () => {
    setActiveProfileId('operator-user');
    await registerDevicePushToken(REGISTRATION);
  });
  return mission;
}

test('the unified dispatcher sends an alert push, and sends nothing for an off preference', async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  process.env.OVERLORD_APNS_TEAM_ID = 'TEAM';
  process.env.OVERLORD_APNS_KEY_ID = 'KEY';
  process.env.OVERLORD_APNS_PRIVATE_KEY = privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  process.env.OVERLORD_IOS_BUNDLE_ID = REGISTRATION.bundleId;
  try {
    const mission = await seedDelivery('Unified Project');
    const client = requireDatabaseClient();
    const run = async () => {
      db.prepare(`DELETE FROM worker_jobs WHERE type = 'overlord.notification.dispatch.v1'`).run();
      await emitNotification({
        db: client,
        workspaceId: 'local-workspace',
        missionId: mission.id,
        type: 'agent_question'
      });
      const dispatcher = new NotificationDispatcher();
      dispatcher.pollNow();
      await new Promise(resolve => setTimeout(resolve, 100));
      return db
        .prepare(
          `SELECT status FROM worker_jobs
            WHERE type = 'overlord.notification.dispatch.v1' ORDER BY created_at DESC LIMIT 1`
        )
        .get() as { status: string };
    };

    const sent = fakeApns([{ status: 200, body: '' }]);
    assert.equal((await run()).status, 'succeeded');
    assert.equal(sent.length, 1, 'an enabled category reaches the registered device');
    assert.equal(sent[0]?.pushType, 'alert');
    mock.restoreAll();

    await updateNotificationPreferences({
      categories: [{ category: 'agent_question', mode: 'off' }]
    });
    const none = fakeApns([]);
    assert.equal((await run()).status, 'succeeded', 'an off category completes, not retries');
    assert.equal(none.length, 0, 'an off category never reaches APNs');
  } finally {
    mock.restoreAll();
    for (const key of [
      'OVERLORD_APNS_TEAM_ID',
      'OVERLORD_APNS_KEY_ID',
      'OVERLORD_APNS_PRIVATE_KEY',
      'OVERLORD_IOS_BUNDLE_ID'
    ]) {
      delete process.env[key];
    }
  }
});

test('a retired-token APNs response deletes the registration, a good one stamps it', async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  process.env.OVERLORD_APNS_TEAM_ID = 'TEAM';
  process.env.OVERLORD_APNS_KEY_ID = 'KEY';
  process.env.OVERLORD_APNS_PRIVATE_KEY = privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  process.env.OVERLORD_IOS_BUNDLE_ID = REGISTRATION.bundleId;
  try {
    const mission = await seedDelivery('Token Project');
    const client = requireDatabaseClient();
    const deliver = () =>
      __testables.deliverStandardPush({
        db: client,
        profileId: 'operator-user',
        missionId: mission.id,
        category: 'agent_question',
        mode: 'alert'
      });
    const tokenRows = () =>
      db.prepare(`SELECT last_sent_at FROM device_push_tokens`).all() as Array<{
        last_sent_at: string | null;
      }>;

    const ok = fakeApns([{ status: 200, body: '' }]);
    await deliver();
    assert.deepEqual(ok, [{ path: `/3/device/${REGISTRATION.deviceToken}`, pushType: 'alert' }]);
    assert.ok(tokenRows()[0]?.last_sent_at, 'a successful send stamps last_sent_at');
    mock.restoreAll();

    fakeApns([{ status: 410, body: '{"reason":"Unregistered"}' }]);
    await deliver();
    assert.equal(tokenRows().length, 0, '410 Unregistered retires the registration');
    mock.restoreAll();

    await seedDelivery('Token Project 2');
    fakeApns([{ status: 400, body: '{"reason":"BadDeviceToken"}' }]);
    await deliver();
    assert.equal(tokenRows().length, 0, '400 BadDeviceToken retires the registration');
    mock.restoreAll();

    await seedDelivery('Token Project 3');
    fakeApns([{ status: 500, body: 'boom' }]);
    await assert.rejects(deliver(), /APNs 500/);
    assert.equal(tokenRows().length, 1, 'a transient failure keeps the registration for retry');
  } finally {
    mock.restoreAll();
    for (const key of [
      'OVERLORD_APNS_TEAM_ID',
      'OVERLORD_APNS_KEY_ID',
      'OVERLORD_APNS_PRIVATE_KEY',
      'OVERLORD_IOS_BUNDLE_ID'
    ]) {
      delete process.env[key];
    }
  }
});

test.after(() => rmSync(tempDir, { recursive: true, force: true }));

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writeActiveMissionPointer } from '../src/active-mission.ts';
import { writeActiveSession } from '../src/active-objective-sessions.ts';
import { writeChannelCredential } from '../src/agent-session/channel.ts';
import { resetChangeLedger } from '../src/change-ledger.ts';
import { markStopReminder, nativeSessionIndexPath } from '../src/hook-binding.ts';
import { globalStatePath } from '../src/local-file-storage.ts';
import { writeNativeSessionId } from '../src/native-session.ts';
import { writeCachedSessionKey } from '../src/session-key.ts';
import { subagentBindingPath } from '../src/subagent-binding.ts';

// The formula every state file was named with before `globalStatePath` existed. These tests pin
// the new helper to it so no existing on-disk state is orphaned.
function legacyPath(dataDir: string, dir: string, material: string, ext = ''): string {
  return path.join(dataDir, dir, `${createHash('sha256').update(material).digest('hex')}${ext}`);
}

function withDataDir(run: (dataDir: string, root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ovld-global-state-'));
  const dataDir = path.join(root, 'home');
  const previous = process.env.OVLD_HOME;
  process.env.OVLD_HOME = dataDir;
  try {
    run(dataDir, root);
  } finally {
    if (previous === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = previous;
  }
}

test('globalStatePath matches the legacy NUL-joined sha256 layout', () => {
  const dataDir = '/data';
  assert.equal(
    globalStatePath('x', ['a', 'b', ''], '.json', dataDir),
    legacyPath(dataDir, 'x', 'a\0b\0', '.json')
  );
  assert.equal(globalStatePath('y', ['solo'], '', dataDir), legacyPath(dataDir, 'y', 'solo'));
  assert.equal(
    nativeSessionIndexPath({ agent: 'Claude', nativeSessionId: 'n1', dataDir }),
    legacyPath(dataDir, 'native-session-index', 'claude\0n1')
  );
  assert.equal(
    subagentBindingPath({ agent: 'Codex', nativeSessionId: 'n1', agentId: 'a1', dataDir }),
    legacyPath(dataDir, 'hook-subagent-bindings', 'codex\0n1\0a1')
  );
});

test('state writers keep their legacy file names and directory canonicalisation', () => {
  withDataDir((dataDir, root) => {
    const realDir = path.join(root, 'real');
    mkdirSync(realDir);
    const linkDir = path.join(root, 'link');
    symlinkSync(realDir, linkDir);
    const canonical = realpathSync(realDir);

    // active-mission keys on path.resolve (symlink path kept as-is).
    writeActiveMissionPointer({ workingDirectory: linkDir, missionId: 'm1', displayId: 'D-1' });
    assert.ok(existsSync(legacyPath(dataDir, 'active-mission', path.resolve(linkDir), '.json')));

    // native-sessions keys on path.resolve, with and without an objective.
    writeNativeSessionId({
      agent: 'claude',
      missionId: 'm1',
      externalSessionId: 'ext-1',
      workingDirectory: linkDir
    });
    assert.ok(
      existsSync(legacyPath(dataDir, 'native-sessions', `${path.resolve(linkDir)}\0m1\0claude`))
    );
    writeNativeSessionId({
      agent: 'claude',
      missionId: 'm1',
      externalSessionId: 'ext-2',
      workingDirectory: linkDir,
      objectiveId: ' o1 '
    });
    assert.ok(
      existsSync(legacyPath(dataDir, 'native-sessions', `${path.resolve(linkDir)}\0m1\0claude\0o1`))
    );

    // protocol-session-keys keys on canonicalDirectory (realpath).
    writeCachedSessionKey({
      missionId: 'm1',
      workingDirectory: linkDir,
      sessionKey: 'sk-1',
      objectiveId: 'o1'
    });
    assert.ok(existsSync(legacyPath(dataDir, 'protocol-session-keys', `${canonical}\0m1\0o1`)));
    writeCachedSessionKey({
      missionId: 'm1',
      workingDirectory: linkDir,
      sessionKey: 'sk-2',
      objectiveId: 'o1',
      launchChannelId: 'ch-1'
    });
    assert.ok(
      existsSync(legacyPath(dataDir, 'protocol-session-keys', `${canonical}\0m1\0o1\0ch-1`))
    );

    // active-objective-sessions and change-ledgers also key on canonicalDirectory.
    writeActiveSession({
      workingDirectory: linkDir,
      missionId: 'm1',
      objectiveId: 'o1',
      objectiveAliases: [],
      sessionKey: 'sk-1'
    });
    assert.ok(existsSync(legacyPath(dataDir, 'active-objective-sessions', canonical, '.json')));
    resetChangeLedger({ workingDirectory: linkDir, objectiveId: ' o2 ', sessionKey: ' sk-2 ' });
    assert.ok(existsSync(legacyPath(dataDir, 'change-ledgers', `${canonical}\0o2\0sk-2`, '.json')));

    writeChannelCredential({ channelId: 'chan-1', token: 'tok' });
    assert.ok(existsSync(legacyPath(dataDir, 'agent-session-channels', 'chan-1')));

    markStopReminder('sk-1', null);
    assert.ok(existsSync(legacyPath(dataDir, 'hook-stop-reminders', 'sk-1\0')));
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  readChannelCredential,
  removeChannelCredential,
  resolveChannelBootstrap,
  writeChannelCredential
} from '../dist/agent-session/channel.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function withTempHome<T>(fn: (home: string) => T): T {
  const home = mkdtempSync(path.join(os.tmpdir(), 'ovld-channel-'));
  const previous = process.env.OVLD_HOME;
  process.env.OVLD_HOME = home;
  try {
    return fn(home);
  } finally {
    if (previous === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

// ---- The scope gate ------------------------------------------------------
//
// The negative test the whole design hangs on: an unbound session must do
// nothing observable. These assert the *decision*; the adapter entry points
// that consume it land with their codecs in later phases.

test('an unbound session resolves no scope and performs no I/O', () => {
  withTempHome(home => {
    // A realistic unrelated session: a mission id in the environment (this
    // machine has run Overlord before) but no channel prepared for it.
    const env = { MISSION_ID: 'coo:1', OVERLORD_BACKEND_URL: 'http://127.0.0.1:9999' };

    assert.equal(resolveChannelBootstrap(env), null);

    // Nothing was created under the global data directory on behalf of a session
    // nobody asked us to observe.
    assert.deepEqual(readdirSync(home), []);
  });
});

test('a native session id alone is not a scope', () => {
  withTempHome(() => {
    // Possession of a harness session id confers nothing: anything that can read
    // a hook payload can read one.
    const env = {
      MISSION_ID: 'coo:1',
      CODEX_SESSION_ID: '11111111-2222-3333-4444-555555555555'
    };
    assert.equal(resolveChannelBootstrap(env), null);
  });
});

test('a channel id without a credential is not a scope', () => {
  withTempHome(() => {
    // The id is not secret and is not authority. Without the credential — neither
    // in the environment nor in the owner-only cache — there is nothing to present.
    const env = { OVERLORD_SESSION_CHANNEL_ID: 'channel-1' };
    assert.equal(resolveChannelBootstrap(env), null);
  });
});

test('the environment credential wins, and the cache answers when it is absent', () => {
  withTempHome(() => {
    const fromEnv = resolveChannelBootstrap({
      OVERLORD_SESSION_CHANNEL_ID: 'channel-1',
      OVERLORD_SESSION_CHANNEL_TOKEN: 'osc_from_env'
    });
    assert.equal(fromEnv?.token, 'osc_from_env');
    assert.equal(fromEnv?.source, 'env');

    // The terminal-window launch path cannot pass a token in the environment
    // without writing it into a checkout-local script, so it stages it here.
    writeChannelCredential({ channelId: 'channel-1', token: 'osc_from_cache' });
    const fromCache = resolveChannelBootstrap({ OVERLORD_SESSION_CHANNEL_ID: 'channel-1' });
    assert.equal(fromCache?.token, 'osc_from_cache');
    assert.equal(fromCache?.source, 'cache');
  });
});

test('the staged credential is owner-only and lives outside every checkout', () => {
  withTempHome(home => {
    writeChannelCredential({ channelId: 'channel-1', token: 'osc_secret' });

    const dir = path.join(home, 'agent-session-channels');
    const entries = readdirSync(dir);
    assert.equal(entries.length, 1);

    // 0600: a credential readable by other accounts on a shared machine is a
    // credential you have already shared.
    const mode = statSync(path.join(dir, entries[0])).mode & 0o777;
    assert.equal(mode, 0o600);

    // The filename is a hash, so the directory listing is not an enumerable map
    // of which channels this machine has run.
    assert.doesNotMatch(entries[0], /channel-1/);

    // And nothing was written into the repository.
    assert.doesNotMatch(path.join(dir, entries[0]), new RegExp(repoRoot));
  });
});

test('a credential is only returned for the channel it was written for', () => {
  withTempHome(() => {
    writeChannelCredential({ channelId: 'channel-1', token: 'osc_secret' });
    assert.equal(readChannelCredential('channel-1'), 'osc_secret');
    assert.equal(readChannelCredential('channel-2'), null);

    removeChannelCredential('channel-1');
    assert.equal(readChannelCredential('channel-1'), null);
  });
});

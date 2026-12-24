import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runOvld } from '../../../test/support/cli.ts';

// Resolve fixtures relative to this file so the suite works regardless of the
// cwd it is launched from (repo root vs. the cli workspace).
const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const mockUpdateRunner = path.join(fixturesDir, 'mock-update-runner.mjs');

test('ovld version prints the packaged CLI version', async () => {
  const result = await runOvld({ args: ['version'] });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^Overlord CLI \d+\.\d+\.\d+\n$/);
});

test('ovld help exits zero without requiring a database', async () => {
  const result = await runOvld({ args: ['help'] });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Overlord CLI/);
  assert.match(result.stdout, /ovld version/);
  assert.match(result.stdout, /ovld update/);
  assert.match(result.stdout, /ovld setup/);
  assert.match(result.stdout, /ovld agent-setup/);
  assert.match(result.stdout, /Agents:/);
  assert.match(result.stdout, /ovld protocol help/);
});

test('ovld protocol help prints agent lifecycle reference without a backend', async () => {
  const result = await runOvld({ args: ['protocol', 'help'] });

  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /ovld protocol attach --mission-id/);
  assert.match(result.stdout, /Agent workflow \(required\)/);
  assert.match(result.stdout, /resume-follow-up/);
  assert.match(result.stdout, /auth-status/);
  assert.match(result.stdout, /--auto-advance/);
  assert.match(result.stdout, /update-objective/);
  assert.doesNotMatch(result.stdout, /pending-missions/);
  assert.doesNotMatch(result.stdout, /claim-execution/);
});

test('every protocol subcommand has dedicated help without a backend', async () => {
  const { SUPPORTED_PROTOCOL_SUBCOMMANDS } = await import('../../src/protocol-help.ts');

  for (const subcommand of SUPPORTED_PROTOCOL_SUBCOMMANDS) {
    const result = await runOvld({ args: ['protocol', subcommand, '--help'] });

    assert.equal(result.exitCode, 0, `${subcommand}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`^ovld protocol ${subcommand}\\n`));
    assert.match(result.stdout, /Purpose:/, subcommand);
  }
});

test('ovld protocol help accepts a subcommand name', async () => {
  const result = await runOvld({ args: ['protocol', 'help', 'delete-missions'] });

  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^ovld protocol delete-missions\n/);
  assert.match(result.stdout, /--mission-ids-json <json> or --mission-ids-file <path\|->/);
  assert.match(result.stdout, /--confirm/);
  assert.doesNotMatch(result.stdout, /^delete-objectives:$/m);
});

test('ovld rejects unknown commands with a non-zero exit', async () => {
  const result = await runOvld({ args: ['not-a-command'] });

  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /Unknown command: not-a-command/);
});

test('ovld agent-setup lists installable connectors', async () => {
  const result = await runOvld({ args: ['agent-setup', '--json'] });

  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { available: string[]; usage: string };
  assert.ok(payload.available.includes('claude'));
  assert.match(payload.usage, /ovld agent-setup/);
});

test('ovld agent-setup lists packaged connectors outside the source checkout', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ovld-outside-checkout-'));
  const result = await runOvld({ args: ['agent-setup', '--json'], cwd });

  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { available: string[]; usage: string };
  // `codex-app-server` is packaged as a control-plane connector whose managed
  // files are its descriptor, codec and README (connectors/adapters/codex-app-server/).
  assert.deepEqual(payload.available.sort(), [
    'antigravity',
    'claude',
    'codex',
    'codex-app-server',
    'cursor',
    'pi'
  ]);
});

test('ovld setup no longer accepts a connector argument', async () => {
  const result = await runOvld({ args: ['setup', 'claude'] });

  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /Connector setup moved to `ovld agent-setup`/);
});

test('ovld update --check reports the published version without installing', async () => {
  const result = await runOvld({
    args: ['update', '--check', '--json'],
    env: {
      OVLD_UPDATE_BIN: process.execPath,
      OVLD_UPDATE_VIEW_ARGS_JSON: JSON.stringify([mockUpdateRunner, 'view', '999.0.0'])
    }
  });

  assert.equal(result.exitCode, 0);
  const payload = JSON.parse(result.stdout) as {
    latestVersion: string;
    updateAvailable: boolean;
    installed: boolean;
  };
  assert.equal(payload.latestVersion, '999.0.0');
  assert.equal(payload.updateAvailable, true);
  assert.equal(payload.installed, false);
});

test('ovld update rejects ambiguous npm versions instead of reporting up to date', async () => {
  const result = await runOvld({
    args: ['update', '--check'],
    env: {
      OVLD_UPDATE_BIN: process.execPath,
      OVLD_UPDATE_VIEW_ARGS_JSON: JSON.stringify(['-p', "JSON.stringify(['1.0.0', '2.0.0'])"])
    }
  });

  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /Unable to compare/);
});

test('ovld update installs a newer version from npm 12 array output', async () => {
  const sentinelDir = mkdtempSync(path.join(tmpdir(), 'ovld-update-'));
  const sentinelPath = path.join(sentinelDir, 'install.txt');

  const result = await runOvld({
    args: ['update'],
    env: {
      OVLD_UPDATE_BIN: process.execPath,
      OVLD_UPDATE_VIEW_ARGS_JSON: JSON.stringify(['-p', "JSON.stringify(['999.0.0'], null, 2)"]),
      OVLD_UPDATE_INSTALL_ARGS_JSON: JSON.stringify([mockUpdateRunner, 'install']),
      OVLD_UPDATE_SENTINEL: sentinelPath
    }
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Updated Overlord CLI from .* to 999\.0\.0\./);
  assert.equal(readFileSync(sentinelPath, 'utf8'), 'installed\n');
});

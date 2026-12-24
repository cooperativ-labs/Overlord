import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createCliResolver, preferredCli, readLoginShellPath } from './cli-resolver.js';
import { CliUpdater } from './cli-updater.js';
import { runRunnerServiceControl } from './runner-service-control.js';

/** Real files and processes in a temporary directory; the host's own CLI is never seen. */
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'overlord-cli-resolver-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function executable(relativePath: string, body: string, interpreter = '/bin/sh'): string {
  const file = path.join(root, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!${interpreter}\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** An `ovld` that logs each call, answers `version`, and runs `body` for anything else. */
function fakeOvld(dir: string, version: string, body = 'exit 1'): string {
  return executable(
    `${dir}/ovld`,
    `echo "${dir} electron=\${ELECTRON_RUN_AS_NODE:-no} $*" >> "${root}/calls"
if [ "$1" = version ]; then echo '{"version":"${version}"}'; exit 0; fi
${body}`
  );
}

function calls(): string[] {
  try {
    return readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
}

/** The app's copy: `/bin/sh` stands in for Electron, so the entry is a shell script. */
function bundledCli(body = `echo '{"service":null,"ranBy":"bundled"}'`): string {
  const entry = executable(
    'app/cli/bin/ovld.mjs',
    `echo "bundled electron=\${ELECTRON_RUN_AS_NODE:-no} $*" >> "${root}/calls"\n${body}`
  );
  writeFileSync(path.join(root, 'app/cli/package.json'), JSON.stringify({ version: '9.0.0' }));
  return entry;
}

function resolver({
  bundled = null,
  dirs = [],
  installDirs = [],
  shell = '/nonexistent',
  env = {},
  now
}: {
  bundled?: string | null;
  dirs?: string[];
  installDirs?: string[];
  shell?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
} = {}) {
  return createCliResolver({
    bundledEntry: () => bundled,
    execPath: '/bin/sh',
    env: {
      PATH: [...dirs.map(dir => path.join(root, dir)), '/usr/bin', '/bin'].join(':'),
      SHELL: shell,
      ...env
    },
    installDirs: installDirs.map(dir => path.join(root, dir)),
    loginShellTimeoutMs: 400,
    ...(now ? { now } : {})
  });
}

describe('CLI resolver', () => {
  it('prefers the installed CLI, without the Electron flag', async () => {
    const installed = fakeOvld('bin', '1.2.3');
    const resolution = await resolver({
      bundled: bundledCli(),
      dirs: ['bin'],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }).resolve();
    const cli = preferredCli(resolution);
    assert.deepEqual(cli?.info, {
      source: 'installed',
      path: installed,
      version: '1.2.3',
      note: null
    });
    assert.equal(cli?.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.deepEqual(calls(), ['bin electron=no version --json']);
  });

  it('falls back to the bundled CLI, run as Node by the app binary', async () => {
    const entry = bundledCli();
    const cli = preferredCli(await resolver({ bundled: entry }).resolve());
    assert.deepEqual(cli?.info, { source: 'bundled', path: entry, version: '9.0.0', note: null });
    assert.equal(cli?.command, '/bin/sh');
    assert.deepEqual(cli?.argsPrefix, [entry]);
    assert.equal(cli?.env.ELECTRON_RUN_AS_NODE, '1');
  });

  it('reports nothing when no CLI exists', async () => {
    assert.deepEqual(await resolver().resolve(), { installed: null, bundled: null });
  });

  it('searches the usual install directories when PATH is sparse', async () => {
    const installed = fakeOvld('homebrew', '1.2.3');
    const { installed: found } = await resolver({ installDirs: ['homebrew'] }).resolve();
    assert.equal(found?.info.path, installed);
  });

  it('finds a CLI and its node through the login shell, past start-up noise', async () => {
    executable('nvm/interpreter', 'exec /bin/sh "$@"');
    const installed = executable(
      'pnpm/ovld',
      `echo '{"version":"4.5.6"}'`,
      '/usr/bin/env interpreter'
    );
    executable('noise/ovld', `echo '{"version":"0.0.1"}'`);
    const shell = executable(
      'shell',
      `echo "${root}/noise/ovld"
echo "Welcome back"
PATH="${root}/pnpm:${root}/nvm:/usr/bin:/bin"; export PATH
shift; eval "$1"
echo "${root}/noise/ovld"`
    );
    const { installed: found } = await resolver({ shell }).resolve();
    assert.equal(found?.info.path, installed);
    assert.equal(found?.info.version, '4.5.6');
  });

  it('retries an installed CLI that lacks node with the login shell PATH', async () => {
    executable('nvm/interpreter', 'exec /bin/sh "$@"');
    executable('bin/ovld', `echo '{"version":"4.5.6"}'`, '/usr/bin/env interpreter');
    const shell = executable('shell', `PATH="${root}/nvm:/usr/bin:/bin"; export PATH\neval "$2"`);
    const { installed } = await resolver({ dirs: ['bin'], shell }).resolve();
    assert.equal(installed?.info.version, '4.5.6');
  });

  it('gives up on a login shell that hangs, even when a grandchild keeps its output open', async () => {
    const shell = executable('shell', 'sleep 30 &\nsleep 30');
    const started = Date.now();
    assert.equal(
      await readLoginShellPath({ env: { SHELL: shell, PATH: '/usr/bin:/bin' }, timeoutMs: 300 }),
      null
    );
    assert.ok(Date.now() - started < 5_000);
  });

  it('ignores directories, plain files and relative PATH entries named ovld', async () => {
    mkdirSync(path.join(root, 'a/ovld'), { recursive: true });
    mkdirSync(path.join(root, 'b'));
    writeFileSync(path.join(root, 'b/ovld'), 'not executable');
    fakeOvld('c', '1.0.0');
    const relative = path.relative(process.cwd(), path.join(root, 'c'));
    const found = await resolver({
      env: { PATH: [path.join(root, 'a'), path.join(root, 'b'), relative].join(':') }
    }).resolve();
    assert.equal(found.installed, null);
    assert.deepEqual(calls(), []);
  });

  it('skips a broken install for a working one, and explains it when only the app copy is left', async () => {
    const broken = executable('old/ovld', 'echo "needs a newer node" >&2; exit 1');
    fakeOvld('good', '2.0.0');
    const bundled = bundledCli();
    const both = await resolver({ bundled, dirs: ['old', 'good'] }).resolve();
    assert.equal(both.installed?.info.version, '2.0.0');
    const only = preferredCli(await resolver({ bundled, dirs: ['old'] }).resolve());
    assert.equal(only?.info.source, 'bundled');
    assert.match(only?.info.note ?? '', new RegExp(`${broken}.*needs a newer node`));
  });

  it("treats a link to the app's own copy as bundled", async () => {
    const entry = bundledCli();
    mkdirSync(path.join(root, 'bin'));
    symlinkSync(entry, path.join(root, 'bin/ovld'));
    const resolution = await resolver({ bundled: entry, dirs: ['bin'] }).resolve();
    assert.equal(resolution.installed, null);
  });

  it('caches the answer until the file is replaced, the cache expires, or a refresh', async () => {
    let time = 0;
    fakeOvld('bin', '1.0.0');
    const cli = resolver({ dirs: ['bin'], now: () => time });
    await Promise.all([cli.resolve(), cli.resolve()]);
    await cli.resolve();
    assert.equal(calls().length, 1);

    rmSync(path.join(root, 'bin/ovld'));
    fakeOvld('bin', '1.0.1');
    assert.equal((await cli.resolve()).installed?.info.version, '1.0.1');
    time += 60 * 60_000;
    await cli.resolve();
    await cli.resolve({ refresh: true });
    assert.equal(calls().length, 4);
  });
});

describe('runner service control', () => {
  const STATUS = `echo '{"service":null,"ranBy":"installed"}'`;
  const run = (
    action: Parameters<typeof runRunnerServiceControl>[0]['action'],
    cli: ReturnType<typeof resolver>
  ) => runRunnerServiceControl({ action, resolver: cli, backendUrl: 'http://127.0.0.1:4310' });

  it('installs the service only through the app copy', async () => {
    fakeOvld('bin', '1.0.0', STATUS);
    const result = await run('install', resolver({ bundled: bundledCli(), dirs: ['bin'] }));
    assert.equal(result.cli?.source, 'bundled');
    assert.deepEqual(
      calls().filter(call => call.includes('install')),
      ['bundled electron=1 runner service install --json']
    );
  });

  it('refuses to install through an installed CLI when the app copy is missing', async () => {
    fakeOvld('bin', '1.0.0', STATUS);
    const result = await run('install', resolver({ dirs: ['bin'] }));
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /Reinstall the app/);
    assert.ok(!calls().some(call => call.includes('install')));
  });

  for (const action of ['status', 'start', 'stop', 'restart', 'uninstall'] as const) {
    it(`runs ${action} with the installed CLI, and with the app copy when that fails`, async () => {
      const bundled = bundledCli();
      fakeOvld('bin', '1.0.0', STATUS);
      const first = await run(action, resolver({ bundled, dirs: ['bin'] }));
      assert.equal(first.status?.ranBy, 'installed');
      assert.equal(first.cli?.source, 'installed');

      for (const body of ['echo "Unknown command" >&2; exit 1', 'echo "Usage: ovld"']) {
        fakeOvld('bin', '1.0.0', body);
        const second = await run(action, resolver({ bundled, dirs: ['bin'] }));
        assert.equal(second.ok, true);
        assert.equal(second.status?.ranBy, 'bundled');
        assert.equal(second.cli?.source, 'bundled');
        assert.match(second.cli?.note ?? '', /Unknown command|Usage: ovld/);
      }
    });
  }

  it('re-reads an old status report with the app copy, but accepts it when it is all there is', async () => {
    fakeOvld('bin', '0.1.0', `echo '{"installed":true}'`);
    const withApp = await run('status', resolver({ bundled: bundledCli(), dirs: ['bin'] }));
    assert.equal(withApp.status?.ranBy, 'bundled');
    const alone = await run('status', resolver({ dirs: ['bin'] }));
    assert.deepEqual(alone.status, { installed: true });
  });

  it('reports a missing CLI and a failure of both copies', async () => {
    const missing = await run('start', resolver());
    assert.deepEqual([missing.ok, missing.cli], [false, null]);
    fakeOvld('bin', '1.0.0', 'echo installed-error >&2; exit 1');
    const bundled = bundledCli('echo bundled-error >&2; exit 1');
    const both = await run('start', resolver({ bundled, dirs: ['bin'] }));
    assert.deepEqual([both.ok, both.error], [false, 'bundled-error']);
  });
});

describe('CLI updater', () => {
  /** `ovld` whose version and update result live in files, as an npm install would change them. */
  function updatableOvld(updateBody: string): void {
    writeFileSync(path.join(root, 'version'), '1.0.0');
    executable(
      'bin/ovld',
      `v=$(cat "${root}/version")
if [ "$1" = version ]; then echo "{\\"version\\":\\"$v\\"}"; exit 0; fi
if [ "$2" = --check ]; then
  if [ "$v" = 2.0.0 ]; then a=false; else a=true; fi
  echo "{\\"currentVersion\\":\\"$v\\",\\"latestVersion\\":\\"2.0.0\\",\\"updateAvailable\\":$a}"; exit 0
fi
${updateBody}`
    );
  }

  it('updates the installed CLI it reports', async () => {
    updatableOvld(`printf 2.0.0 > "${root}/version"`);
    const updater = new CliUpdater(() => null, resolver({ bundled: bundledCli(), dirs: ['bin'] }));
    const before = await updater.checkForUpdates();
    assert.deepEqual([before.state, before.cli?.version], ['available', '1.0.0']);
    const after = await updater.runUpdate();
    assert.deepEqual(
      [after.state, after.currentVersion, after.cli?.version, after.cli?.path],
      ['not-available', '2.0.0', '2.0.0', path.join(root, 'bin/ovld')]
    );
  });

  it('says so when an update fails or changes a different installation', async () => {
    updatableOvld('echo "EACCES: permission denied" >&2; exit 1');
    const failing = new CliUpdater(() => null, resolver({ dirs: ['bin'] }));
    await failing.checkForUpdates();
    const failed = await failing.runUpdate();
    assert.equal(failed.state, 'error');
    assert.match(failed.message ?? '', /EACCES/);

    updatableOvld('exit 0');
    const elsewhere = new CliUpdater(() => null, resolver({ dirs: ['bin'] }));
    await elsewhere.checkForUpdates();
    const unchanged = await elsewhere.runUpdate();
    assert.equal(unchanged.state, 'error');
    assert.match(unchanged.message ?? '', /still 1\.0\.0/);
  });

  it('never offers an update for the bundled copy', async () => {
    const updater = new CliUpdater(() => null, resolver({ bundled: bundledCli() }));
    const status = await updater.checkForUpdates();
    assert.deepEqual(
      [status.state, status.updateAvailable, status.currentVersion, status.cli?.source],
      ['unsupported', false, '9.0.0', 'bundled']
    );
    await updater.runUpdate();
    assert.deepEqual(calls(), []);
  });
});

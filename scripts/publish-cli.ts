/* eslint-disable no-console */
import { existsSync } from 'node:fs';
import path from 'node:path';

import { SKIP_GATE_ENV, SKIP_GATE_FLAG } from './release-gate.mjs';
import {
  applyReleaseGate,
  fail,
  readPackageVersion,
  repoRoot,
  run,
  runCapture,
  type RunOptions
} from './release-helpers.ts';

const cliDir = path.join(repoRoot, 'cli');
const cliDist = path.join(cliDir, 'dist', 'index.js');

const AUTH_TOKEN_KEYS = ['NPM_TOKEN', 'YARN_NPM_AUTH_TOKEN', 'NODE_AUTH_TOKEN'] as const;

type Args = {
  dryRun: boolean;
  otp: string | null;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, otp: null };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    switch (token) {
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--otp':
        args.otp = argv[(i += 1)] ?? fail('Missing value for --otp.');
        break;
      case '--help':
        printHelp();
        process.exit(0);
        return args;
      default:
        fail(`Unknown argument: ${token}`);
    }
  }

  return args;
}

function printHelp(): void {
  console.log(`Publish overlord-cli to the public npm registry.

Local publishing requires an npm login session with 2FA enabled on the
maintainer account. Granular access tokens can no longer publish when the
package is configured for "Require two-factor authentication and disallow
tokens".

Usage:
  yarn cli:publish
  yarn cli:publish -- --otp 123456
  yarn cli:publish -- --dry-run

Flags:
  --otp <code>   One-time password from your authenticator app
  --dry-run      Print the resolved publish command without uploading
  ${SKIP_GATE_FLAG}
                 Emergency only: publish without a matching release stamp
                 (also ${SKIP_GATE_ENV}=1)

The release gate refuses to publish unless the working tree is clean and
yarn release:preflight has stamped HEAD (contract/releases/README.md).

CI publishing uses npm trusted publishing (OIDC). Configure the trusted
publisher on npmjs.com for this repository's workflow, grant
id-token: write in GitHub Actions, and do not set NPM_TOKEN or
NODE_AUTH_TOKEN in the workflow environment.

See https://docs.npmjs.com/trusted-publishers/
`);
}

function isCiPublish(): boolean {
  return process.env.GITHUB_ACTIONS === 'true';
}

function stripAuthTokens(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of AUTH_TOKEN_KEYS) {
    if (env[key]?.trim()) {
      console.log(`Stripping ${key} from the publish environment.`);
    }
    delete env[key];
  }
  return env;
}

function ensureBuildOutput(): void {
  if (!existsSync(cliDist)) {
    fail(`Missing ${path.relative(repoRoot, cliDist)}. Run yarn cli:build:prod first.`);
  }
}

/** npm commands run in cli/ without any registry token in the environment. */
function npmOptions(): RunOptions {
  return { cwd: cliDir, env: stripAuthTokens() };
}

// A release that failed after this step is run again from the start (in CI: the
// Release workflow re-run). npm refuses to publish over an existing version, so a
// version that is already on the registry is treated as published.
function alreadyPublished(version: string): boolean {
  return (
    runCapture('npm', ['view', `overlord-cli@${version}`, 'version'], npmOptions()) === version
  );
}

function ensureLocalPublisher(): void {
  const npmUser = runCapture('npm', ['whoami'], npmOptions());
  if (!npmUser) {
    fail(
      'npm is not authenticated for interactive publishing. Run `npm login` with a maintainer account that has 2FA enabled, then retry with --otp if prompted.'
    );
  }
  console.log(`npm publisher: ${npmUser}`);
}

function main(): void {
  const args = parseArgs(applyReleaseGate('cli:publish', process.argv.slice(2)));
  const version = readPackageVersion(path.join(cliDir, 'package.json'), {
    missingVersion: 'cli/package.json',
    unreadable: 'cli/package.json'
  });
  const publishEnv = stripAuthTokens();
  const publishArgs = ['publish', '--tag', 'latest', ...(args.otp ? [`--otp=${args.otp}`] : [])];

  ensureBuildOutput();

  console.log(`\nPackage: overlord-cli@${version}`);
  console.log(`Registry: https://registry.npmjs.org/`);

  if (isCiPublish()) {
    console.log('Mode: CI trusted publishing (OIDC)');
  } else {
    console.log('Mode: local interactive publish (2FA)');
    if (!args.dryRun) {
      ensureLocalPublisher();
    }
  }

  if (args.dryRun) {
    console.log('\nDry run enabled; no npm publish was performed.');
    console.log(`Resolved command: npm ${publishArgs.join(' ')}`);
    return;
  }

  if (alreadyPublished(version)) {
    console.log(`\n✔ overlord-cli@${version} is already on npm; nothing to publish.\n`);
    return;
  }

  run('npm', publishArgs, { cwd: cliDir, env: publishEnv });

  console.log(`\n✔ npm publish complete for overlord-cli@${version}\n`);
}

main();

# ADR 0115: Pushing `main` to the `release` branch runs the release gate in CI

- Date: 2026-11-30
- Status: accepted
- Contract version: 182.14.0
- Supersedes: none (amends [ADR 0052](0052-manual-release-gate.md))

## Context

ADR 0052 put a gate around a release that the owner runs by hand on their own Mac:
preflight, publish the CLI, publish the desktop app, deploy the backend, finish. Every
step needs that machine: the Developer ID certificate in its keychain, an interactive
npm login with a one-time password, and a logged-in Railway CLI. The owner wants to
release the whole system by pushing `main` to a branch.

Two things in ADR 0052 stand in the way. It says the release stays manual and rejects a
CI workflow, and preflight takes the contract impact as a typed declaration, which a
push cannot carry.

## Decision

A release is still a deliberate act by a person, but the act is a push, and the steps
run in GitHub Actions (`.github/workflows/release.yml`). The gate's guarantees do not
change: a committed SHA, a clean tree, the range check from the `production` tag, a
stamp that names `HEAD`, and one atomic push of `prod` and the `production` tag.

- **Trigger.** A push to the `release` branch releases the pushed commit:
  `git push origin main:release`. The branch is not named `production` because a branch
  and a tag with the same name make that push ambiguous, and the `production` tag is
  the record of what was released. Pushes to `main` still only run the checks. The
  workflow refuses a commit that is not on `main`.
- **Detected impact.** `yarn release:preflight auto` computes the impact from
  `contract/VERSION` at the range start and at `HEAD`, the same computation the range
  check compares a declaration against, and then applies every other range rule with
  that impact. The stamp records `impactSource: detected`. The declared form
  (`<none|patch|minor|major>`) is unchanged and records `declared`.
- **Major releases need a second act.** Under `auto`, a major range is refused unless
  `--allow-major` is passed. The workflow passes it only when it was started by hand
  with `allow_major` ticked. A push alone can never ship a compatibility break.
- **Version commit.** When the app version at `HEAD` equals the version at the
  `production` tag, the workflow runs `yarn version:update:minor`, commits the four
  `package.json` files and pushes that commit to `main` and `release` in one atomic
  push; the release is of that commit. If `main` has moved on, the push is refused
  and nothing has been published. A version bumped by hand is kept.
- **Order.** Checks, version commit, preflight, then the CLI (npm trusted publishing,
  no token) and the desktop app (signed and notarized on a macOS runner), then the
  backend (`railway up` with a project token), then finish. `prod` moves last, so the
  web app still ships only after everything else has.
- **Generated files that are tracked.** `.yarn/install-state.gz` and
  `backend/dist-server/` are build outputs that git tracks. The workflow marks them
  `skip-worktree` after installing, so rewriting them does not make the tree dirty.
  Nothing that is released is built from them: the desktop package and both
  Dockerfiles build the server bundle themselves.
- **Credentials.** They are secrets of a GitHub Environment named `release`, which
  only the `release` and `main` branches can use. Finish pushes with a deploy key,
  because the workflow token may not push a range that changes workflow files.
- **Rehearsal.** Started by hand with `dry_run`, the workflow builds, signs and
  notarizes, runs every publish step as a dry run, and pushes nothing.

The owner's Mac remains a supported way to release, with the same commands.

## Consequences

- Anyone who can push to `release` can release. That is the same set of people who
  can push to `main`; the `release` environment can require a reviewer if that is too
  wide.
- The typed declaration was a human cross-check that the range was the size the owner
  expected. Under `auto` that check is gone for patch and minor ranges. The bump
  itself is still made deliberately through `yarn version:contract`, and a major range
  still needs explicit approval.
- A run that fails after the CLI was published can be run again: the CLI publish skips
  a version that is already on npm, the GitHub release upload overwrites its assets,
  and the version is not bumped twice.
- The version commit is pushed with the workflow token, so it starts no other
  workflow. `contract.yml` no longer runs on pushes to `release` or `prod`; the release
  workflow calls it first.
- A bare `railway up` or `npm publish` still bypasses the gate, as before.

## Alternatives considered

- Releasing on every push to `main`: rejected. A release publishes to npm and updates
  every installed desktop app; it must stay a separate, deliberate act.
- Using `prod` as the trigger: rejected. Vercel deploys the web app from `prod`, so the
  web app would ship before the range was checked and before the backend it needs.
- A branch named `production`: rejected because of the tag of the same name.
- Keeping the typed declaration by reading it from the commit message or a file:
  rejected. It would be a second place to state what `contract/VERSION` already says.
- A personal access token for the finish push: rejected in favour of a deploy key,
  which is scoped to this repository and belongs to no person.

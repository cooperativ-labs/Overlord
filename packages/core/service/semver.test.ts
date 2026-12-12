import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareSemanticVersions, semverAtLeast, semverGreaterThan } from './semver.js';

describe('compareSemanticVersions', () => {
  it('orders core versions numerically, ignoring a leading v and build metadata', () => {
    assert.equal(compareSemanticVersions('12.2.0', '12.3.0'), -1);
    assert.equal(compareSemanticVersions('12.3.0', '12.3.0'), 0);
    assert.equal(compareSemanticVersions('v12.10.0', '12.9.0'), 1);
    assert.equal(compareSemanticVersions('2.1.327', '2.1.328'), -1);
    assert.equal(compareSemanticVersions('2.2.0', '2.1.999'), 1);
    assert.equal(compareSemanticVersions('1.0.0+build.1', '1.0.0+build.2'), 0);
    assert.equal(compareSemanticVersions('0.2608140931.0', '0.2608140801.0'), 1);
  });

  it('orders prereleases by SemVer 2.0.0 precedence', () => {
    assert.equal(compareSemanticVersions('1.0.0-alpha', '1.0.0'), -1);
    assert.equal(compareSemanticVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
    assert.equal(compareSemanticVersions('1.0.0-beta.11', '1.0.0-beta.2'), 1);
    assert.equal(compareSemanticVersions('1.0.0-rc.1', '1.0.0-rc.1.1'), -1);
  });

  it('answers null for anything that is not a semantic version', () => {
    assert.equal(compareSemanticVersions('2026-12-10', '2026-12-10'), null);
    assert.equal(compareSemanticVersions('12.2', '12.2.0'), null);
    assert.equal(compareSemanticVersions('01.2.3', '1.2.3'), null);
    assert.equal(compareSemanticVersions('not-a-version', '1.0.0'), null);
  });
});

describe('semverAtLeast / semverGreaterThan', () => {
  it('gate on precedence', () => {
    assert.equal(semverAtLeast('0.170.0', '0.170.0'), true);
    assert.equal(semverAtLeast('0.169.9', '0.170.0'), false);
    assert.equal(semverGreaterThan('0.171.0', '0.170.0'), true);
    assert.equal(semverGreaterThan('0.170.0', '0.170.0'), false);
  });

  it('never let an unreadable version satisfy a gate', () => {
    assert.equal(semverAtLeast('', '0.170.0'), false);
    assert.equal(semverAtLeast('0.2608140931', '0.2608140931.0'), false);
    assert.equal(semverGreaterThan('not-a-version', '0.170.0'), false);
  });
});

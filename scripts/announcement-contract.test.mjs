import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { URL } from 'node:url';

import {
  ANNOUNCEMENT_CLAIM_KINDS,
  ANNOUNCEMENT_CLAIM_STATUSES,
  ANNOUNCEMENT_RETIREMENT_REASONS,
  ANNOUNCEMENT_STATES,
  ANNOUNCEMENT_TEXT_LIMITS,
  ANNOUNCEMENT_VERSION_CONVENTIONS
} from '../packages/contract/src/announcements.ts';

const migrations = {
  '20261211130000_announcements': {
    lengths: {
      target_branch: 'targetBranch',
      rule: 'rule',
      expected_change: 'expectedChange',
      expected_decision: 'expectedDecision',
      close_note: 'closeNote',
      client_request_id: 'clientRequestId',
      path: 'path',
      field: 'field',
      value: 'version',
      impact: 'impact',
      title: 'title'
    },
    enums: {
      state: ANNOUNCEMENT_STATES,
      kind: ANNOUNCEMENT_CLAIM_KINDS,
      status: ANNOUNCEMENT_CLAIM_STATUSES
    }
  },
  '20261211140000_announcement_claim_retirements': {
    lengths: {
      evidence_path: 'path',
      evidence_field: 'field',
      observed_version: 'version',
      repository_rule: 'repositoryRule'
    },
    enums: {
      reason: ANNOUNCEMENT_RETIREMENT_REASONS,
      convention: ANNOUNCEMENT_VERSION_CONVENTIONS
    }
  },
  '20261211150000_announcement_replies': {
    lengths: { body: 'replyBody', client_request_id: 'clientRequestId' },
    enums: {}
  }
};

for (const edition of ['sqlite', 'postgres']) {
  test(`${edition} announcement migration constraints match the shared contract constants`, () => {
    for (const [migration, checks] of Object.entries(migrations)) {
      const sql = readFileSync(
        new URL(`../database/${edition}/migrations/${migration}.sql`, import.meta.url),
        'utf8'
      );
      const lengths = Map.groupBy(
        sql.matchAll(/\b(?:char_)?length\((\w+)\) BETWEEN 1 AND (\d+)/gi),
        ([, column]) => column
      );
      assert.deepEqual([...lengths.keys()].sort(), Object.keys(checks.lengths).sort());
      for (const [column, key] of Object.entries(checks.lengths)) {
        for (const [, , maximum] of lengths.get(column)) {
          assert.equal(Number(maximum), ANNOUNCEMENT_TEXT_LIMITS[key], `${migration}: ${column}`);
        }
      }
      for (const [column, expected] of Object.entries(checks.enums)) {
        const constraint = new RegExp(`\\b${column} IN \\(([^)]+)\\)`, 'i').exec(sql);
        assert.ok(constraint, `${migration}: missing ${column} enum CHECK`);
        assert.deepEqual([...constraint[1].matchAll(/'([^']+)'/g)].map(([, value]) => value), expected);
      }
    }
  });
}

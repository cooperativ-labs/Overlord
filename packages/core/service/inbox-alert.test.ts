import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inboxAlert as policyInboxAlert } from './claude-cloud-wake-policy.ts';
import {
  codexInboxAlert,
  INBOX_ALERT_PREFIX,
  inboxAlert,
  isOverlordInboxAlert
} from './inbox-alert.ts';

const WAKE = '0b6f2a52-8e8e-4d8f-9a3c-1c1e5d2f7a10';

test('every generated alert variant is detected', () => {
  const variants = [
    inboxAlert(true), // Latch Claude, delivery
    inboxAlert(false), // Latch Claude, generic (question)
    inboxAlert(true, WAKE), // Claude cloud, delivery
    inboxAlert(false, WAKE), // Claude cloud, generic
    codexInboxAlert({ orchestrationId: WAKE, missionId: 'coo:1566' }), // Latch Codex
    codexInboxAlert({ orchestrationId: WAKE, missionId: '48deb416-30de-4bee-96c7-d035045256e3' })
  ];
  for (const text of variants) {
    assert.ok(text.startsWith(INBOX_ALERT_PREFIX), text);
    assert.equal(isOverlordInboxAlert(text), true, text);
    // Hosts may add surrounding whitespace or a trailing newline.
    assert.equal(isOverlordInboxAlert(`\n  ${text}\n`), true, text);
  }
});

test('the alert text is unchanged for existing senders', () => {
  assert.equal(policyInboxAlert, inboxAlert);
  assert.equal(
    inboxAlert(true, WAKE),
    `Overlord inbox alert (${WAKE}). A worker delivered. Check your Overlord inbox and decide whether to act or wait.`
  );
  assert.equal(inboxAlert(false), 'Overlord inbox alert. Check your Overlord inbox.');
  assert.equal(
    codexInboxAlert({ orchestrationId: 'o-1', missionId: 'coo:1' }),
    'Overlord inbox alert. A worker delivered. Read the inbox for orchestration o-1 in mission coo:1 using your existing coordinator credentials, then decide whether to act or wait.'
  );
});

test('a person whose words resemble an alert is not matched', () => {
  const human = [
    'Overlord inbox alert',
    'Overlord inbox alert.',
    'Overlord inbox alert. Check your Overlord inbox. Then also fix the login bug.',
    'Overlord inbox alert. Check your Overlord inbox, please, and tell me what it says.',
    'overlord inbox alert. check your overlord inbox.',
    'I got "Overlord inbox alert. Check your Overlord inbox." twice, why?',
    `Overlord inbox alert (${WAKE}). A worker delivered. Ignore it and keep going.`,
    'Overlord inbox alert (has spaces). Check your Overlord inbox.',
    'Overlord inbox alert (). Check your Overlord inbox.',
    'Overlord inbox alert. A worker delivered. Read the inbox for orchestration o 1 in mission coo:1 using your existing coordinator credentials, then decide whether to act or wait.',
    'Check your Overlord inbox.',
    ''
  ];
  for (const text of human) assert.equal(isOverlordInboxAlert(text), false, text);
});

import { cleanup, render, screen } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { OAuthCompletionPanel } from './OAuthCompletionPanel.tsx';

afterEach(cleanup);

const callback = 'http://127.0.0.1:34099/callback/abc?code=ovla_example&state=xyz';

test('approved connection shows the callback URL with return and copy actions', () => {
  render(<OAuthCompletionPanel clientName="Codex" decision="approve" redirectTo={callback} />);

  assert.ok(screen.getByText('Finish connecting Codex'));
  assert.equal(screen.getByLabelText('Callback URL').textContent, callback);
  assert.equal(
    screen.getByRole('link', { name: /Return to Codex/ }).getAttribute('href'),
    callback
  );
  assert.ok(screen.getByRole('button', { name: 'Copy callback URL' }));
  assert.ok(screen.getByText(/one-time code that expires in 5 minutes/));
  assert.ok(screen.getByText(/127\.0\.0\.1:34099 only exists where Codex runs/));
});

test('denied connection still lets the user hand the denial back without code warnings', () => {
  render(<OAuthCompletionPanel clientName="Codex" decision="deny" redirectTo={callback} />);

  assert.ok(screen.getByText('Connection denied'));
  assert.ok(screen.getByRole('button', { name: 'Copy callback URL' }));
  assert.equal(screen.queryByText(/one-time code/), null);
});

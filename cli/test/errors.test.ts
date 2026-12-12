import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CliError,
  formatCliError,
  formatExecutionRequestAlreadyLinkedDiagnostic,
  isExecutionRequestAlreadyLinkedError,
  isExecutionRequestAlreadyLinkedPayload,
  isUnlinkableExecutionRequestError,
  REFUSAL_PREDICATES,
  refusalOutput
} from '../src/errors.ts';

function assertAlreadyLinkedDiagnostic(message: string): void {
  assert.match(message, /already linked to another mission session/i);
  assert.match(message, /execution_request_already_linked/);
  assert.match(message, /resume-follow-up/);
  assert.doesNotMatch(message, /auth login|credentials were rejected/i);
}

test('already-linked execution-request diagnostic is distinct from authentication failure', () => {
  const diagnostic = formatExecutionRequestAlreadyLinkedDiagnostic();
  assertAlreadyLinkedDiagnostic(diagnostic);
  assert.equal(isExecutionRequestAlreadyLinkedError(new CliError({ message: diagnostic })), true);
  assert.equal(isUnlinkableExecutionRequestError(new CliError({ message: diagnostic })), false);
});

test('already-linked payload detection uses the backend error code', () => {
  assert.equal(
    isExecutionRequestAlreadyLinkedPayload({
      error: 'Execution request is already linked to another session',
      code: 'execution_request_already_linked'
    }),
    true
  );
  assert.equal(
    isExecutionRequestAlreadyLinkedPayload({
      error: 'Authentication required',
      code: 'unauthenticated'
    }),
    false
  );
  assert.equal(
    isExecutionRequestAlreadyLinkedError(
      new CliError({
        message:
          'Execution request is already linked to another session — (execution_request_already_linked)'
      })
    ),
    true
  );
  assert.equal(
    isExecutionRequestAlreadyLinkedError(
      new CliError({ message: 'Your saved credentials were rejected. Run `ovld auth login`.' })
    ),
    false
  );
});

test('formatCliError rewrites already-linked attach errors with recovery guidance', () => {
  const formatted = formatCliError(
    new Error('Execution request is already linked to another session')
  );
  assertAlreadyLinkedDiagnostic(formatted);
});

function refusal(payload: Record<string, unknown> | undefined): CliError {
  return new CliError({ message: 'refused', ...(payload ? { payload } : {}) });
}

test('refusalOutput prints a coded refusal with its details when the predicate accepts it', () => {
  const draft = refusal({
    error: 'conflict',
    code: 'report_draft_conflict',
    details: { revision: 3 }
  });
  assert.deepEqual(refusalOutput(draft, REFUSAL_PREDICATES.reportDraft), {
    error: 'conflict',
    code: 'report_draft_conflict',
    details: { revision: 3 }
  });
  // Details are optional for code-matched refusals.
  assert.deepEqual(
    refusalOutput(
      refusal({ error: 'done', code: 'delivery_already_accepted' }),
      REFUSAL_PREDICATES.finalization
    ),
    { error: 'done', code: 'delivery_already_accepted' }
  );
  // A missing error message prints as null.
  assert.deepEqual(
    refusalOutput(refusal({ code: 'delivery_already_accepted' }), REFUSAL_PREDICATES.finalization),
    { error: null, code: 'delivery_already_accepted' }
  );
});

test('refusalOutput keeps each family to its own codes', () => {
  const draft = refusal({ error: 'x', code: 'report_draft_sealed' });
  const finalization = refusal({ error: 'x', code: 'delivery_receipt_not_found' });
  assert.equal(refusalOutput(draft, REFUSAL_PREDICATES.finalization), null);
  assert.equal(refusalOutput(finalization, REFUSAL_PREDICATES.reportDraft), null);
});

test('announcement refusals print only when they carry details (ADR 0138)', () => {
  assert.deepEqual(
    refusalOutput(
      refusal({ error: 'held', code: 'announcement_flag_claimed', details: { holder: 'a' } }),
      REFUSAL_PREDICATES.announcement
    ),
    { error: 'held', code: 'announcement_flag_claimed', details: { holder: 'a' } }
  );
  assert.equal(
    refusalOutput(
      refusal({ error: 'x', code: 'announcement_not_found' }),
      REFUSAL_PREDICATES.announcement
    ),
    null
  );
});

test('refusalOutput ignores uncoded payloads and non-CliError values', () => {
  assert.equal(refusalOutput(new Error('x'), REFUSAL_PREDICATES.announcement), null);
  assert.equal(refusalOutput(refusal(undefined), REFUSAL_PREDICATES.announcement), null);
  assert.equal(
    refusalOutput(refusal({ error: 'x', details: {} }), REFUSAL_PREDICATES.announcement),
    null
  );
});

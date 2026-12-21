import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempDir = mkdtempSync(path.join(tmpdir(), 'overlord-protocol-flags-'));
const { bootstrapIntegrationTestDb } = await import('../test-helpers.ts');
await bootstrapIntegrationTestDb({ sqlitePath: path.join(tempDir, 'webapp.sqlite') });
const { ApiError } = await import('../errors.ts');
const {
  coordinatorKeyInput,
  exclusiveTextInput,
  integerFlag,
  optionalBoolFlag,
  optionalBooleanFlag
} = await import('./flags.ts');

test('integer flags accept only safe decimal integers and enforce bounds', () => {
  const read = (value: string) => integerFlag({ flags: { '--value': value } }, '--value');
  assert.equal(integerFlag({}, '--value'), undefined);
  assert.equal(integerFlag({}, '--value', { fallback: 20 }), 20);
  assert.equal(read('3'), 3);
  assert.equal(read('-3'), -3);
  for (const value of ['3abc', 'abc', '', ' 3', '1.0', '1e2', '9007199254740992']) {
    assert.throws(
      () => read(value),
      (error: unknown) =>
        error instanceof ApiError &&
        error.status === 400 &&
        error.code === 'invalid_input' &&
        error.message.includes('--value')
    );
  }
  assert.throws(() => integerFlag({ flags: { '--value': '0' } }, '--value', { min: 1 }));
  assert.throws(() => integerFlag({ flags: { '--value': '4' } }, '--value', { max: 3 }));
});

const reject = (reason: string) => () =>
  new ApiError(400, `rejected: ${reason}`, undefined, 'invalid_input');
const isRejected = (message: string) => (error: unknown) =>
  error instanceof ApiError &&
  error.status === 400 &&
  error.code === 'invalid_input' &&
  error.message === message;

test('exclusiveTextInput reads inline or file text and rejects bad combinations', () => {
  const read = (body: Parameters<typeof exclusiveTextInput>[0]) =>
    exclusiveTextInput(body, '--text', '--text-file', why => reject(why)());
  assert.equal(read({}), undefined);
  assert.equal(read({ flags: { '--text': 'inline' } }), 'inline');
  assert.equal(read({ flags: { '--text': '' } }), '');
  assert.equal(
    read({ flags: { '--text-file': '-' }, fileInputs: { '--text-file': 'from file' } }),
    'from file'
  );
  assert.throws(() => read({ flags: { '--text': true } }), isRejected('rejected: type'));
  assert.throws(
    () =>
      read({ flags: { '--text': 'a', '--text-file': '-' }, fileInputs: { '--text-file': 'b' } }),
    isRejected('rejected: both')
  );
  // A non-string inline value is reported as a type error even when the file flag is also present.
  assert.throws(
    () => read({ flags: { '--text': true, '--text-file': '-' } }),
    isRejected('rejected: type')
  );
  // File flag without payload: resolveInput's own error is untouched.
  assert.throws(
    () => read({ flags: { '--text-file': '-' } }),
    isRejected('Missing file input for --text-file')
  );
});

test('coordinatorKeyInput trims the key and leaves blank handling to the caller', () => {
  const read = (body: Parameters<typeof coordinatorKeyInput>[0]) =>
    coordinatorKeyInput(body, why => reject(why)());
  assert.equal(read({}), undefined);
  assert.equal(read({ flags: { '--coordinator-key': '  key-1 ' } }), 'key-1');
  assert.equal(read({ flags: { '--coordinator-key': '   ' } }), '');
  assert.equal(
    read({
      flags: { '--coordinator-key-file': '-' },
      fileInputs: { '--coordinator-key-file': ' file-key\n' }
    }),
    'file-key'
  );
  assert.throws(
    () => read({ flags: { '--coordinator-key': false } }),
    isRejected('rejected: type')
  );
  assert.throws(
    () =>
      read({
        flags: { '--coordinator-key': 'a', '--coordinator-key-file': '-' },
        fileInputs: { '--coordinator-key-file': 'b' }
      }),
    isRejected('rejected: both')
  );
});

test('optionalBooleanFlag accepts every boolean spelling', () => {
  const read = (value?: string | boolean) =>
    optionalBooleanFlag(
      value === undefined ? {} : { flags: { '--on': value } },
      '--on',
      reject('bool')
    );
  assert.equal(read(), undefined);
  assert.equal(read(true), true);
  assert.equal(read('true'), true);
  assert.equal(read(false), false);
  assert.equal(read('false'), false);
  for (const bad of ['yes', '', 'TRUE', '1']) {
    assert.throws(() => read(bad), isRejected('rejected: bool'));
  }
});

test('optionalBoolFlag keeps its negated flag and plain 400 error', () => {
  const read = (flags: Record<string, string | boolean>) =>
    optionalBoolFlag({ body: { flags }, name: '--on', negatedName: '--no-on' });
  assert.equal(read({}), undefined);
  assert.equal(read({ '--on': 'true' }), true);
  assert.equal(read({ '--on': 'false' }), false);
  assert.equal(read({ '--on': true, '--no-on': true }), false);
  assert.throws(
    () => read({ '--on': 'maybe' }),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 400 &&
      error.code === undefined &&
      error.message === '--on must be true or false'
  );
});

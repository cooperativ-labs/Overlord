import assert from 'node:assert/strict';
import test from 'node:test';

import { readEnvUserToken } from '../src/auth-credentials.ts';
import { errorMessageFromJson } from '../src/response-json.ts';

test('readEnvUserToken prefers OVERLORD_USER_TOKEN, then OVLD_USER_TOKEN, then USER_TOKEN', () => {
  assert.equal(
    readEnvUserToken({ OVERLORD_USER_TOKEN: ' a ', OVLD_USER_TOKEN: 'b', USER_TOKEN: 'c' }),
    'a'
  );
  assert.equal(readEnvUserToken({ OVLD_USER_TOKEN: 'b', USER_TOKEN: 'c' }), 'b');
  assert.equal(readEnvUserToken({ USER_TOKEN: 'c' }), 'c');
  assert.equal(readEnvUserToken({ OVERLORD_USER_TOKEN: '  ' }), undefined);
  assert.equal(readEnvUserToken({ Overlord_USER_TOKEN: 'legacy' }), undefined);
});

test('errorMessageFromJson keeps detail and code', () => {
  assert.equal(errorMessageFromJson({ error: 'Bad', detail: 'why', code: 'x' }), 'Bad — why — (x)');
  assert.equal(errorMessageFromJson({ message: 'm' }), 'm');
  assert.equal(errorMessageFromJson('nope'), null);
});

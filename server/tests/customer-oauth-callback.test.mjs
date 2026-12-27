import test from 'node:test';
import assert from 'node:assert/strict';
import { customerOAuthCallbackIssue, validCustomerOAuthCode } from '../src/customer-oauth-callback.js';
const callback = query => new URL('https://example.test/api/customer-auth/callback?' + query);

test('shared callback requires one code/state and ignores bounded non-authoritative metadata', () => {
  assert.equal(customerOAuthCallbackIssue(callback('state=s&code=c'), 'GET'), null);
  assert.equal(customerOAuthCallbackIssue(callback('state=s&code=c&scope=admin&company_id=biz_Forged&extra=1'), 'GET'), null);
  for (const query of ['state=s', 'code=c', 'state=s&state=s&code=c', 'state=s&code=c&code=c', 'state=s&code=c&extra=1&extra=2'])
    assert.equal(customerOAuthCallbackIssue(callback(query), 'GET'), 'callback_shape_invalid');
  assert.equal(customerOAuthCallbackIssue(callback('state=s&code=c'), 'POST'), 'callback_shape_invalid');
});

test('shared callback preserves finite query/count bounds and rejects alternate authority', () => {
  assert.equal(customerOAuthCallbackIssue(callback('state=s&code=c&extra=' + 'a'.repeat(4096)), 'GET'), 'callback_shape_invalid');
  assert.equal(customerOAuthCallbackIssue(callback('state=s&code=c&' + Array.from({length:15}, (_,i)=>`x${i}=1`).join('&')), 'GET'), 'callback_shape_invalid');
  for (const key of ['error','error_description','error_uri'])
    assert.equal(customerOAuthCallbackIssue(callback(`state=s&code=c&${key}=value`), 'GET'), 'provider_authorization_error');
  for (const key of ['iss','access_token','id_token','token_type','response'])
    assert.equal(customerOAuthCallbackIssue(callback(`state=s&code=c&${key}=value`), 'GET'), 'unsupported_callback_authority');
});

test('shared code validation preserves printable OAuth VSCHAR and rejects all controls or non-ASCII', () => {
  for (let point=0;point<=127;point++) assert.equal(validCustomerOAuthCode('code' + String.fromCharCode(point)), point>=32 && point<=126, `ASCII ${point}`);
  assert.equal(validCustomerOAuthCode('a'.repeat(2048)), true);
  for (const code of ['', 'a'.repeat(2049), 'code\n', 'code\r', 'code\u200b', 'codeé', null, 7, {}])
    assert.equal(validCustomerOAuthCode(code), false);
});

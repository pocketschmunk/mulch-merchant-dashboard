import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { parseOAuth, validateOAuth, opaque, shopifyCallbackIssue } from '../src/shopify-security.js';

const config = { configured: true, merchantApps: true, paidOwned: true, secret: 'private-fixture-secret-never-log' };
const now = Date.now();
function callback(changes = {}) {
  const fields = new URLSearchParams({ shop: 'ripewq-kq.myshopify.com', code: 'private-fixture-code-never-log',
    state: opaque(), timestamp: String(Math.floor(now / 1000)), ...changes });
  const canonical = new URLSearchParams([...fields].sort(([a], [b]) => a.localeCompare(b))).toString().replaceAll('+', '%20');
  fields.set('hmac', createHmac('sha256', config.secret).update(canonical).digest('hex'));
  return new URL(`https://mulch.example.test/api/shopify/callback?${fields}`);
}
function rejected(url, issue, verify = false, at = now) {
  const privateValues = ['code', 'state', 'hmac', 'host'].map(key => url.searchParams.get(key)).filter(value => value && value.length >= 8);
  assert.throws(() => (verify ? validateOAuth : parseOAuth)(url, config, at), error => {
    assert.equal(error.code, 'shopify_callback_invalid'); assert.equal(error.status, 400);
    assert.deepEqual(error.details, { callbackIssue: issue }); assert.equal(shopifyCallbackIssue(error), issue);
    assert.equal(typeof error.message, 'string'); assert.ok(error.message.length > 20);
    const visible = JSON.stringify({ message: error.message, details: error.details });
    for (const value of [...privateValues, config.secret, url.href]) assert.equal(visible.includes(value), false);
    return true;
  });
}

test('valid real-store-shaped callbacks with canonical modern admin host remain accepted', () => {
  const url = callback({ host: Buffer.from('admin.shopify.com/store/ripewq-kq').toString('base64url') });
  assert.equal(validateOAuth(url, config, now).shop, 'ripewq-kq.myshopify.com');
  assert.equal(parseOAuth(url, config, now).code, 'private-fixture-code-never-log');
});
test('missing state and other required fields produce distinct bounded recovery diagnostics', () => {
  const missingState = callback(); missingState.searchParams.delete('state'); rejected(missingState, 'missing_state');
  for (const field of ['shop', 'code', 'timestamp', 'hmac']) {
    const url = callback(); url.searchParams.delete(field); rejected(url, 'missing_fields');
  }
});
test('unsupported, duplicate and malformed parameters remain rejected without echoing values', () => {
  const unknown = callback(); unknown.searchParams.set('private-fixture-unknown-key', 'private-fixture-value'); rejected(unknown, 'unsupported_parameters');
  const duplicate = callback(); duplicate.searchParams.append('state', 'private-fixture-duplicate-value'); rejected(duplicate, 'duplicate_parameters');
  rejected(callback({ host: '\ufffd' }), 'malformed_parameters');
  const badEncoding = callback(); badEncoding.search += '&host=%ZZ'; rejected(badEncoding, 'malformed_url');
});
test('signature shape and signature mismatch are separate and HMAC verification is never bypassed', () => {
  rejected(callback({ hmac: 'bad' }), 'signature_mismatch', true);
  const malformed = callback(); malformed.searchParams.set('hmac', 'bad'); rejected(malformed, 'malformed_signature');
  const tampered = callback(); tampered.searchParams.set('code', 'private-fixture-tampered-code');
  assert.equal(parseOAuth(tampered, config, now).code, 'private-fixture-tampered-code');
  rejected(tampered, 'signature_mismatch', true);
});
test('timestamp format and age are separate without expanding the five-minute window', () => {
  rejected(callback({ timestamp: 'invalid' }), 'malformed_timestamp');
  rejected(callback(), 'stale_timestamp', false, now + 301000);
  rejected(callback(), 'stale_timestamp', false, now - 301000);
});
test('state, authorization code and host restrictions are unchanged and diagnostic-only', () => {
  rejected(callback({ state: 'invalid' }), 'malformed_state');
  rejected(callback({ code: 'private code with spaces' }), 'malformed_code');
  rejected(callback({ host: Buffer.from('attacker.example/store/ripewq-kq').toString('base64url') }), 'malformed_host');
  const hash = callback(); hash.hash = 'fragment'; rejected(hash, 'malformed_url');
});
test('log category extraction rejects untrusted, inherited and unrelated error details', () => {
  for (const details of [undefined, { callbackIssue: 'private-fixture-secret' }, { callbackIssue: '__proto__' }, { callbackIssue: {} }]) {
    assert.equal(shopifyCallbackIssue({ code: 'shopify_callback_invalid', details }), null);
  }
  assert.equal(shopifyCallbackIssue({ code: 'unrelated', details: { callbackIssue: 'missing_state' } }), null);
  assert.equal(shopifyCallbackIssue(null), null);
});

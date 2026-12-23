import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createApp } from '../src/app.js';

const storeId = '123e4567-e89b-42d3-a456-426614174000';
const userId = '123e4567-e89b-42d3-a456-426614174001';
const root = `/api/stores/${storeId}/storefront-connector`;
async function fixture(t, { paid = true, owned = true, expired = false, revokeAfterRead = false } = {}) {
  const env = { APP_ORIGIN: 'https://connector.example.test', WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'true' };
  const originalEnv = structuredClone(env); let queries = 0;
  const forbidden = () => assert.fail('No provider request, payment, database write or subscription refresh is allowed');
  const row = { id: storeId, owner_id: userId, plan: 'standard', shop_domain: 'connector-fixture.myshopify.com',
    verification_expires_at: new Date(Date.now() + (expired ? -60000 : 60000)), paid_until: new Date(Date.now() + 60000) };
  const pool = { connect: forbidden, async query(sql, values) {
    queries++;
    // Public embed binding for the merchant's own saved app; read-only, never a secret.
    if (/FROM mulch_shopify_connections c/.test(sql)) return { rows: [{ client_id: 'FixturePublicId_1234567890', shop_domain: row.shop_domain }] };
    assert.match(sql, /SELECT s\.\*/); assert.match(sql, /WHERE s\.owner_id=\$1/);
    assert.match(sql, /s\.id=\$3/); assert.equal(values[0], userId);
    return { rows: owned && values[2] === storeId && !(revokeAfterRead && queries > 1) ? [row] : [] };
  } };
  const server = createApp({ pool, env,
    auth: { session: async req => req.headers['x-fixture-session'] === 'yes' ? { user: { id: userId }, csrfToken: 'fixture' } : null, handle: forbidden, verifyCsrf: async () => true },
    entitlements: { access: async () => ({ hasAccess: paid }), refresh: forbidden },
    shopify: {}, merchantOnboarding: {}, shopperReview: {}, shopperAuthority: {}, shopperProvider: {},
    shopperCheckout: { configured: false }, shopperOrders: {}, subscriberSetup: {},
    shopperCompletion: { start() {}, stop() {}, webhook: forbidden } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.after(() => assert.deepEqual(env, originalEnv));
  const send = (path = root, { authenticated = true, method = 'GET' } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method,
      headers: { ...(authenticated ? { 'x-fixture-session': 'yes' } : {}), origin: env.APP_ORIGIN, 'x-csrf-token': 'fixture' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }); req.on('error', reject); req.end();
  });
  return { send, queries: () => queries };
}

test('a paid Standard store owner receives a private exact-store ZIP even while live payments are disabled', async t => {
  const f = await fixture(t); const result = await f.send();
  assert.equal(result.status, 200); assert.equal(result.headers['content-type'], 'application/zip');
  assert.equal(result.headers['content-length'], String(result.body.length));
  assert.equal(result.headers['cache-control'], 'private, no-store'); assert.equal(result.headers['x-content-type-options'], 'nosniff');
  assert.equal(result.headers['content-disposition'], `attachment; filename="mulch-storefront-connector-${storeId}.zip"`);
  assert.equal(result.body.readUInt32LE(0), 0x04034b50); assert.match(result.body.toString(), new RegExp(storeId));
  assert.match(result.body.toString(), /https:\/\/connector\.example\.test/);
  // The merchant's own app embed travels with the ZIP, prepared for their public Client ID and shop.
  assert.match(result.body.toString(), /extensions\/mulch-checkout\/blocks\/mulch-checkout\.liquid/);
  assert.match(result.body.toString(), /\{% assign mulch_preset_ready = true %\}/);
  assert.match(result.body.toString(), /FixturePublicId_1234567890/);
  assert.match(result.body.toString(), /connector-fixture\.myshopify\.com/);
  assert.doesNotMatch(result.body.toString(), /__MULCH_/);
  assert.equal(f.queries(), 3);
});
test('anonymous, unpaid, foreign-store and expired-entitlement downloads are rejected', async t => {
  for (const [options, requestOptions, expected] of [[{}, { authenticated: false }, 401], [{ paid: false }, {}, 402], [{ owned: false }, {}, 404], [{ expired: true }, {}, 404]]) {
    const f = await fixture(t, options); const result = await f.send(root, requestOptions);
    assert.equal(result.status, expected); assert.equal(result.headers['content-type'], 'application/json; charset=utf-8');
    assert.doesNotMatch(result.body.toString(), /assets\/mulch-shopper-checkout|stack|WHOP_API_KEY/);
  }
});
test('query overrides, extra route segments, invalid UUIDs and mutations cannot generate a connector', async t => {
  const f = await fixture(t);
  for (const [path, options, expected] of [[root + '?appOrigin=https://foreign.example.test', {}, 400], [root + '?storeId=other', {}, 400],
    [root + '/publish', {}, 404], ['/api/stores/not-a-uuid/storefront-connector', {}, 404],
    [root, { method: 'POST' }, 404], [root, { method: 'PUT' }, 404], [root, { method: 'DELETE' }, 404]]) {
    const result = await f.send(path, options); assert.equal(result.status, expected, `${options.method || 'GET'} ${path}`);
    assert.equal(result.headers['content-type'], 'application/json; charset=utf-8');
  }
});
test('owned-store access is rechecked after preparing the ZIP, before sending its bytes', async t => {
  const f = await fixture(t, { revokeAfterRead: true }); const result = await f.send();
  assert.equal(result.status, 404); assert.equal(f.queries(), 3);
  assert.equal(result.headers['content-type'], 'application/json; charset=utf-8');
});

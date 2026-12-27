import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createApp } from '../src/app.js';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const userId = '123e4567-e89b-42d3-a456-426614174001';
const path = `/api/stores/${storeId}/shopper-checkout`;
async function fixture(t, { paid = true, owned = true } = {}) {
  const forbidden = () => assert.fail('Native calls, financial operations and database writes are forbidden');
  const env = { APP_ORIGIN: 'https://review-status.example.test', WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'true' };
  const original = structuredClone(env);
  const row = { id: storeId, owner_id: userId, name: 'Fixture store', country: 'US', plan: 'standard', shop_domain: 'review-status.myshopify.com', consent: true, verification_expires_at: new Date(Date.now() + 60000), paid_until: new Date(Date.now() + 60000) };
  const pool = { connect: forbidden, async query(sql, values) {
    if (sql === 'SELECT id FROM mulch_fee_stores WHERE id=$1') return { rows: [] };
    assert.match(sql, /SELECT s\.\*/); assert.match(sql, /WHERE s\.owner_id=\$1/); assert.equal(values[0], userId);
    return { rows: owned && values[2] === storeId ? [row] : [] };
  } };
  let statusReads = 0;
  const server = createApp({ pool, env,
    auth: { session: async req => req.headers['x-fixture-session'] === 'yes' ? { user: { id: userId } } : null, handle: forbidden, verifyCsrf: async () => true },
    entitlements: { access: async () => ({ hasAccess: paid }), refresh: forbidden },
    shopify: { status: async value => { assert.equal(value, row); return { connected: true }; } },
    merchantOnboarding: {}, shopperAuthority: {}, shopperProvider: {}, shopperOrders: {}, subscriberSetup: {},
    shopperReview: { current: async () => null, status: async value => { assert.equal(value, row); statusReads++; return { sourceImplemented: true, schemaReady: true, canApprove: false, review: null, storefrontUrl: env.APP_ORIGIN + '/checkout/store/' + storeId, message: 'Review does not activate payments.' }; } },
    shopperCheckout: { configured: false }, shopperCompletion: { start() {}, stop() {}, webhook: forbidden } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve))); t.after(() => assert.deepEqual(env, original));
  const send = (route = path, authenticated = true) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: route, headers: authenticated ? { 'x-fixture-session': 'yes' } : {} }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    }); req.on('error', reject); req.end();
  });
  return { send, reads: () => statusReads };
}
test('review endpoint exposes actual disabled checkout configuration separately from missing exact-store review', async t => {
  const f = await fixture(t); const result = await f.send();
  assert.equal(result.status, 200); assert.equal(result.body.schemaReady, true); assert.equal(result.body.reviewCurrent, false); assert.equal(result.body.paymentsEnabled, false);
  assert.equal(result.body.review, null); assert.equal(f.reads(), 1);
  assert.doesNotMatch(JSON.stringify(result.body), /WHOP_ENVIRONMENT|API_KEY|verification_expires|owner_id/);
});
test('anonymous, unpaid and foreign-store callers cannot read checkout setup status', async t => {
  for (const [options, authenticated, expected] of [[{}, false, 401], [{ paid: false }, true, 402], [{ owned: false }, true, 404]]) {
    const f = await fixture(t, options); const result = await f.send(path, authenticated);
    assert.equal(result.status, expected); assert.equal(f.reads(), 0);
  }
});
test('review query overrides are rejected before reading readiness', async t => {
  const f = await fixture(t); const result = await f.send(path + '?paymentsEnabled=true');
  assert.equal(result.status, 400); assert.equal(f.reads(), 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHmac } from 'node:crypto';
import { createShopperCompletion } from '../src/shopper-completion.js';

export const env = Object.freeze({ MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true',
  MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes', MULCH_TRANSACTION_FEES_ENABLED: 'yes', WHOP_ENVIRONMENT: 'production',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'true', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'true',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'true', BUYER_FEES_DISABLED_VERIFIED: 'true',
  MULCH_SHOPPER_WHOP_WEBHOOK_SECRET: 'ws_completion_synthetic_only', WHOP_WEBHOOK_SECRET: 'ws_billing_synthetic_only' });
export const envelope = overrides => ({ id: 'msg_CompletionFixture', type: 'payment.succeeded',
  api_version_date: '2026-11-23-3', account_id: 'biz_CompletionFixture', data: { id: 'pay_CompletionFixture' }, ...overrides });
export function request(body, { headers = {}, key = env.MULCH_SHOPPER_WHOP_WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000), id } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  id ??= typeof body === 'object' ? body.id : 'msg_CompletionFixture';
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64');
  const req = Readable.from([Buffer.from(raw)]);
  req.method = 'POST'; req.headers = { 'content-type': 'application/json', 'webhook-id': id,
    'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${signature}`, ...headers };
  return req;
}
const readyPool = () => ({
  query: async sql => ({ rows: sql.includes('to_regclass') ? [{ migrations: 'm', jobs: 'j', checkouts: 'c',
    orders: 'o', attempts: 'a', fees: 'f', stores: 's', accounts: 'n' }]
    : sql.includes('FROM mulch_shopper_completion_jobs') ? [] : [{ version: 6 }, { version: 7 }, { version: 8 }] }),
  connect: async () => assert.fail('Unexpected transaction for a rejected or unrelated event')
});

test('completion disabled or lacking a dedicated secret is closed with zero database/verifier/processor I/O', async () => {
  for (const change of [{ MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'false' }, { MULCH_SHOPPER_CHECKOUT_ENABLED: 'false' },
    { MULCH_TRANSACTION_FEES_ENABLED: 'false' }, { WHOP_ENVIRONMENT: 'sandbox' },
    ...['LIVE_PAYMENT_ACTIVATION_APPROVED', 'TAX_INCLUSIVE_SANDBOX_VERIFIED', 'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE',
      'BUYER_FEES_DISABLED_VERIFIED'].map(key => ({ [key]: 'false' })),
    { MULCH_SHOPPER_WHOP_WEBHOOK_SECRET: undefined }, { MULCH_SHOPPER_WHOP_WEBHOOK_SECRET: env.WHOP_WEBHOOK_SECRET }]) {
    const c = createShopperCompletion({ env: { ...env, ...change },
      pool: { query: () => assert.fail('Disabled DB I/O'), connect: () => assert.fail('Disabled connection') },
      processJob: () => assert.fail('Disabled processor'), verifyWebhook: () => assert.fail('Disabled verifier') });
    assert.equal(c.configured, false); assert.equal(await c.ready(), false); assert.equal(c.start(), false);
    assert.equal(await c.enqueueCheckout('11111111-1111-4111-8111-111111111111'), false);
    assert.equal(await c.drain(), 0);
    await assert.rejects(c.webhook(request(envelope())), e => e.status === 503);
    await c.stop();
  }
});

test('missing migration/readiness returns 503 and internal enqueue false without consuming the request', async () => {
  const c = createShopperCompletion({ env, pool: { ...readyPool(), query: async () => ({ rows: [{ jobs: null }] }) }, processJob: () => assert.fail('processor') });
  assert.equal(c.configured, true); assert.equal(await c.ready(), false);
  await assert.rejects(c.webhook(request(envelope())), e => e.status === 503);
  assert.equal(await c.enqueueCheckout('11111111-1111-4111-8111-111111111111'), false);
  await c.stop();
});

test('real SDK validates literal dedicated secret, exact raw bytes, headers and timestamp tolerance', async () => {
  const c = createShopperCompletion({ env, pool: readyPool(), processJob: () => assert.fail('processor') });
  const unrelated = envelope({ type: 'membership.activated' });
  assert.deepEqual(await c.webhook(request(unrelated)), { ignored: true });
  for (const options of [{ key: env.WHOP_WEBHOOK_SECRET }, { timestamp: Math.floor(Date.now() / 1000) - 601 },
    { timestamp: Math.floor(Date.now() / 1000) + 601 }, { headers: { 'webhook-signature': 'v1,not-a-valid-signature' } },
    { headers: { 'webhook-timestamp': undefined } }, { headers: { 'webhook-id': ['msg_A', 'msg_B'] } }])
    await assert.rejects(c.webhook(request(unrelated, options)), e => e.status === 401);
  const original = request(unrelated);
  const tampered = request(` ${JSON.stringify(unrelated)}`, { headers: { 'webhook-signature': original.headers['webhook-signature'] } });
  await assert.rejects(c.webhook(tampered), e => e.status === 401);
  const duplicateHeader = request(unrelated); duplicateHeader.rawHeaders = ['Webhook-Id', unrelated.id, 'webhook-id', unrelated.id];
  await assert.rejects(c.webhook(duplicateHeader), e => e.status === 401);
  await c.stop();
});

test('version pin, envelope/header identity, JSON shape and metadata reject before queue access', async () => {
  const c = createShopperCompletion({ env, pool: readyPool(), processJob: () => assert.fail('processor') });
  for (const value of [envelope({ api_version_date: '2025-01-01' }), envelope({ api_version_date: undefined }),
    envelope({ data: { id: 'pay_CompletionFixture', account_id: 'biz_Foreign' } }),
    envelope({ data: { id: 'pay_CompletionFixture', metadata: { mulch_attempt_id: 'not-uuid' } } })])
    await assert.rejects(c.webhook(request(value)), e => [400, 409].includes(e.status));
  await assert.rejects(c.webhook(request(envelope(), { id: 'msg_OtherHeader' })), e => e.status === 400);
  await assert.rejects(c.webhook(request('not JSON')), e => e.status === 401);
  const method = request(envelope()); method.method = 'GET';
  await assert.rejects(c.webhook(method), e => e.status === 405);
  await c.stop();
});

test('raw byte limit applies to streaming chunks and declared length without trusting JSON character count', async () => {
  let verified = 0;
  const c = createShopperCompletion({ env, pool: readyPool(), processJob: () => assert.fail('processor'),
    verifyWebhook: raw => { verified++; return JSON.parse(raw); } });
  for (const req of [request('x'.repeat(65537)), request(envelope(), { headers: { 'content-length': '65537' } }),
    request(JSON.stringify({ text: 'é'.repeat(33000) }))])
    await assert.rejects(c.webhook(req), e => e.status === 413);
  assert.equal(verified, 0);
  await assert.rejects(c.webhook(request(envelope(), { headers: { 'content-type': 'text/plain' } })), e => e.status === 415);
  const raw = JSON.stringify(envelope({ type: 'membership.activated' }));
  assert.deepEqual(await c.webhook(request(raw + ' '.repeat(65536 - Buffer.byteLength(raw)))), { ignored: true });
  assert.equal(verified, 1);
  await c.stop();
});

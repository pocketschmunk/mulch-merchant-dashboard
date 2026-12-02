import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { verifyCustomerWebhook } from '../src/sandbox-customer-checkout.js';
import { cartCheckoutMetadata, SANDBOX_CART_FLOW, SANDBOX_MERCHANT_CART_FLOW } from '../src/sandbox-cart-whop.js';
import { checkoutMetadata, SANDBOX_FLOW, SANDBOX_WHOP_VERSION } from '../src/sandbox-whop.js';
import { decimalMinor, feeFor, POLICY_VERSION } from '../../fee-service/src/policy.js';

// OFFLINE ONLY: synthetic ws_ secrets and local Readable request streams.
// No HTTP server/listener, database client, provider/browser or runtime env reads.
const ROOT = 'biz_ErfFBxmtTYn871';
const CHILD = 'biz_offlineMerchant123';
const PRODUCTION = 'biz_9mMz04b8KEJcd7';
const ROOT_SECRET = 'ws_offlineRootSigningSecret123456';
const CHILD_SECRET = 'ws_offlineChildSigningSecret654321';
const rootConfig = { configured: true, accountId: ROOT, webhookSecret: ROOT_SECRET };
const childConfig = { configured: true, accountId: ROOT, webhookSecret: CHILD_SECRET, childResourceEvents: true };
const merchantFlows = [SANDBOX_MERCHANT_CART_FLOW];
const now = new Date('2026-12-02T19:53:00.000Z').getTime();
const timestamp = String(Math.floor(now / 1000));
const webhookId = 'evt_offlineMerchant123';
const checkoutId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const storeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const paymentId = 'pay_offlineMerchant123';
const checkoutConfigurationId = 'ch_offlineMerchant123';
const digest = value => createHash('sha256').update(value).digest('hex');
const invalid = { code: 'sandbox_webhook_invalid' };

function merchantAttempt() {
  const quote = { ready: true, currencyCode: 'USD', subtotal: '16.00', shipping: '2.00', totalDiscounts: '2.00',
    tax: '1.49', total: '17.49', lines: [{ variantId: 'gid://shopify/ProductVariant/123', quantity: 2 }] };
  const calculated = feeFor({ lifetimeMinor: '0', grossMinor: decimalMinor(quote.total).toString() });
  const quote_hash = digest(JSON.stringify(quote));
  return { id: checkoutId, store_id: storeId, account_id: CHILD, payment_flow: 'merchant-v1', quote, quote_hash,
    fee: { checkout_id: checkoutId, store_id: storeId, account_id: CHILD, parent_account_id: ROOT, quote_hash,
      policy_version: POLICY_VERSION, lifetime_before_minor: '0', gross_minor: calculated.grossMinor,
      tax_minor: decimalMinor(quote.tax).toString(), fee_minor: calculated.feeMinor, basis_points: calculated.basisPoints } };
}
function envelope() {
  return { api_version: 'v1', api_version_date: '2026-11-25', type: 'payment.succeeded', account_id: CHILD,
    data: { id: paymentId, account_id: CHILD, checkout_configuration_id: checkoutConfigurationId,
      metadata: cartCheckoutMetadata(merchantAttempt()) } };
}
function rootEnvelope() {
  const body = envelope(); body.account_id = body.data.account_id = ROOT;
  body.data.metadata = checkoutMetadata({ id: checkoutId, store_id: storeId }); return body;
}
function delivery(body = envelope(), { secret = CHILD_SECRET, id = webhookId, time = timestamp, raw,
  chunks, headers = {} } = {}) {
  const bytes = raw === undefined ? Buffer.from(JSON.stringify(body)) : Buffer.from(raw);
  const signature = createHmac('sha256', secret).update(`${id}.${time}.`).update(bytes).digest('base64');
  const req = Readable.from(chunks || [bytes]);
  req.headers = { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': time,
    'webhook-signature': `v1,${signature}`, ...headers };
  req.rawHeaders = Object.entries(req.headers).flat(); return req;
}
const verifyChild = req => verifyCustomerWebhook(req, childConfig, now, merchantFlows);

test('exact merchant child event with the separate new secret returns signed account and checkout configuration for receiver binding', async () => {
  assert.notEqual(CHILD_SECRET, ROOT_SECRET);
  assert.equal(SANDBOX_WHOP_VERSION, '2026-11-25');
  const body = envelope();
  const event = await verifyChild(delivery(body));
  assert.deepEqual(event, { id: webhookId, paymentId, checkoutId, metadata: body.data.metadata,
    flow: SANDBOX_MERCHANT_CART_FLOW, accountId: CHILD, checkoutConfigurationId,
    hash: digest(JSON.stringify([body.type, CHILD, paymentId, checkoutId, checkoutConfigurationId, body.data.metadata])) });
  assert.equal(Object.hasOwn(event, 'ignored'), false);
});

test('default legacy verifier retains strict root, legacy return keys/hash and its original secret', async () => {
  const body = rootEnvelope();
  const event = await verifyCustomerWebhook(delivery(body, { secret: ROOT_SECRET }), rootConfig, now);
  assert.deepEqual(event, { id: webhookId, paymentId, checkoutId, metadata: body.data.metadata,
    hash: digest(JSON.stringify([body.type, ROOT, paymentId, checkoutId, checkoutConfigurationId, body.data.metadata])) });
  assert.equal(Object.hasOwn(event, 'accountId'), false);
  assert.equal(Object.hasOwn(event, 'checkoutConfigurationId'), false);
  assert.equal(Object.hasOwn(event, 'flow'), false);
  await assert.rejects(verifyCustomerWebhook(delivery(envelope(), { secret: ROOT_SECRET }), rootConfig, now), invalid);
  const rootMerchant = envelope(); rootMerchant.account_id = rootMerchant.data.account_id = ROOT;
  assert.deepEqual(await verifyCustomerWebhook(delivery(rootMerchant, { secret: ROOT_SECRET }), rootConfig, now), { ignored: true });
});

test('child acceptance requires both boolean opt-in and an exact singleton merchant-flow allowlist', async t => {
  const cases = [
    ['no opt-in', { ...childConfig, childResourceEvents: undefined }, merchantFlows],
    ['false opt-in', { ...childConfig, childResourceEvents: false }, merchantFlows],
    ['string opt-in', { ...childConfig, childResourceEvents: 'true' }, merchantFlows],
    ['default customer flow', childConfig, undefined],
    ['legacy cart flow', childConfig, [SANDBOX_CART_FLOW]],
    ['mixed flow list', childConfig, [SANDBOX_MERCHANT_CART_FLOW, SANDBOX_CART_FLOW]],
    ['duplicate merchant entries', childConfig, [SANDBOX_MERCHANT_CART_FLOW, SANDBOX_MERCHANT_CART_FLOW]],
    ['empty flow list', childConfig, []],
  ];
  for (const [name, config, flows] of cases) await t.test(name, async () => {
    await assert.rejects(verifyCustomerWebhook(delivery(), config, now, flows), invalid);
  });
});

test('new merchant endpoint rejects root, production and mismatched signed/data accounts', async t => {
  const changes = {
    root: body => { body.account_id = body.data.account_id = ROOT; },
    production: body => { body.account_id = body.data.account_id = PRODUCTION; },
    'missing signed account': body => { delete body.account_id; },
    'malformed signed account': body => { body.account_id = body.data.account_id = 'biz_child/foreign'; },
    'missing data account': body => { delete body.data.account_id; },
    'data root mismatch': body => { body.data.account_id = ROOT; },
    'foreign child mismatch': body => { body.data.account_id = 'biz_otherChild'; },
    'production data mismatch': body => { body.data.account_id = PRODUCTION; },
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async () => {
    const body = envelope(); change(body); await assert.rejects(verifyChild(delivery(body)), invalid);
  });
});

test('matching child accounts are preserved, not silently replaced by the configured root', async () => {
  const body = envelope(); body.account_id = body.data.account_id = 'biz_otherOfflineChild';
  assert.equal((await verifyChild(delivery(body))).accountId, body.account_id);
  // Parentage and exact durable checkout/fee metadata are receiver responsibilities.
  // The verifier must carry the signed identities through for those comparisons.
});

test('cross-flow child events are not accepted: legacy cart, fixed checkout and billing events remain ignored', async t => {
  for (const flow of [SANDBOX_CART_FLOW, SANDBOX_FLOW, 'mulch-merchant-billing-v1', 'mulch-sandbox-merchant-cart-v2',
    'mulch-sandbox-merchant-cart-v1 ', undefined]) await t.test(String(flow), async () => {
    const body = envelope(); body.data.metadata.mulch_flow = flow;
    assert.deepEqual(await verifyChild(delivery(body)), { ignored: true });
  });
});

test('legacy secret cannot sign child-resource merchant events and new child secret cannot sign legacy root events', async () => {
  await assert.rejects(verifyChild(delivery(envelope(), { secret: ROOT_SECRET })), invalid);
  await assert.rejects(verifyChild(delivery(envelope(), { secret: 'ws_offlineUnrelatedSecret123456' })), invalid);
  await assert.rejects(verifyCustomerWebhook(delivery(rootEnvelope(), { secret: CHILD_SECRET }), rootConfig, now), invalid);
  await assert.rejects(verifyChild(delivery(rootEnvelope(), { secret: CHILD_SECRET })), invalid);
});

test('merchant webhook rejects wrong API pin/version/event type, invalid payment ID and missing matching-flow data', async t => {
  const changes = {
    'wrong pin': body => { body.api_version_date = '2026-12-01'; }, 'missing pin': body => { delete body.api_version_date; },
    'wrong version': body => { body.api_version = 'v2'; }, 'wrong event type': body => { body.type = 'payment.pending'; },
    'root billing event type': body => { body.type = 'membership.activated'; }, 'invalid payment': body => { body.data.id = 'pay_bad/path'; },
    'missing payment': body => { delete body.data.id; }, 'nonstring payment': body => { body.data.id = {}; },
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async () => {
    const body = envelope(); change(body); await assert.rejects(verifyChild(delivery(body)), invalid);
  });
  const body = envelope(); body.data.metadata.mulch_checkout_id = 'not-a-uuid';
  await assert.rejects(verifyChild(delivery(body)), { code: 'not_found' });
});

test('merchant event cannot omit or malform its signed checkout configuration identity before receiver comparison', async t => {
  for (const [name, value] of Object.entries({ missing: undefined, null: null, 'empty ID': '', 'wrong type': 123,
    'wrong resource': paymentId, 'unsafe ID': 'ch_offline/path' })) await t.test(name, async () => {
    const body = envelope(); body.data.checkout_configuration_id = value;
    await assert.rejects(verifyChild(delivery(body)), invalid);
  });
});

test('merchant event hash binds child account, checkout configuration, payment and exact fee metadata', async () => {
  const original = await verifyChild(delivery());
  for (const change of [body => { body.account_id = body.data.account_id = 'biz_otherOfflineChild'; },
    body => { body.data.checkout_configuration_id = 'ch_otherOffline'; }, body => { body.data.id = 'pay_otherOffline'; },
    body => { body.data.metadata.mulch_fee_minor = '48'; }]) {
    const body = envelope(); change(body); const event = await verifyChild(delivery(body));
    assert.notEqual(event.hash, original.hash);
    assert.deepEqual(event.metadata, body.data.metadata, 'Exact signed metadata is passed to the durable receiver, not repaired');
  }
  assert.equal((await verifyChild(delivery(envelope(), { id: 'evt_retryDelivery' }))).hash, original.hash);
});

test('raw HMAC signature verifies chunked Unicode JSON, and raw-body, event-ID or timestamp tampering fails', async () => {
  const body = envelope(); body.data.note = 'offline café';
  const raw = Buffer.from(JSON.stringify(body)); const middle = Math.floor(raw.length / 2);
  const req = delivery(body, { raw, chunks: [raw.subarray(0, middle), raw.subarray(middle)] });
  assert.equal((await verifyChild(req)).paymentId, paymentId);
  const altered = Buffer.from(`${raw.toString()} `);
  await assert.rejects(verifyChild(delivery(body, { raw, chunks: [altered] })), invalid);
  for (const headers of [{ 'webhook-id': 'evt_tampered' }, { 'webhook-timestamp': String(Number(timestamp) - 1) },
    { 'webhook-signature': `v1,${Buffer.alloc(32).toString('base64')}` }]) {
    await assert.rejects(verifyChild(delivery(body, { headers })), invalid);
  }
});

test('signature rotation candidates are bounded; malformed, missing, unsupported and excessive signatures reject', async t => {
  const req = delivery(); req.headers['webhook-signature'] = `v1,${Buffer.alloc(32).toString('base64')} ${req.headers['webhook-signature']}`;
  assert.equal((await verifyChild(req)).accountId, CHILD);
  for (const [name, value] of Object.entries({ missing: undefined, empty: '', unsupported: 'v2,abc', malformed: 'v1,abc',
    array: ['v1,abc'], excessive: Array(6).fill(`v1,${Buffer.alloc(32).toString('base64')}`).join(' ') })) {
    await t.test(name, async () => { await assert.rejects(verifyChild(delivery(envelope(), { headers: { 'webhook-signature': value } })), invalid); });
  }
});

test('duplicate signed envelope headers and malformed content types are rejected', async t => {
  for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature', 'content-type']) await t.test(`duplicate ${name}`, async () => {
    const req = delivery(); req.rawHeaders.push(name.toUpperCase(), req.headers[name]);
    await assert.rejects(verifyChild(req), invalid);
  });
  for (const type of ['text/plain', 'application/jsonp', undefined, ['application/json']]) {
    await assert.rejects(verifyChild(delivery(envelope(), { headers: { 'content-type': type } })), invalid);
  }
  assert.equal((await verifyChild(delivery(envelope(), { headers: { 'content-type': 'application/json; charset=utf-8' } }))).accountId, CHILD);
});

test('timestamp freshness has exact five-minute boundaries and rejects stale, future or noncanonical values', async () => {
  for (const delta of [-300, 300]) {
    assert.equal((await verifyChild(delivery(envelope(), { time: String(Number(timestamp) + delta) }))).accountId, CHILD);
  }
  for (const time of [String(Number(timestamp) - 301), String(Number(timestamp) + 301), '1000000000',
    `0${timestamp}`, `${timestamp}.0`, 'not-a-time']) await assert.rejects(verifyChild(delivery(envelope(), { time })), invalid);
});

test('webhook body bounds apply before and while streaming, while exactly 256 KiB of signed JSON remains valid', async () => {
  const raw = Buffer.from(JSON.stringify(envelope()));
  const bounded = Buffer.concat([raw, Buffer.alloc(262144 - raw.length, 0x20)]);
  assert.equal((await verifyChild(delivery(envelope(), { raw: bounded, headers: { 'content-length': '262144' } }))).accountId, CHILD);
  await assert.rejects(verifyChild(delivery(envelope(), { headers: { 'content-length': '262145' } })), { code: 'body_too_large', status: 413 });
  const tooLarge = Buffer.concat([bounded, Buffer.from(' ')]);
  await assert.rejects(verifyChild(delivery(envelope(), { raw: tooLarge })), { code: 'body_too_large', status: 413 });
  await assert.rejects(verifyChild(delivery(envelope(), { raw: tooLarge,
    chunks: [bounded.subarray(0, 131072), bounded.subarray(131072), Buffer.from(' ')] })), { code: 'body_too_large', status: 413 });
  for (const length of ['-1', '1e6', 'not-a-length']) {
    await assert.rejects(verifyChild(delivery(envelope(), { headers: { 'content-length': length } })), { code: 'body_too_large' });
  }
});

test('validly signed malformed JSON or empty/non-envelope bodies reject without touching any receiver', async () => {
  for (const raw of ['', '{', 'null', '[]', '{}']) await assert.rejects(verifyChild(delivery(envelope(), { raw })), invalid);
  await assert.rejects(verifyCustomerWebhook(delivery(), { ...childConfig, configured: false }, now, merchantFlows),
    { code: 'sandbox_checkout_unconfigured', status: 503 });
});

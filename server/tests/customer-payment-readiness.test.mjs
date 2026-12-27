import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { WhopProvider } from '../../fee-service/src/whop.js';
import { NATIVE_PAYMENT_GATES } from '../../fee-service/src/payment-transport.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { createCustomerPaymentReadiness } from '../src/customer-payment-readiness.js';
import { createCustomerSubscriptions } from '../src/customer-subscriptions.js';
import { createCustomerRetention } from '../src/customer-retention.js';
import { createCustomerUpsells } from '../src/customer-upsells.js';

// Synthetic, inert controller composition; no ambient environment or HTTP calls.
const env = Object.freeze({ APP_ORIGIN: 'https://ordinary.example.test', PAYLOAD_ENCRYPTION_KEY: '6'.repeat(64),
  WHOP_ENVIRONMENT: 'production', WHOP_PLATFORM_ACCOUNT_ID: MERCHANT_WHOP_PARENT, WHOP_API_KEY: 'SYNTHETIC_PAYMENT_ONLY',
  MULCH_MERCHANT_WHOP_API_KEY: 'SYNTHETIC_ONBOARDING_ONLY', MULCH_BILLING_API_KEY: 'SYNTHETIC_BILLING_ONLY',
  MULCH_CUSTOMER_SUBSCRIPTIONS_ENABLED: 'yes', MULCH_CUSTOMER_UPSELLS_ENABLED: 'yes', MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes',
  MULCH_TRANSACTION_FEES_ENABLED: 'yes', MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'true', MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: 'yes' });
const forbidden = () => assert.fail('No financial, native, worker or store I/O is allowed in readiness');
function policy(overrides = {}) {
  return { schemaReady: async () => true, assertAllowed: forbidden, withPayment: forbidden, assertReserved: forbidden, ...overrides };
}
function fixture({ authorization = policy(), settings = env, repositoryPolicy = authorization } = {}) {
  const trace = [];
  const pool = { connect: forbidden, async query(sql) {
    trace.push(sql);
    if (sql.includes('to_regclass')) return { rows: [{ migrations: 'm', subscriptions: 's', cycles: 'c', checkouts: 'ch',
      attempts: 'a', fees: 'f', accounts: 'ac', completion: 'co', orders: 'o', quotes: 'q', agreements: 'ag', consumptions: 'c', installed: true }] };
    if (sql.includes('FROM mulch_schema_migrations')) return { rows: [6,7,8,9,21].map(version => ({ version })) };
    assert.fail(sql);
  } };
  const models = { fees: { paymentAuthorization: authorization, repository: { paymentAuthorization: repositoryPolicy } }, async storeRow() { return {}; } };
  const provider = new WhopProvider(settings, forbidden); provider.readProduct = forbidden;
  const authority = { withStore: forbidden, context: forbidden }, review = { current: forbidden, verify: forbidden };
  const shopperCheckout = { configured: true, create: forbidden, createWithOffer: forbidden, authorize: forbidden, pay: forbidden,
    get: forbidden, rateLimit: forbidden, schemaReady: async () => true };
  const subscriptions = createCustomerSubscriptions({ pool, env: settings, models, provider, authority, review, shopperCheckout,
    shopperOrders: { complete: forbidden }, customers: { authenticate: forbidden }, completion: { enqueueCheckout: forbidden },
    subscriptionProvider: { paymentProvider: provider, guard() {}, setupIntent: forbidden, member: forbidden, permissions: forbidden } });
  const retention = createCustomerRetention({ pool, env: settings, models, provider, authority, review, shopperCheckout });
  const upsells = createCustomerUpsells({ pool, env: settings, models, provider, shopperAuthority: authority, review, shopperCheckout,
    upsellsRepository: { ready: async () => true }, retentionProvider: { configured: false }, upsellsProvider: {} });
  assert.equal(trace.length, 0, 'All constructors must be inert');
  return { subscriptions, retention, upsells, trace, models, shopperCheckout };
}

test('scoped controller readiness requires the same complete installed policy and exact explicit flag', async () => {
  for (const authorization of [undefined, null, {}, ...['schemaReady','assertAllowed','withPayment','assertReserved'].map(name => ({ ...policy(), [name]: undefined }))]) {
    // Explicit undefined must not select the fixture default.
    const f = fixture({ authorization: authorization ?? null });
    assert.equal(f.subscriptions.configured, false); assert.equal(await f.subscriptions.ready(), false);
    assert.equal(f.retention.configured, false); assert.equal(await f.retention.ready(), false);
    assert.equal(f.upsells.configured, false); assert.equal((await f.upsells.status({})).schemaReady, false);
    assert.equal(f.trace.length, 0);
  }
  const f = fixture({ repositoryPolicy: policy() });
  assert.equal(f.subscriptions.configured, false); assert.equal(f.retention.configured, false); assert.equal(f.upsells.configured, false);
  for (const flag of [undefined, 'true', 'YES', 'no']) {
    const helper = createCustomerPaymentReadiness({ env: { ...env, MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: flag }, models: f.models });
    assert.equal(helper.configured, false); assert.equal(await helper.ready(), false);
  }
});

test('scoped readiness is not approval to charge, and missing/throwing/nonboolean policy schemas fail closed', async () => {
  for (const result of [false, undefined, 1, 'true', new Error('Unavailable schema')]) {
    let calls = 0;
    const f = fixture({ authorization: policy({ async schemaReady() { calls++; if (result instanceof Error) throw result; return result; } }) });
    assert.equal(f.subscriptions.configured, true); assert.equal(await f.subscriptions.ready(), false);
    assert.equal(f.retention.configured, true); assert.equal(await f.retention.ready(), false);
    assert.equal(f.upsells.configured, true); assert.equal((await f.upsells.status({})).schemaReady, false);
    assert.equal(calls, 3); assert.equal(f.trace.length, 0);
  }
  const f = fixture();
  assert.equal(await f.subscriptions.ready(), true); assert.equal(await f.retention.ready(), true);
  assert.equal((await f.upsells.status({})).postPurchase.configured, true);
  assert.equal((await f.upsells.status({})).externallyVerified, false);
  // assertAllowed/withPayment are forbidden above: ready never calls them.
});

test('independent global-disable, credentials, feature, production and encrypted payload gates remain closed', async () => {
  for (const change of [{ LIVE_PAYMENT_ACTIVATION_APPROVED: 'false' }, { WHOP_ENVIRONMENT: 'sandbox' },
    { WHOP_API_KEY: env.MULCH_BILLING_API_KEY }, { WHOP_API_KEY: env.MULCH_MERCHANT_WHOP_API_KEY },
    { PAYLOAD_ENCRYPTION_KEY: '0'.repeat(64) }, { MULCH_TRANSACTION_FEES_ENABLED: 'no' },
    { MULCH_SHOPPER_CHECKOUT_ENABLED: 'no' }, { MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'false' }]) {
    const f = fixture({ settings: { ...env, ...change } });
    assert.equal(f.subscriptions.configured, false); assert.equal(await f.subscriptions.ready(), false);
    assert.equal(await f.retention.ready(), false);
    if (change.LIVE_PAYMENT_ACTIVATION_APPROVED) assert.equal(f.upsells.configured, false);
  }
});

test('full native-approved path retains existing policy-optional readiness without schema probing', async () => {
  const native = { ...env, ...Object.fromEntries(NATIVE_PAYMENT_GATES.map(key => [key, 'true'])) };
  const f = fixture({ settings: native, authorization: null });
  assert.equal(f.subscriptions.configured, true); assert.equal(await f.subscriptions.ready(), true);
  assert.equal(f.retention.configured, true); assert.equal(await f.retention.ready(), true);
  assert.equal((await f.upsells.status({})).postPurchase.configured, true);
});

test('historical scoped proof forwards only exact immutable original binding to assertReserved', async () => {
  const row = { store_id: randomUUID(), owner_id: randomUUID(), shop_id: 'gid://shopify/Shop/1', parent_account_id: MERCHANT_WHOP_PARENT,
    account_id: 'biz_Ordinary', product_id: 'prod_Ordinary', review_id: randomUUID() };
  const attempt = { id: randomUUID(), gross_minor: '200' }, snapshot = { binding: { shopDomain: 'ordinary.myshopify.com' },
    review: { shipping_resource_id: randomUUID(), shipping_version: 1 } };
  let calls = 0;
  const authorization = policy({ async assertReserved(input) { calls++; assert.deepEqual(input, {
    storeId: row.store_id, ownerId: row.owner_id, shopId: row.shop_id, parentAccountId: MERCHANT_WHOP_PARENT,
    accountId: row.account_id, productId: row.product_id, reviewId: row.review_id, attemptId: attempt.id,
    grossMinor: '200', shopDomain: snapshot.binding.shopDomain, shippingResourceId: snapshot.review.shipping_resource_id,
    shippingVersion: 1, mode: 'verification', operation: 'retention' }); } });
  const helper = createCustomerPaymentReadiness({ env, models: { fees: { paymentAuthorization: authorization, repository: { paymentAuthorization: authorization } } } });
  await helper.assertReserved(row, attempt, snapshot, 'retention'); assert.equal(calls, 1);
  authorization.assertReserved = async () => { throw Object.assign(new Error('Reservation absent'), { code: 'payment_authorization_attempt_conflict' }); };
  await assert.rejects(helper.assertReserved(row, attempt, snapshot, 'retention'), { code: 'payment_authorization_attempt_conflict' });
});

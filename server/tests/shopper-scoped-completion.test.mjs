import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Vault } from '../../fee-service/src/vault.js';
import { createShopperCompletion } from '../src/shopper-completion.js';
import { createShopperOrderWriteback } from '../src/shopper-orders.js';
import { snapshotMac, openOrderSnapshot, buildShopperOrderPayload, verifyCapturedCheckout } from '../src/shopper-order-contract.js';

const parent = 'biz_9mMz04b8KEJcd7';
const gates = ['LIVE_PAYMENT_ACTIVATION_APPROVED', 'TAX_INCLUSIVE_SANDBOX_VERIFIED',
  'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE', 'BUYER_FEES_DISABLED_VERIFIED'];
const env = Object.freeze({ MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true', MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes',
  MULCH_TRANSACTION_FEES_ENABLED: 'yes', WHOP_ENVIRONMENT: 'production', WHOP_PLATFORM_ACCOUNT_ID: parent,
  WHOP_API_KEY: 'SYNTHETIC_SHOPPER_ONLY', MULCH_MERCHANT_WHOP_API_KEY: 'SYNTHETIC_MERCHANT_ONLY',
  MULCH_BILLING_API_KEY: 'SYNTHETIC_BILLING_ONLY', PAYLOAD_ENCRYPTION_KEY: '4'.repeat(64),
  MULCH_SHOPPER_WHOP_WEBHOOK_SECRET: 'ws_scoped_synthetic_only', WHOP_WEBHOOK_SECRET: 'ws_billing_synthetic_only',
  MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: 'yes' });
const policyShape = overrides => ({ schemaReady: async () => true,
  assertReserved: async () => assert.fail('Unexpected reservation proof'),
  assertAllowed: () => assert.fail('Completion must not authorize a new charge'),
  withPayment: () => assert.fail('Completion must not invoke financial work'), ...overrides });
const inertPool = () => ({ query: () => assert.fail('Disabled DB I/O'), connect: () => assert.fail('Disabled DB connection') });
const nativeForbidden = () => ({ withPaidOrderOwnership: () => assert.fail('No Shopify native access') });
const request = event => {
  const req = Readable.from([Buffer.from(JSON.stringify(event))]);
  req.method = 'POST'; req.headers = { 'content-type': 'application/json', 'webhook-id': event.id,
    'webhook-timestamp': String(Math.floor(Date.now() / 1000)), 'webhook-signature': 'v1,injected-synthetic-verifier' };
  return req;
};
function completionFixture() {
  const checkout = randomUUID(), store = randomUUID(), owner = randomUUID(), attempt = randomUUID(), review = randomUUID();
  const account = 'biz_ScopedFixture', product = 'prod_ScopedFixture', payment = 'pay_ScopedFixture';
  const shopId = 'gid://shopify/Shop/1', domain = 'scoped-fixture.myshopify.com', hash = 'c'.repeat(64);
  const row = { checkout_id: checkout, store_id: store, owner_id: owner, review_id: review,
    provider: 'whop', environment: 'production', parent_account_id: parent, account_id: account, product_id: product,
    api_date: '2026-11-23-3', payload_version: 1, shop_id: shopId, command_hash: hash, gross_minor: '200', tax_minor: '0',
    attempt_id: attempt, command_key: `mulch-checkout-${checkout}`, order_reference: `mulch-checkout:${checkout}`,
    request_hash: hash, payment_id: payment, payment_status: 'succeeded', first_submit_at: new Date(), attempt_gross: '200', attempt_tax: '0',
    fee_store_id: store, merchant_id: owner, fee_account: account, fee_product: product, fee_shop: domain,
    store_owner: owner, store_shop: domain, native_owner: owner, native_parent: parent, external_id: `mulch-store:${store}`,
    native_account: account, native_shop_id: shopId, native_shop: domain, native_state: 'bound' };
  const expected = { storeId: store, attemptId: attempt, grossMinor: '200', ownerId: owner, shopId, shopDomain: domain,
    parentAccountId: parent, accountId: account, productId: product, reviewId: review };
  const event = { id: 'msg_ScopedFixture', type: 'payment.succeeded', api_version_date: '2026-11-23-3', account_id: account,
    data: { id: payment, metadata: { mulch_attempt_id: attempt, mulch_store_id: store } } };
  return { row, expected, event, checkout };
}
function completionPool(f) {
  const trace = [], inserts = [], state = { transaction: false };
  const client = { release() { trace.push('release'); }, async query(sql, values) {
    if (sql === 'BEGIN') { state.transaction = true; trace.push('BEGIN'); return { rows: [] }; }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { state.transaction = false; trace.push(sql); return { rows: [] }; }
    if (sql.startsWith('SET LOCAL')) return { rows: [] };
    if (sql.includes('FROM mulch_fee_attempts a JOIN mulch_shopper_checkouts')) { trace.push('resolve'); return { rows: [f.row] }; }
    if (sql.includes('INSERT INTO mulch_shopper_completion_jobs')) { trace.push('enqueue'); inserts.push(values); return { rows: [{ id: randomUUID(), duplicate: false }] }; }
    if (sql.includes('FROM mulch_shopper_completion_jobs')) return { rows: [] };
    assert.fail(`Unexpected transaction SQL: ${sql}`);
  } };
  const pool = { async query(sql) {
    if (sql.includes('to_regclass')) return { rows: [{ migrations: 'm', jobs: 'j', checkouts: 'c', orders: 'o', attempts: 'a', fees: 'f', stores: 's', accounts: 'n' }] };
    if (sql.includes('SELECT version')) return { rows: [{ version: 6 }, { version: 7 }, { version: 8 }] };
    assert.fail(`Unexpected pool SQL: ${sql}`);
  }, async connect() { trace.push('connect'); return client; } };
  return { pool, client, trace, inserts, state };
}

// No imports from .test.mjs files: these small fake pools cannot start real providers or duplicate suites.
test('scoped composition requires exact yes plus both real-shaped policy functions; otherwise zero I/O', async () => {
  const invalidPolicies = [undefined, null, {}, { assertReserved() {} }, { schemaReady() {} },
    { assertReserved: true, schemaReady() {} }, { assertReserved() {}, schemaReady: true }];
  const combinations = invalidPolicies.map(paymentAuthorization => ({ paymentAuthorization, settings: env }));
  for (const flag of [undefined, 'true', true, 'YES', ' yes', 'yes ', 'no', ''])
    combinations.push({ paymentAuthorization: policyShape({ schemaReady: () => assert.fail('Wrong flag policy I/O') }),
      settings: { ...env, MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: flag } });
  for (const { paymentAuthorization, settings } of combinations) {
    const completion = createShopperCompletion({ pool: inertPool(), env: settings, paymentAuthorization,
      processJob: () => assert.fail('Disabled processor'), verifyWebhook: () => assert.fail('Disabled verifier') });
    assert.equal(completion.configured, false); assert.equal(await completion.ready(), false); assert.equal(completion.start(), false);
    assert.equal(await completion.enqueueCheckout(randomUUID()), false); assert.equal(await completion.drain(), 0);
    await assert.rejects(completion.webhook(request(completionFixture().event)), error => error.status === 503);
    await completion.stop();
    const orders = createShopperOrderWriteback({ pool: inertPool(), env: settings, shopify: nativeForbidden(),
      models: { fees: { paymentAuthorization } } });
    assert.equal(await orders.ready(), false); assert.equal((await orders.complete(randomUUID())).issue, 'writes_disabled');
  }
});

test('scoped mode does not bypass the independent production, fee, checkout or paid-write switches', async () => {
  for (const change of [{ MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'false' }, { MULCH_TRANSACTION_FEES_ENABLED: 'no' },
    { WHOP_ENVIRONMENT: 'sandbox' }]) {
    const paymentAuthorization = policyShape({ schemaReady: () => assert.fail('Disabled policy I/O') });
    const completion = createShopperCompletion({ pool: inertPool(), env: { ...env, ...change }, paymentAuthorization,
      processJob: () => assert.fail('Disabled processor') });
    assert.equal(completion.configured, false); assert.equal(await completion.ready(), false); await completion.stop();
    const orders = createShopperOrderWriteback({ pool: inertPool(), env: { ...env, ...change }, shopify: nativeForbidden(),
      models: { fees: { paymentAuthorization } } });
    assert.equal(await orders.ready(), false); assert.equal((await orders.complete(randomUUID())).issue, 'writes_disabled');
  }
  const completion = createShopperCompletion({ pool: inertPool(), env: { ...env, MULCH_SHOPPER_CHECKOUT_ENABLED: 'no' },
    paymentAuthorization: policyShape(), processJob() {} });
  assert.equal(completion.configured, false); assert.equal(await completion.ready(), false); await completion.stop();
});

test('both scoped ready methods require authorization schema readiness, and completion stays inert when it is absent', async () => {
  for (const schemaReady of [async () => false, async () => { throw new Error('synthetic unavailable schema'); }]) {
    const f = completionFixture(), fixture = completionPool(f); let checked = 0;
    const paymentAuthorization = policyShape({ schemaReady: async () => { checked++; return schemaReady(); } });
    const completion = createShopperCompletion({ pool: fixture.pool, env, paymentAuthorization, processJob() {} });
    assert.equal(completion.configured, true); assert.equal(await completion.ready(), false);
    assert.equal(await completion.enqueueCheckout(f.checkout), false);
    await assert.rejects(completion.webhook(request(f.event)), error => error.status === 503);
    assert.equal(fixture.inserts.length, 0); assert.equal(fixture.trace.includes('connect'), false); await completion.stop();
    const orders = createShopperOrderWriteback({ pool: orderPool(orderFixture()).pool, env, shopify: nativeForbidden(), models: { fees: { paymentAuthorization } } });
    assert.equal(await orders.ready(), false); assert.notEqual((await orders.complete(randomUUID())).state, 'recorded');
    assert.ok(checked > 0);
  }
});

test('completion resolves exact original binding on its transaction client before enqueue, without new-charge APIs', async () => {
  for (const source of ['webhook', 'internal']) {
    const f = completionFixture(), fixture = completionPool(f); let calls = 0;
    const paymentAuthorization = policyShape({ assertReserved: async (value, client) => {
      calls++; assert.equal(client, fixture.client); assert.equal(fixture.state.transaction, true);
      assert.deepEqual(value, f.expected); assert.equal(fixture.inserts.length, 0); fixture.trace.push('assertReserved');
    } });
    const completion = createShopperCompletion({ pool: fixture.pool, env, paymentAuthorization,
      processJob: () => assert.fail('Receipt test must not run processor'), verifyWebhook: JSON.parse });
    await completion.stop(); // Prevent asynchronous recovery; receipt resolution itself remains callable.
    assert.equal(await completion.ready(), true);
    if (source === 'webhook') assert.deepEqual(await completion.webhook(request(f.event)), { queued: true, duplicate: false });
    else assert.equal(await completion.enqueueCheckout(f.checkout), true);
    assert.equal(calls, 1); assert.equal(fixture.inserts.length, 1);
    assert.ok(fixture.trace.indexOf('resolve') < fixture.trace.indexOf('assertReserved'));
    assert.ok(fixture.trace.indexOf('assertReserved') < fixture.trace.indexOf('enqueue'));
    assert.ok(fixture.trace.indexOf('enqueue') < fixture.trace.indexOf('COMMIT'));
  }
});

test('completion reservation denial rolls back without queue or processor I/O', async () => {
  for (const reason of ['absent', 'attempt_conflict', 'binding_changed', 'operation_not_approved', 'schema_unavailable']) {
    for (const source of ['webhook', 'internal']) {
      const f = completionFixture(), fixture = completionPool(f);
      const paymentAuthorization = policyShape({ assertReserved: async (value, client) => {
        assert.equal(client, fixture.client); assert.deepEqual(value, f.expected);
        const error = new Error('SYNTHETIC_PRIVATE_PROOF_FAILURE'); error.code = `payment_authorization_${reason}`; throw error;
      } });
      const completion = createShopperCompletion({ pool: fixture.pool, env, paymentAuthorization,
        processJob: () => assert.fail('Denied proof must not process'), verifyWebhook: JSON.parse });
      await completion.stop();
      if (source === 'webhook') await assert.rejects(completion.webhook(request(f.event)), error => error.status === 409 && !error.message.includes('PRIVATE'));
      else assert.equal(await completion.enqueueCheckout(f.checkout), false);
      assert.equal(fixture.inserts.length, 0); assert.ok(fixture.trace.includes('ROLLBACK')); assert.equal(fixture.state.transaction, false);
    }
  }
});

function orderFixture(operation = 'one_time') {
  const id = randomUUID(), store = randomUUID(), owner = randomUUID(), reviewId = randomUUID(), shipping = randomUUID();
  const binding = { storeId: store, ownerId: owner, shopId: 'gid://shopify/Shop/1', shopDomain: 'scoped-fixture.myshopify.com',
    accountId: 'biz_ScopedFixture', parentAccountId: parent };
  const address = { country: 'US', state: 'CA', postal_code: '94105', city: 'Synthetic City', line1: 'Synthetic Street' };
  const input = { requestId: randomUUID(), items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }],
    billing: { email: 'synthetic-buyer@example.test', name: 'Synthetic Buyer', address }, shippingAddress: { ...address } };
  const review = { id: reviewId, store_id: store, owner_id: owner, shop_domain: binding.shopDomain, shop_id: binding.shopId,
    account_id: binding.accountId, product_id: 'prod_ScopedFixture', tax_mode: 'inclusive', allowed_variants: [input.items[0].variantId],
    shipping_resource_id: shipping, shipping_version: 1, enabled: false, expires_at: '2020-01-01T00:00:00.000Z' };
  const catalog = { shop: { id: binding.shopId, domain: binding.shopDomain, currency: 'USD', taxesIncluded: true, taxShipping: true },
    items: structuredClone(input.items), variants: [{ id: input.items[0].variantId, productId: 'gid://shopify/Product/1', title: 'Synthetic product', priceMinor: '200' }] };
  const config = { paymentOperation: operation, shipping: { id: shipping, version: 1, status: 'configured',
    config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '0', freeOverMinor: '0' }] } } };
  const cart = { id, storeId: store, ownerId: owner, shopId: binding.shopId, shopDomain: binding.shopDomain,
    accountId: binding.accountId, parentAccountId: parent, productId: review.product_id, reviewId, currency: 'usd',
    priceMinor: '200', grossMinor: '200', taxMinor: '0', overrideTaxType: 'inclusive',
    billingAddress: address, shippingAddress: input.shippingAddress, expiresAt: '2020-01-01T00:00:00.000Z' };
  const snapshot = { binding, input, review, catalog, config, cart };
  const row = { id, store_id: store, owner_id: owner, provider: 'whop', environment: 'production', parent_account_id: parent,
    account_id: binding.accountId, product_id: review.product_id, api_date: '2026-11-23-3', payload_version: 1,
    shop_id: binding.shopId, review_id: reviewId, price_minor: '200', gross_minor: '200', tax_minor: '0', tax_mode: 'inclusive',
    command_hash: 'c'.repeat(64), expires_at: cart.expiresAt };
  for (const [domain, value] of Object.entries({ binding, review, catalog, config }))
    row[domain === 'catalog' ? 'cart_hash' : `${domain}_hash`] = snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, domain, value);
  row.snapshot_ciphertext = new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(snapshot, `mulch-shopper-snapshot:${id}`);
  const attempt = { id: randomUUID(), store_id: store, command_key: `mulch-checkout-${id}`, order_reference: `mulch-checkout:${id}`,
    request_hash: row.command_hash, payment_id: 'pay_ScopedFixture', quote_id: 'pq_ScopedFixture', status: 'succeeded', issue: null,
    gross_minor: '200', tax_minor: '0', refunded_minor: '0', counted_at: new Date(Date.now() - 1000).toISOString() };
  const ledgerStore = { id: store, merchant_id: owner, shop_domain: binding.shopDomain, account_id: binding.accountId, product_id: review.product_id };
  const expected = { storeId: store, attemptId: attempt.id, grossMinor: '200', operation, ownerId: owner, shopId: binding.shopId,
    shopDomain: binding.shopDomain, parentAccountId: parent, accountId: binding.accountId, productId: review.product_id, reviewId,
    shippingResourceId: shipping, shippingVersion: 1 };
  return { row, attempt, ledgerStore, snapshot, binding, expected };
}
function orderPool(f) {
  const trace = []; let record;
  const client = { release() { trace.push('release'); }, async query(sql, values) {
    if (sql.includes('pg_try_advisory_lock')) { trace.push('lock'); return { rows: [{ locked: true }] }; }
    if (sql.includes('pg_advisory_unlock')) { trace.push('unlock'); return { rows: [] }; }
    if (sql.startsWith('SELECT * FROM mulch_shopper_orders')) return { rows: record ? [record] : [] };
    if (sql.startsWith('SELECT * FROM mulch_shopper_checkouts')) { trace.push('checkout'); return { rows: [f.row] }; }
    if (sql.startsWith('SELECT * FROM mulch_fee_attempts')) { trace.push('capture'); return { rows: [f.attempt] }; }
    if (sql.startsWith('SELECT * FROM mulch_fee_stores')) return { rows: [f.ledgerStore] };
    if (sql.startsWith('INSERT INTO mulch_shopper_orders')) {
      trace.push('journal'); const keys = ['checkout_id', 'attempt_id', 'payment_id', 'store_id', 'owner_id', 'shop_domain', 'shop_id', 'account_id', 'checkout_tag', 'payload_hash'];
      record = { ...Object.fromEntries(keys.map((key, index) => [key, values[index]])), state: 'pending', issue: null, write_started_at: null };
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE mulch_shopper_orders')) {
      if (sql.includes("state='recorded'")) { trace.push('recorded'); Object.assign(record, { state: 'recorded', issue: null, shopify_order_id: values[1], shopify_order_name: values[2] }); }
      else Object.assign(record, { state: values[1], issue: values[2] });
      return { rows: record ? [record] : [] };
    }
    assert.fail(`Unexpected locked SQL: ${sql}`);
  } };
  const pool = { async query(sql) {
    if (sql.includes('to_regclass')) return { rows: [{ migrations: 'm', orders: 'o', checkouts: 'c', attempts: 'a', stores: 's' }] };
    if (sql.includes('SELECT version')) return { rows: [{ version: 7 }] };
    assert.fail(`Unexpected pool SQL: ${sql}`);
  }, async connect() { return client; } };
  return { pool, client, trace, record: () => record };
}
function originalNativeOrder(payload) {
  const p = payload.order, money = amount => ({ shopMoney: { amount, currencyCode: 'USD' } });
  const address = ({ countryCode, ...rest }) => ({ ...rest, countryCodeV2: countryCode });
  return { id: 'gid://shopify/Order/1', name: '#1001', sourceIdentifier: p.sourceIdentifier, tags: p.tags, customAttributes: p.customAttributes,
    test: false, cancelledAt: null, displayFinancialStatus: 'PAID', taxesIncluded: p.taxesIncluded, currencyCode: 'USD', email: p.email,
    billingAddress: address(p.billingAddress), shippingAddress: address(p.shippingAddress),
    totalPriceSet: money('2.00'), currentTotalPriceSet: money('2.00'), totalTaxSet: money('0.00'), currentTotalTaxSet: money('0.00'),
    totalDiscountsSet: money('0.00'), totalOutstandingSet: money('0.00'), totalReceivedSet: money('2.00'), totalRefundedSet: money('0.00'),
    lineItems: { pageInfo: { hasNextPage: false }, nodes: p.lineItems.map(line => ({ variant: { id: line.variantId }, quantity: line.quantity,
      currentQuantity: line.quantity, requiresShipping: true, taxable: true, originalUnitPriceSet: line.priceSet })) },
    shippingLines: { pageInfo: { hasNextPage: false }, nodes: p.shippingLines.map(line => ({ code: line.code, originalPriceSet: line.priceSet })) },
    transactionsCount: { count: 1, precision: 'EXACT' }, transactions: [{ id: 'gid://shopify/OrderTransaction/1', ...p.transactions[0] }] };
}

test('scoped original-order recovery proves frozen operation and every binding on the locked client before native access', async () => {
  for (const operation of ['one_time', 'subscription', 'upsell', 'retention']) {
    const f = orderFixture(operation), fixture = orderPool(f); let proofs = 0, owners = 0, reads = 0;
    const before = structuredClone(f.attempt);
    const payload = buildShopperOrderPayload(f.row, f.attempt, openOrderSnapshot(f.row, env.PAYLOAD_ENCRYPTION_KEY));
    const paymentAuthorization = policyShape({ assertReserved: async (value, client) => {
      proofs++; assert.equal(client, fixture.client); assert.deepEqual(value, f.expected);
      assert.ok(fixture.trace.includes('lock')); assert.ok(fixture.trace.includes('capture')); fixture.trace.push('assertReserved');
    } });
    const shopify = { async withPaidOrderOwnership(binding, work) {
      owners++; assert.ok(proofs > 0); fixture.trace.push('native'); assert.equal(binding.attemptId, f.attempt.id);
      return work({ shop: f.binding.shopDomain, shopId: f.binding.shopId, deadline: Date.now() + 60000,
        createOrder: () => assert.fail('Existing original order must be recovered without another POST'),
        read: async () => { reads++; return { shop: { id: f.binding.shopId, myshopifyDomain: f.binding.shopDomain, plan: { partnerDevelopment: false } },
          orders: { pageInfo: { hasNextPage: false }, nodes: [originalNativeOrder(payload)] } }; } });
    } };
    const orders = createShopperOrderWriteback({ pool: fixture.pool, env, models: { fees: { paymentAuthorization } }, shopify });
    assert.equal(await orders.ready(), true);
    assert.equal((await orders.complete(f.row.id)).state, 'recorded'); assert.equal(owners, 1); assert.equal(reads, 1); assert.ok(proofs >= 2);
    assert.ok(fixture.trace.indexOf('assertReserved') < fixture.trace.indexOf('native')); assert.deepEqual(f.attempt, before);
    assert.equal(fixture.record().attempt_id, f.attempt.id); assert.equal(fixture.record().payment_id, f.attempt.payment_id);
  }
});

test('scoped order proof denial happens before Shopify ownership, native lookup, journal or payment mutation', async () => {
  for (const reason of ['absent', 'attempt_conflict', 'binding_changed', 'operation_not_approved', 'schema_unavailable']) {
    const f = orderFixture(), fixture = orderPool(f), before = structuredClone(f.attempt); let proofs = 0;
    const paymentAuthorization = policyShape({ assertReserved: async (value, client) => {
      proofs++; assert.equal(client, fixture.client); assert.deepEqual(value, f.expected);
      const error = new Error('SYNTHETIC_PRIVATE_PROOF_FAILURE'); error.code = `payment_authorization_${reason}`; throw error;
    } });
    const orders = createShopperOrderWriteback({ pool: fixture.pool, env, models: { fees: { paymentAuthorization } }, shopify: nativeForbidden() });
    const result = await orders.complete(f.row.id);
    assert.notEqual(result.state, 'recorded'); assert.equal(result.issue, 'identity_mismatch'); assert.equal(proofs, 1);
    assert.equal(fixture.record(), undefined); assert.deepEqual(f.attempt, before); assert.ok(fixture.trace.includes('unlock'));
  }
});

test('scoped order requires counted capture and authentic frozen snapshot before reservation proof or native access', async () => {
  for (const patch of [f => { f.attempt.counted_at = null; }, f => { f.attempt.refunded_minor = '1'; },
    f => { f.attempt.gross_minor = '201'; }, f => { f.row.config_hash = '0'.repeat(64); },
    f => { f.row.snapshot_ciphertext = 'not-an-authentic-snapshot'; }]) {
    const f = orderFixture(); patch(f); const fixture = orderPool(f);
    const orders = createShopperOrderWriteback({ pool: fixture.pool, env, models: { fees: { paymentAuthorization: policyShape() } }, shopify: nativeForbidden() });
    assert.notEqual((await orders.complete(f.row.id)).state, 'recorded'); assert.equal(fixture.record(), undefined);
  }
});

test('legacy all-native-attestations flow is unchanged and does not require or call scoped authorization', async () => {
  for (const flag of ['yes', 'no']) {
  const legacy = { ...env, MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: flag, ...Object.fromEntries(gates.map(key => [key, 'true'])) };
  const paymentAuthorization = policyShape({ schemaReady: () => assert.fail('Legacy does not depend on scoped policy') });
  const f = completionFixture(), fixture = completionPool(f);
  const completion = createShopperCompletion({ pool: fixture.pool, env: legacy, paymentAuthorization,
    processJob: () => assert.fail('Receipt-only test'), verifyWebhook: JSON.parse });
  await completion.stop(); assert.equal(completion.configured, true); assert.equal(await completion.ready(), true);
  assert.deepEqual(await completion.webhook(request(f.event)), { queued: true, duplicate: false }); assert.equal(fixture.inserts.length, 1);
  const original = orderFixture(), locked = orderPool(original);
  const payload = buildShopperOrderPayload(original.row, original.attempt, openOrderSnapshot(original.row, env.PAYLOAD_ENCRYPTION_KEY));
  assert.equal(verifyCapturedCheckout(original.row, original.attempt, original.ledgerStore).attemptId, original.attempt.id);
  const orders = createShopperOrderWriteback({ pool: locked.pool, env: legacy, models: { fees: { paymentAuthorization } }, shopify: {
    async withPaidOrderOwnership(binding, work) {
      return work({ shop: binding.shopDomain, shopId: binding.shopId, deadline: Date.now() + 60000,
        createOrder: () => assert.fail('Existing original order needs no POST'), read: async () => ({
          shop: { id: binding.shopId, myshopifyDomain: binding.shopDomain, plan: { partnerDevelopment: false } },
          orders: { pageInfo: { hasNextPage: false }, nodes: [originalNativeOrder(payload)] } }) });
    }
  } });
  assert.equal(await orders.ready(), true); assert.equal((await orders.complete(original.row.id)).state, 'recorded');
  }
});

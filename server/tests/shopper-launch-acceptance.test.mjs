import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import net from 'node:net';
import pg from 'pg';
import { FeeEngine } from '../../fee-service/src/engine.js';
import { Repository } from '../../fee-service/src/repository.js';
import { WhopPaymentAdapter } from '../../fee-service/src/whop-payment-adapter.js';
import { WhopProvider, API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { Vault } from '../../fee-service/src/vault.js';
import { POLICY_VERSION } from '../../fee-service/src/policy.js';
import { FakeProvider, money } from '../../fee-service/tests/fixtures.mjs';
import { createShopperCheckout } from '../src/shopper-checkout.js';
import { createShopperOrderWriteback } from '../src/shopper-orders.js';
import { createShopperCompletion } from '../src/shopper-completion.js';
import { snapshotMac, checkoutTag, SHOPPER_ORDER_LOOKUP } from '../src/shopper-order-contract.js';

// SYNTHETIC REGRESSIONS ONLY: production-shaped controllers/payloads, not native
// acceptance. No Elements/token consumption, native tax determination, hosted
// checkout, live credentials, activation, or real Shopify order is exercised.
// The only database is a newly initialized, non-listening temporary Unix socket.
const parent = 'biz_9mMz04b8KEJcd7';
const env = Object.freeze({ APP_ORIGIN: 'https://shopper.example.test',
  MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes', MULCH_TRANSACTION_FEES_ENABLED: 'yes',
  MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true', WHOP_ENVIRONMENT: 'production',
  WHOP_PLATFORM_ACCOUNT_ID: parent, WHOP_API_KEY: 'SYNTHETIC_PAYMENT_ONLY',
  MULCH_MERCHANT_WHOP_API_KEY: 'SYNTHETIC_MERCHANT_ONLY', MULCH_BILLING_API_KEY: 'SYNTHETIC_BILLING_ONLY',
  PAYLOAD_ENCRYPTION_KEY: '6'.repeat(64), LIVE_PAYMENT_ACTIVATION_APPROVED: 'true',
  TAX_INCLUSIVE_SANDBOX_VERIFIED: 'true', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'true',
  BUYER_FEES_DISABLED_VERIFIED: 'true', MULCH_SHOPPER_WHOP_WEBHOOK_SECRET: 'ws_launch_synthetic_only' });
const clone = value => structuredClone(value);
const usd = amount => ({ shopMoney: { amount, currencyCode: 'USD' } });
const boundaryCases = [
  { mode: 'exclusive', tier: '$50k', before: '4996300', after: '5000080', basis: 150, fee: '57' },
  { mode: 'inclusive', tier: '$50k', before: '4996500', after: '5000000', basis: 150, fee: '53' },
  { mode: 'exclusive', tier: '$250k', before: '24996300', after: '25000080', basis: 50, fee: '19' },
  { mode: 'inclusive', tier: '$250k', before: '24996500', after: '25000000', basis: 50, fee: '18' }
];

// Reuses the existing native-shaped in-memory transport, not a fee formula.
// Positive tax totals are literal independent fixtures, not jurisdiction claims.
class SyntheticProvider extends WhopProvider {
  constructor(transport, mode, options = {}) {
    super(env); this.transport = transport; this.modeFixture = mode; this.options = options;
  }
  async quote(body, key) {
    const quote = await this.transport.quote(body, key);
    assert.equal(body.variant.initial_price, 35);
    assert.equal(body.variant.override_tax_type, this.modeFixture);
    quote.total = money(this.modeFixture === 'inclusive' ? 3500 : 3780);
    quote.tax_amount = money(this.modeFixture === 'inclusive' ? 259 : 280);
    Object.assign(this.transport.quotes.get(quote.id), quote);
    return quote;
  }
  async createPayment(body, key) {
    const payment = await this.transport.createPayment(body, key);
    if (this.options.pending || this.options.declined) {
      payment.status = this.options.declined || 'pending'; payment.paid_at = null;
    }
    return payment;
  }
  async payment(id) { return this.transport.payment(id); }
  async applicationFee(id) {
    if (this.options.feePending) return null;
    return (BigInt((await this.transport.payment(id)).actual_fee_minor) + (this.options.feeOffset || 0n)).toString();
  }
  async readProduct() { assert.fail('Completion must not refresh the catalog/product'); }
  async verifyToken() { assert.fail('Completion must not consume another token'); }
}

// Same complete native response shape as shopper-orders.test.mjs; an echo fixture
// permits the real controller's proof validation, but is NOT native acceptance.
function syntheticOrder(payload) {
  const p = payload.order, gross = clone(p.transactions[0].amountSet), tax = clone(p.taxLines[0].priceSet);
  const address = value => { const { countryCode, ...rest } = value; return { ...rest, countryCodeV2: countryCode }; };
  return { id: 'gid://shopify/Order/1', name: '#1001', sourceIdentifier: p.sourceIdentifier,
    tags: clone(p.tags), customAttributes: clone(p.customAttributes), test: false, cancelledAt: null,
    displayFinancialStatus: 'PAID', taxesIncluded: p.taxesIncluded, currencyCode: 'USD', email: p.email,
    billingAddress: address(p.billingAddress), shippingAddress: address(p.shippingAddress),
    totalPriceSet: gross, currentTotalPriceSet: clone(gross), totalTaxSet: tax, currentTotalTaxSet: clone(tax),
    totalDiscountsSet: usd('0.00'), totalOutstandingSet: usd('0.00'), totalReceivedSet: clone(gross), totalRefundedSet: usd('0.00'),
    lineItems: { pageInfo: { hasNextPage: false }, nodes: p.lineItems.map(line => ({ variant: { id: line.variantId },
      quantity: line.quantity, currentQuantity: line.quantity, requiresShipping: true, taxable: true, originalUnitPriceSet: clone(line.priceSet) })) },
    shippingLines: { pageInfo: { hasNextPage: false }, nodes: p.shippingLines.map(line => ({ code: line.code, originalPriceSet: clone(line.priceSet) })) },
    transactionsCount: { count: 1, precision: 'EXACT' },
    transactions: [{ id: 'gid://shopify/OrderTransaction/1', ...clone(p.transactions[0]) }] };
}
function signedRequest(event) {
  const raw = JSON.stringify(event), timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', env.MULCH_SHOPPER_WHOP_WEBHOOK_SECRET)
    .update(`${event.id}.${timestamp}.${raw}`).digest('base64');
  const req = Readable.from([Buffer.from(raw)]);
  req.method = 'POST'; req.headers = { 'content-type': 'application/json', 'webhook-id': event.id,
    'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` };
  return req;
}

async function fixture(pool, transport, boundary = boundaryCases[0], options = {}) {
  const id = randomUUID(), storeId = randomUUID(), ownerId = randomUUID(), shippingId = randomUUID(), reviewId = randomUUID();
  const suffix = storeId.replaceAll('-', ''), accountId = `biz_${suffix}`, domain = `fixture-${suffix}.myshopify.com`;
  const token = Buffer.from(createHash('sha256').update(id).digest()).toString('base64url');
  const address = { country: 'US', state: 'CA', postal_code: '94105', city: 'San Francisco', line1: 'SYNTHETIC ADDRESS' };
  const input = { requestId: randomUUID(), items: [{ variantId: 'gid://shopify/ProductVariant/11', quantity: 2 },
    { variantId: 'gid://shopify/ProductVariant/12', quantity: 3 }],
    billing: { email: 'synthetic-buyer@example.test', name: 'Synthetic Buyer', address }, shippingAddress: clone(address) };
  const binding = { storeId, ownerId, shopDomain: domain, shopId: `gid://shopify/Shop/${BigInt('0x' + suffix.slice(0, 12))}`, accountId,
    parentAccountId: parent, email: 'synthetic-merchant@example.test', registeredCountry: 'US' };
  const review = { id: reviewId, store_id: storeId, owner_id: ownerId, shop_domain: domain, shop_id: binding.shopId,
    account_id: accountId, product_id: 'prod_Fixture', tax_code_id: 'ptc_Fixture', tax_mode: boundary.mode,
    allowed_variants: input.items.map(item => item.variantId), shipping_resource_id: shippingId, shipping_version: 1,
    expires_at: new Date(Date.now() + 600000).toISOString(), approved_by: ownerId, enabled: true };
  const catalog = { shop: { id: binding.shopId, domain, currency: 'USD', taxesIncluded: boundary.mode === 'inclusive', taxShipping: true },
    items: clone(input.items), variants: [{ id: input.items[0].variantId, productId: 'gid://shopify/Product/1', title: 'A', priceMinor: '1001' },
      { id: input.items[1].variantId, productId: 'gid://shopify/Product/2', title: 'B', priceMinor: '333' }] };
  const config = { shipping: { id: shippingId, version: 1, status: 'configured',
    config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '499', freeOverMinor: '0' }] } }, plan: 'standard' };
  const inclusive = boundary.mode === 'inclusive';
  const cart = { id, storeId, ownerId, shopDomain: domain, shopId: binding.shopId, accountId, parentAccountId: parent,
    currency: 'usd', productId: review.product_id, reviewId, priceMinor: '3500', grossMinor: inclusive ? '3500' : '3780',
    taxMinor: inclusive ? '259' : '280', overrideTaxType: boundary.mode, billingAddress: address, shippingAddress: input.shippingAddress,
    expiresAt: new Date(Date.now() + 14 * 60000).toISOString() };
  const intent = { credential: 'ctok_Synthetic', orderReference: `mulch-checkout:${id}`, priceMinor: cart.priceMinor,
    expectedGrossMinor: cart.grossMinor, expectedTaxMinor: cart.taxMinor, taxTreatment: boundary.mode,
    billingAddress: address, shippingAddress: input.shippingAddress };
  const vault = new Vault(env.PAYLOAD_ENCRYPTION_KEY), snapshot = { input, binding, review, catalog, config, cart };
  const row = { id, store_id: storeId, owner_id: ownerId, request_id: input.requestId, request_hash: '1'.repeat(64),
    capability_hash: createHash('sha256').update(token).digest('hex'), capability_expires_at: new Date(Date.now() + 86400000).toISOString(),
    provider: 'whop', environment: 'production', parent_account_id: parent, account_id: accountId, product_id: review.product_id,
    api_date: API_VERSION_DATE, payload_version: 1, shop_id: binding.shopId, review_id: reviewId,
    review_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'review', review), binding_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'binding', binding),
    cart_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'catalog', catalog), config_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'config', config),
    price_minor: cart.priceMinor, gross_minor: cart.grossMinor, tax_minor: cart.taxMinor, tax_mode: boundary.mode,
    summary: { addedBuyerFeeMinor: '0' }, snapshot_ciphertext: vault.seal(snapshot, `mulch-shopper-snapshot:${id}`),
    engine_input_ciphertext: vault.seal(intent, `mulch-shopper-command:${id}`),
    command_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'engine-command', intent), expires_at: cart.expiresAt };
  const insert = (table, value) => { const keys = Object.keys(value); return pool.query(
    `INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    keys.map(key => key === 'summary' ? JSON.stringify(value[key]) : value[key])); };
  await insert('mulch_users', { id: ownerId });
  await insert('mulch_app_stores', { id: storeId, owner_id: ownerId, shop_domain: domain });
  await insert('mulch_app_resources', { id: shippingId });
  await insert('mulch_fee_stores', { id: storeId, merchant_id: ownerId, shop_domain: domain, login_email: binding.email, country: 'US',
    account_id: accountId, product_id: review.product_id, lifetime_minor: boundary.before, earned_basis_points: 280,
    access_verified: true, shopify_verified: true, store_review_approved: true, provider_verified: true,
    consent_reference: `synthetic:${id}`, consent_policy_version: POLICY_VERSION });
  await insert('mulch_shopper_checkout_reviews', review); await insert('mulch_shopper_checkouts', row);
  await insert('mulch_merchant_whop_accounts', { store_id: storeId, owner_id: ownerId, parent_account_id: parent,
    external_id: `mulch-store:${storeId}`, account_id: accountId, shop_id: binding.shopId, shop_domain: domain, state: 'bound' });
  const repository = new Repository(pool), provider = new SyntheticProvider(transport, boundary.mode, options);
  const engine = new FeeEngine({ repository, adapter: new WhopPaymentAdapter({ provider, env: { PUBLIC_APP_ORIGIN: env.APP_ORIGIN } }), vault });
  const calls = { posts: 0, payloads: [], orders: [] };
  const native = { shop: domain, shopId: binding.shopId, deadline: Date.now() + 600000,
    async read(query, variables) {
      assert.equal(query, SHOPPER_ORDER_LOOKUP); assert.deepEqual(variables, { query: `tag:${checkoutTag(id)}` });
      return { shop: { id: binding.shopId, myshopifyDomain: domain, plan: { partnerDevelopment: false } },
        orders: { pageInfo: { hasNextPage: false }, nodes: clone(calls.orders) } };
    },
    async createOrder(payload) {
      const marker = (await pool.query('SELECT * FROM mulch_shopper_orders WHERE checkout_id=$1', [id])).rows[0];
      assert.equal(marker.state, 'submitting'); assert.ok(marker.write_started_at);
      calls.posts++; calls.payloads.push(clone(payload));
      await new Promise(resolve => setTimeout(resolve, 20));
      const order = syntheticOrder(payload); calls.orders.push(order); return { order: { id: order.id }, userErrors: [] };
    } };
  const orderWriteback = createShopperOrderWriteback({ pool, env, shopify: { async withPaidOrderOwnership(proof, work) {
    assert.equal(proof.storeId, storeId); assert.equal(proof.accountId, accountId); return work(native);
  } } });
  const checkout = createShopperCheckout({ pool, env, provider, models: { fees: { repository } }, orderWriteback,
    authority: { withStore() { assert.fail('Completion must not reacquire owner authority'); } },
    review: { current() { assert.fail('No new review'); }, verify() { assert.fail('No new review'); } } });
  const charge = () => engine.charge(storeId, `mulch-checkout-${id}`, intent, { requestHash: row.command_hash });
  const attempt = async () => (await pool.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1', [storeId])).rows[0];
  const job = async () => { const a = await attempt(); return { id: `internal:${id}:${a.payment_id}`, source: 'internal',
    type: 'mulch.checkout.reconcile', checkoutId: id, storeId, accountId, attemptId: a.id, paymentId: a.payment_id }; };
  const event = async (type = 'payment.succeeded') => { const a = await attempt(); return { id: `msg_${suffix}`, type,
    api_version_date: API_VERSION_DATE, account_id: accountId, data: { id: a.payment_id, metadata: { mulch_attempt_id: a.id, mulch_store_id: storeId } } }; };
  const paymentPosts = () => transport.paymentCalls.filter(call => call.body.account_id === accountId);
  return { id, storeId, row, token, cart, repository, provider, engine, checkout, orderWriteback, calls, charge, attempt, job, event, paymentPosts };
}

function assertPayload(f) {
  const payload = f.calls.payloads[0], p = payload.order, inclusive = f.row.tax_mode === 'inclusive';
  assert.equal(p.test, false, 'Production payload shape, still a synthetic transport');
  assert.equal(p.taxesIncluded, inclusive);
  assert.deepEqual(p.lineItems.map(line => [line.quantity, line.priceSet.shopMoney.amount]), [[2, '10.01'], [3, '3.33']]);
  assert.equal(p.shippingLines[0].priceSet.shopMoney.amount, '4.99');
  assert.equal(p.taxLines[0].priceSet.shopMoney.amount, inclusive ? '2.59' : '2.80');
  assert.equal(p.transactions[0].amountSet.shopMoney.amount, inclusive ? '35.00' : '37.80');
  assert.equal(p.lineItems.length, 2, 'No buyer fee line item');
  assert.ok(p.customAttributes.every(attribute => !/fee/i.test(attribute.key)), 'Order proof is not a claim of fee collection');
  assert.deepEqual(payload.options, { inventoryBehaviour: 'DECREMENT_OBEYING_POLICY', sendReceipt: false, sendFulfillmentReceipt: false });
}

test('SYNTHETIC launch cross-boundary regressions (not native acceptance)', { timeout: 45000 }, async t => {
  const bin = '/usr/lib/postgresql/16/bin';
  if (!existsSync(join(bin, 'initdb')) || process.getuid?.() === 0) return t.skip('Nonroot disposable PostgreSQL 16 is required.');
  const root = mkdtempSync(join(tmpdir(), 'mulch-launch-')), data = join(root, 'data');
  let started = false, pool;
  const completions = [];
  try {
    execFileSync(join(bin, 'initdb'), ['-D', data, '-A', 'trust', '-U', 'fixture', '--no-locale'], { stdio: 'pipe' });
    execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-F -c listen_addresses='' -k ${root} -p 6548`, '-w', 'start'], { stdio: 'pipe' });
    started = true;
    const socketConnect = net.Socket.prototype.connect;
    t.mock.method(net.Socket.prototype, 'connect', function (...args) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      const path = typeof first === 'object' && first !== null ? first.path : first;
      assert.equal(path, join(root, '.s.PGSQL.6548'), 'Only this test-owned Unix socket is allowed');
      return socketConnect.apply(this, args);
    });
    t.mock.method(globalThis, 'fetch', () => assert.fail('Provider/network requests are forbidden'));
    pool = new pg.Pool({ host: root, port: 6548, user: 'fixture', database: 'postgres', max: 12 });
    await pool.query(readFileSync(new URL('../../fee-service/migrations/001_fee_ledger.sql', import.meta.url), 'utf8'));
    await pool.query(`CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY,owner_id uuid,shop_domain text);
      CREATE TABLE mulch_app_resources(id uuid PRIMARY KEY);
      CREATE TABLE mulch_merchant_whop_accounts(store_id uuid PRIMARY KEY,owner_id uuid,parent_account_id text,
        external_id text,account_id text,shop_id text,shop_domain text,state text);`);
    for (const migration of ['006_shopper_checkout', '007_shopper_orders', '008_shopper_completion'])
      await pool.query(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8'));
    const transport = new FakeProvider();
    const completion = f => { const c = createShopperCompletion({ pool, env, processJob: job => f.checkout.reconcileCompletion(job) });
      completions.push(c); return c; };

    for (const boundary of boundaryCases) await t.test(`${boundary.mode} positive tax -> whole crossing payment uses ${boundary.basis}bp at ${boundary.tier} -> exact order cents`, async () => {
      const f = await fixture(pool, transport, boundary);
      const charged = await f.charge(); assert.equal(charged.status, 'succeeded');
      const a = await f.attempt(); assert.equal(a.gross_minor, f.cart.grossMinor); assert.equal(a.tax_minor, f.cart.taxMinor);
      assert.equal(a.fee_minor, boundary.fee); assert.equal(a.actual_fee_minor, boundary.fee); assert.equal(a.basis_points, boundary.basis);
      const quote = transport.quotes.get(a.quote_id);
      assert.equal(quote.body.variant.application_fee_amount, Number(boundary.fee) / 100);
      assert.equal(f.paymentPosts()[0].body.metadata.mulch_expected_fee_minor, boundary.fee);
      assert.equal(f.paymentPosts()[0].body.metadata.mulch_fee_basis_points, String(boundary.basis));
      assert.deepEqual(await f.checkout.reconcileCompletion(await f.job()), { paymentStatus: 'succeeded', orderState: 'recorded', retry: false });
      assert.equal(f.calls.posts, 1); assertPayload(f);
      assert.equal(f.calls.payloads[0].order.transactions[0].authorizationCode, a.payment_id);
      const summary = await f.repository.summary(f.storeId);
      assert.equal(summary.lifetimeGrossMinor, boundary.after); assert.equal(summary.earnedBasisPoints, boundary.basis);
      assert.equal(summary.expected_fee_minor, boundary.fee); assert.equal(summary.collected_fee_minor, boundary.fee);
      assert.equal(f.paymentPosts().length, 1);
    });

    for (const declined of ['void', 'uncollectible']) await t.test(`native-shaped ${declined} decline + claimed-success event never succeeds, creates an order, or counts capture`, async () => {
      const f = await fixture(pool, transport, boundaryCases[0], { declined });
      assert.equal((await f.charge()).status, 'failed');
      const c = completion(f); await c.stop(); const event = await f.event();
      assert.deepEqual(await c.webhook(signedRequest(event)), { queued: true, duplicate: false });
      c.start(); await c.drain(); await c.stop();
      assert.equal((await f.checkout.get(f.id, f.token)).status, 'failed');
      const a = await f.attempt(); assert.equal(a.counted_at, null); assert.equal(a.actual_fee_minor, null);
      const summary = await f.repository.summary(f.storeId);
      assert.equal(summary.lifetimeGrossMinor, '4996300'); assert.equal(summary.earnedBasisPoints, 280);
      assert.equal(summary.expected_fee_minor, '0'); assert.equal(summary.collected_fee_minor, '0');
      assert.equal(f.calls.posts, 0); assert.equal(f.paymentPosts().length, 1);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_shopper_orders WHERE checkout_id=$1', [f.id])).rows[0].n, 0);
      const queue = (await pool.query('SELECT state FROM mulch_shopper_completion_jobs WHERE event_id=$1', [event.id])).rows[0];
      assert.equal(queue.state, 'completed', 'Terminal failure acknowledged, not shopper/payment success');
    });

    await t.test('concurrent duplicate signed events + internal completion across two workers: one order, one original payment, one volume count', async () => {
      const f = await fixture(pool, transport, boundaryCases[1], { pending: true });
      assert.equal((await f.charge()).status, 'pending'); assert.equal((await f.attempt()).counted_at, null);
      const a = await f.attempt(), payment = transport.payments.get(a.payment_id);
      payment.status = 'paid'; payment.paid_at = new Date().toISOString();
      const c = completion(f), d = completion(f); await c.stop(); await d.stop();
      const event = await f.event();
      const receipts = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? c : d).webhook(signedRequest(event))));
      assert.equal(receipts.filter(receipt => !receipt.duplicate).length, 1);
      assert.ok(receipts.every(receipt => receipt.queued));
      assert.ok((await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? c : d).enqueueCheckout(f.id)))).every(Boolean));
      c.start(); d.start(); await Promise.all([c.drain(), d.drain()]); await c.stop(); await d.stop();
      // A worker losing the order advisory lock may legitimately retry its job.
      await pool.query("UPDATE mulch_shopper_completion_jobs SET next_attempt_at=clock_timestamp() WHERE checkout_id=$1 AND state='pending'", [f.id]);
      c.start(); await c.drain(); await c.stop();
      const jobs = (await pool.query('SELECT * FROM mulch_shopper_completion_jobs WHERE checkout_id=$1', [f.id])).rows;
      assert.equal(jobs.length, 2); assert.ok(jobs.every(job => job.state === 'completed'));
      const again = await Promise.all(Array.from({ length: 8 }, () => f.checkout.reconcileCompletion({ ...event,
        id: event.id, source: 'whop', type: event.type, checkoutId: f.id, storeId: f.storeId,
        accountId: f.row.account_id, attemptId: a.id, paymentId: a.payment_id })));
      assert.ok(again.every(result => result.paymentStatus === 'succeeded' && ['recorded', 'pending'].includes(result.orderState)));
      assert.ok(again.some(result => result.orderState === 'recorded'));
      assert.deepEqual(await f.checkout.reconcileCompletion(await f.job()), { paymentStatus: 'succeeded', orderState: 'recorded', retry: false });
      assert.equal(f.calls.posts, 1); assert.equal(f.paymentPosts().length, 1); assertPayload(f);
      assert.equal((await f.repository.summary(f.storeId)).lifetimeGrossMinor, '5000000');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_fee_attempts WHERE store_id=$1 AND counted_at IS NOT NULL', [f.storeId])).rows[0].n, 1);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_shopper_orders WHERE checkout_id=$1', [f.id])).rows[0].n, 1);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_fee_events WHERE id=$1 AND processed_at IS NOT NULL', [event.id])).rows[0].n, 1);
    });

    for (const [offset, actual] of [[-1n, '52'], [1n, '54']]) await t.test(`expected 53 cents vs collected ${actual}: pending collection and mismatch never become fee/payment success`, async () => {
      const options = { feePending: true, feeOffset: offset }, f = await fixture(pool, transport, boundaryCases[1], options);
      const charged = await f.charge(); assert.equal(charged.status, 'pending'); assert.equal(charged.actual_fee_minor, null);
      const pending = await f.checkout.reconcileCompletion(await f.job());
      assert.deepEqual(pending, { paymentStatus: 'pending', orderState: 'recorded', retry: true });
      const before = await f.repository.summary(f.storeId);
      assert.equal(before.expected_fee_minor, '53'); assert.equal(before.collected_fee_minor, '0');
      const payload = clone(f.calls.payloads[0]); options.feePending = false;
      const result = await f.checkout.reconcileCompletion(await f.job());
      assert.deepEqual(result, { paymentStatus: 'review', orderState: 'recorded', retry: false, issue: 'payment_fee_review' });
      assert.equal((await f.checkout.get(f.id, f.token)).status, 'review');
      const a = await f.attempt(); assert.equal(a.fee_minor, '53'); assert.equal(a.actual_fee_minor, actual);
      assert.equal(a.issue, 'application_fee_collection_mismatch');
      const after = await f.repository.summary(f.storeId);
      assert.equal(after.expected_fee_minor, '53'); assert.equal(after.collected_fee_minor, actual);
      assert.equal(after.reviewRequired, true); assert.equal(after.unresolvedAttemptId, a.id);
      assert.equal(after.lifetimeGrossMinor, '5000000');
      assert.equal(f.calls.posts, 1); assert.equal(f.paymentPosts().length, 1);
      assert.deepEqual(f.calls.payloads[0], payload, 'Paid order gross never substitutes expected fee for collected fee'); assertPayload(f);
      const c = completion(f); await c.stop(); const event = await f.event(); await c.webhook(signedRequest(event));
      c.start(); await c.drain(); await c.stop();
      assert.equal((await pool.query('SELECT state FROM mulch_shopper_completion_jobs WHERE event_id=$1', [event.id])).rows[0].state, 'review');
      assert.equal(f.calls.posts, 1); assert.equal(f.paymentPosts().length, 1);
    });
  } finally {
    await Promise.all(completions.map(c => c.stop()));
    if (pool) await pool.end();
    if (started) execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe' });
    rmSync(root, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { Vault } from '../../fee-service/src/vault.js';
import { snapshotMac } from '../src/shopper-order-contract.js';
import { createCustomerUpsells, createCustomerUpsellsRepository, isCustomerUpsellsPublicPath, CUSTOMER_UPSELLS_CONSENT_VERSION } from '../src/customer-upsells.js';
import { errorResponse } from '../src/security.js';

const KEY = '4'.repeat(64); // Isolated encryption fixture only, never a provider credential.
const ENV = { MULCH_CUSTOMER_UPSELLS_ENABLED: 'yes', PAYLOAD_ENCRYPTION_KEY: KEY, APP_ORIGIN: 'https://merchant.example.test' };
const clone = value => structuredClone(value);
function fixture(extra = {}) {
  const storeId = randomUUID(), ownerId = randomUUID(), originalId = randomUUID(), offerId = randomUUID(), flowId = randomUUID();
  const user = { id: ownerId, email: 'owner@example.test' };
  const row = { id: storeId, owner_id: ownerId, plan: 'premium', consent: true, shop_domain: 'upsells-fixture.myshopify.com' };
  const b = { storeId, ownerId, shopDomain: row.shop_domain, shopId: 'gid://shopify/Shop/1', accountId: 'biz_UpsellFixture',
    parentAccountId: 'biz_9mMz04b8KEJcd7', email: user.email, registeredCountry: 'US', expiresAt: Date.now() + 600000 };
  const input = { requestId: randomUUID(), items: [{ variantId: 'gid://shopify/ProductVariant/11', quantity: 1 }],
    billing: { name: 'Fixture Buyer', email: 'buyer@example.test', address: { country: 'US', state: 'CA', postal_code: '94105', city: 'Fixture City', line1: 'TEST ONLY ADDRESS' } },
    shippingAddress: { country: 'US', state: 'CA', postal_code: '94105', city: 'Fixture City', line1: 'TEST ONLY ADDRESS' } };
  const review = { id: randomUUID(), store_id: storeId, owner_id: ownerId, shop_domain: row.shop_domain, shop_id: b.shopId,
    account_id: b.accountId, product_id: 'prod_UpsellFixture', tax_mode: 'exclusive', shipping_resource_id: randomUUID(), shipping_version: 1,
    allowed_variants: ['gid://shopify/ProductVariant/11', 'gid://shopify/ProductVariant/12'] };
  const catalog = { shop: { id: b.shopId, domain: b.shopDomain, currency: 'USD', taxesIncluded: false, taxShipping: true },
    items: clone(input.items), variants: [{ id: input.items[0].variantId, productId: 'gid://shopify/Product/1', title: 'Original item', priceMinor: '1000' }] };
  const config = { shipping: { id: review.shipping_resource_id, version: 1, config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '0', freeOverMinor: '0' }] } } };
  const cart = { id: originalId, storeId, ownerId, accountId: b.accountId, productId: review.product_id, shopId: b.shopId,
    reviewId: review.id, parentAccountId: b.parentAccountId, currency: 'usd', overrideTaxType: 'exclusive', priceMinor: '1000', grossMinor: '1000',
    taxMinor: '0', expiresAt: new Date(Date.now() + 600000).toISOString(), billingAddress: input.billing.address, shippingAddress: input.shippingAddress, shopDomain: b.shopDomain };
  const snapshot = { cart, binding: b, input, review, catalog, config };
  const original = { id: originalId, store_id: storeId, owner_id: ownerId, shop_id: b.shopId, account_id: b.accountId, product_id: review.product_id,
    provider: 'whop', environment: 'production', parent_account_id: b.parentAccountId, api_date: '2026-11-23-3', payload_version: 1,
    review_id: review.id, tax_mode: 'exclusive', gross_minor: '1000', price_minor: '1000', tax_minor: '0', command_hash: '3'.repeat(64),
    capability_expires_at: new Date(Date.now() + 86400000).toISOString(), expires_at: cart.expiresAt,
    snapshot_ciphertext: new Vault(KEY).seal(snapshot, `mulch-shopper-snapshot:${originalId}`) };
  for (const [domain, data] of Object.entries({ binding: b, review, catalog, config })) original[domain === 'catalog' ? 'cart_hash' : `${domain}_hash`] = snapshotMac(KEY, domain, data);
  const attempt = { id: randomUUID(), store_id: storeId, status: 'succeeded', command_key: `mulch-checkout-${originalId}`,
    order_reference: `mulch-checkout:${originalId}`, request_hash: original.command_hash, payment_id: 'pay_Original', quote_id: 'pq_Original',
    counted_at: new Date().toISOString(), gross_minor: '1000', tax_minor: '0', refunded_minor: '0', fee_minor: '28', actual_fee_minor: '28' };
  const feeStore = { id: storeId, merchant_id: ownerId, account_id: b.accountId, product_id: review.product_id, shop_domain: b.shopDomain };
  const resources = new Map([[offerId, { id: offerId, store_id: storeId, version: 1, kind: 'offer', title: 'Additional item',
    config: { type: 'upsell', productId: 'gid://shopify/Product/2', discountPercent: 0, description: 'An optional additional purchase.' } }],
  [flowId, { id: flowId, store_id: storeId, version: 1, kind: 'cancel-flow', title: 'Retention offer', config: { retentionDiscountPercent: 15 } }]]);
  const publications = new Map(), acceptances = new Map(), locks = new Set(), children = new Map(), requests = new Map();
  const controls = { ready: true, paid: true, originalStatus: 'succeeded', childStatus: 'ready', payError: false, childReadError: false,
    createTimeout: false, stock: 8, price: '5.00', published: true, authorityActive: 0, retentionStatus: 'succeeded', retentionCapability: true };
  const calls = { create: 0, pay: 0, feeEvents: new Set(), orderWrites: 0, retention: 0, reads: 0, rates: 0 };
  const repo = {
    async ready() { return controls.ready; },
    async rateLimit() { calls.rates++; },
    async withLock(k, work) { if (locks.has(k)) { const e = new Error('busy'); e.code = 'customer_offer_busy'; e.status = 409; throw e; }
      locks.add(k); try { return await work({ mock: true }); } finally { locks.delete(k); } },
    async resource(s, id) { return s === storeId ? resources.get(id) : null; },
    async publications(s, id) { return [...publications.values()].filter(p => p.store_id === s && p.enabled && (!id || p.offer_id === id)
      && resources.get(p.offer_id)?.version === p.offer_version); },
    async publish(p) { const existing = [...publications.values()].find(x => x.store_id === p.store_id && x.offer_id === p.offer_id && x.offer_version === p.offer_version);
      if (existing) return existing; publications.set(p.id, p); return p; },
    async unpublish(s, id, version) { const p = [...publications.values()].find(x => x.store_id === s && x.offer_id === id && x.offer_version === version);
      if (p) p.enabled = false; return p; },
    async originalAttempt() { return attempt; }, async originalCheckout(id) { return id === originalId ? original : null; },
    async feeStore() { return feeStore; }, async get(id) { return acceptances.get(id); },
    async find(kind, sourceId, id) { return [...acceptances.values()].find(a => a.kind === kind && a.source_id === sourceId && a.offer_id === id); },
    async insert(a) { acceptances.set(a.id, a); return a; },
    async prepared(id, childId, ciphertext) { const a = acceptances.get(id); if (a.state !== 'preparing') return null;
      Object.assign(a, { state: 'prepared', child_checkout_id: childId, prepared_ciphertext: ciphertext }); return a; },
    async start(id, consentHash, tokenHash) { const a = acceptances.get(id); if (a.submission_started_at || a.state !== 'prepared') return null;
      Object.assign(a, { state: 'submitting', consent_hash: consentHash, confirmation_token_hash: tokenHash, accepted_at: new Date().toISOString(), submission_started_at: new Date().toISOString() }); return a; },
    async result(id, state, result) { const a = acceptances.get(id); if (!['succeeded', 'review', 'failed'].includes(a.state)) Object.assign(a, { state, result }); return a; }
  };
  const authority = { async withStore(id, work) {
    assert.equal(controls.authorityActive, 0, 'Do not nest the same Shopify ownership lock');
    assert.equal(id, storeId); if (!controls.paid) throw new Error('paid store gate');
    controls.authorityActive++;
    const ctx = { row, user, binding: b, native: { shop: b.shopDomain, shopId: b.shopId, async read() {
      return { shop: { id: b.shopId, myshopifyDomain: b.shopDomain, currencyCode: 'USD' }, node: { __typename: 'ProductVariant',
        id: 'gid://shopify/ProductVariant/12', price: controls.price, availableForSale: controls.stock > 0, sellableOnlineQuantity: controls.stock,
        inventoryPolicy: 'DENY', taxable: true, requiresComponents: false, inventoryItem: { tracked: true, requiresShipping: true },
        product: { id: 'gid://shopify/Product/2', title: 'Additional item', status: 'ACTIVE', publishedAt: controls.published ? new Date(Date.now() - 1000).toISOString() : null,
          requiresSellingPlan: false, sellingPlanGroups: { nodes: [] } } } };
    } }, async assertCurrent() { if (!controls.paid) throw new Error('paid store gate'); return { row, binding: b }; } };
    try { return await work(ctx); } finally { controls.authorityActive--; }
  } };
  const checkout = { configured: true, async schemaReady() { return controls.ready; }, async rateLimit() {},
    async authorize(id, bearer) { if (id === originalId && bearer === 'O'.repeat(43)) return original;
      const c = children.get(id); if (c && bearer === c.token) return c; throw new Error('bad capability'); },
    async create(s, clean) {
      assert.equal(controls.authorityActive, 0); assert.equal(s, storeId); assert.equal(clean.items[0].variantId, 'gid://shopify/ProductVariant/12');
      assert.deepEqual(clean.billing, input.billing); assert.equal('priceMinor' in clean, false); assert.equal('discountCode' in clean, false);
      calls.create++; let c = requests.get(clean.requestId);
      if (!c) { c = { id: randomUUID(), token: 'C'.repeat(43), request_id: clean.requestId, store_id: storeId, owner_id: ownerId,
        shop_id: b.shopId, account_id: b.accountId, product_id: review.product_id, parent_account_id: b.parentAccountId,
        expires_at: new Date(Date.now() + 600000).toISOString(), summary: { storeName: 'Fixture Store', currency: 'usd', goodsMinor: '500',
          shippingMinor: '100', taxMinor: '50', grossMinor: '650', items: [{ variantId: clean.items[0].variantId, quantity: 1, title: 'Additional item', unitPriceMinor: '500' }] } };
        children.set(c.id, c); requests.set(clean.requestId, c); }
      if (controls.createTimeout) { controls.createTimeout = false; throw new Error('mock quote response lost'); }
      return { id: c.id, token: c.token, checkoutUrl: `${ENV.APP_ORIGIN}/checkout/shopper/${c.id}#token=${c.token}`, summary: c.summary, expiresAt: c.expires_at };
    },
    async get(id) { calls.reads++; if (id === originalId) return { id, status: controls.originalStatus };
      if (controls.childReadError) throw new Error('mock read timeout');
      const c = children.get(id); return { id, summary: c.summary, expiresAt: c.expires_at, status: controls.childStatus }; },
    async pay(id, bearer, clean) { assert.equal(controls.authorityActive, 0); const c = children.get(id);
      assert.equal(acceptances.get(c.request_id).state, 'submitting'); assert.ok(acceptances.get(c.request_id).submission_started_at);
      assert.equal(bearer, c.token); assert.match(clean.confirmationToken, /^ctok_/); calls.pay++;
      if (controls.payError) throw new Error('mock uncertain payment SECRET_MUST_NOT_LEAK');
      controls.childStatus = 'succeeded'; calls.feeEvents.add(id);
      return this.get(id); }
  };
  const intentId = randomUUID(); const customerToken = 'R'.repeat(43);
  const intent = { id: intentId, storeId, ownerId, shopId: b.shopId, shopDomain: b.shopDomain, accountId: b.accountId,
    subscriptionId: 'mem_FixtureSubscription', customerId: 'mber_FixtureBuyer', status: 'cancellation_requested', expiresAt: new Date(Date.now() + 600000).toISOString() };
  const retention = { configured: true,
    async authorizeIntent(id, bearer) { if (id !== intentId || bearer !== customerToken) throw new Error('wrong customer'); return intent; },
    async capabilities() { return { explicitRetentionDiscount: controls.retentionCapability, singleApplication: true }; },
    async quoteRetention(proof, { discountPercent }) { assert.equal(proof.id, intentId); assert.equal(discountPercent, 15);
      return { id: 'retention_quote_fixture', terms: '15% off the next renewal only. Your subscription continues.', expiresAt: intent.expiresAt }; },
    async acceptRetention(proof, input) { assert.equal(proof.id, intentId); assert.equal(input.accepted, true); assert.equal(input.discountPercent, 15);
      assert.match(input.idempotencyKey, /^mulch-retention-/); calls.retention++; },
    async readRetention() { return { status: controls.retentionStatus, intentId, subscriptionId: intent.subscriptionId, storeId,
      accountId: b.accountId, discountPercent: 15, operationId: 'retention_operation_fixture' }; }
  };
  const options = { env: ENV, models: { async storeRow(id, s) { assert.equal(id, ownerId); assert.equal(s, storeId);
    if (!controls.paid) throw new Error('paid store gate'); return row; } }, shopperAuthority: authority, shopperCheckout: checkout,
    shopperOrders: { async status() { return { state: 'pending', inventoryPolicy: 'shopify', fulfillmentSource: 'shopify' }; }, async complete() { calls.orderWrites++; } },
    upsellsRepository: repo, retentionProvider: retention, ...extra };
  const controller = createCustomerUpsells(options);
  const f = { options, controller, repo, controls, calls, row, user, original, attempt, feeStore, resources, publications, acceptances, b, offerId, flowId, originalId, intentId, intent, customerToken, checkout, retention };
  f.publish = () => controller.publish({ user }, row, offerId, { version: 1, variantId: 'gid://shopify/ProductVariant/12', quantity: 1 });
  f.prepare = () => controller.prepare('post_purchase', originalId, offerId, 'O'.repeat(43), {});
  f.consent = { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION, expectedGrossMinor: '650', confirmationToken: 'ctok_FreshBuyerToken' };
  return f;
}

test('optional controller/repository are inert when disabled or missing schema', async () => {
  let queries = 0; const pool = { async query() { queries++; throw new Error('missing schema SECRET'); } };
  const controller = createCustomerUpsells({ pool, env: {} }); assert.equal(queries, 0);
  assert.equal(controller.configured, false);
  assert.equal(await createCustomerUpsellsRepository(pool).ready(), false); assert.equal(queries, 1);
  const result = await controller.status({ id: randomUUID(), owner_id: randomUUID() });
  assert.equal(result.postPurchase.available, false); assert.equal(result.externallyVerified, false);
  const f = fixture(); f.controls.ready = false; await assert.rejects(f.publish(), { code: 'customer_upsells_unavailable' });
  assert.equal(f.calls.create + f.calls.pay, 0);
});

test('public matcher is exact; no generic shopper/session auth bypass', () => {
  const id = randomUUID();
  assert.equal(isCustomerUpsellsPublicPath(`/api/customer-upsells/checkouts/${id}/offers`), true);
  assert.equal(isCustomerUpsellsPublicPath(`/api/customer-upsells/acceptances/${id}/accept`), true);
  for (const p of ['/api/customer-upsells', `/api/customer-upsells/checkouts/${id}/pay`, '/api/stores', `/api/customer-upsells/acceptances/${id}/accept/extra`])
    assert.equal(isCustomerUpsellsPublicPath(p), false);
});

test('real server-priced prepare keeps child capability private and creates no payment/order', async () => {
  const f = fixture(); await f.publish(); const p = await f.prepare();
  assert.equal(p.checkout.checkout.grossMinor, 650); assert.equal(p.checkout.checkout.subtotalMinor, 500);
  assert.equal(p.requiresBuyerConfirmationToken, true); assert.equal(p.trueOneClick, false);
  assert.match(p.checkoutUrl, /\/customer-offers\/acceptances\//);
  assert.equal(JSON.stringify(p).includes('C'.repeat(43)), false);
  assert.equal(f.calls.pay, 0); assert.equal(f.calls.orderWrites, 0);
  const again = await f.prepare(); assert.equal(again.acceptance.id, p.acceptance.id); assert.equal(f.calls.create, 1);
});

test('explicit consent with fresh token charges through existing checkout once and fee events stay unique', async () => {
  const f = fixture(); await f.publish(); const p = await f.prepare();
  const result = await f.controller.accept(p.acceptance.id, p.token, f.consent);
  assert.equal(result.acceptance.state, 'succeeded'); assert.equal(result.checkout.status, 'succeeded');
  await f.controller.accept(p.acceptance.id, p.token, f.consent);
  await f.controller.read(p.acceptance.id, p.token);
  assert.equal(f.calls.pay, 1); assert.equal(f.calls.feeEvents.size, 1); assert.equal(f.calls.orderWrites, 0);
  await assert.rejects(f.controller.accept(p.acceptance.id, p.token, { ...f.consent, confirmationToken: 'ctok_DifferentToken' }), { code: 'customer_offer_changed' });
});

test('missing/false consent, wrong quote, token omission and shopper money overrides cannot pay', async () => {
  const f = fixture(); await f.publish(); const p = await f.prepare();
  for (const input of [{ ...f.consent, accepted: false }, { ...f.consent, expectedGrossMinor: '1' }, { ...f.consent, confirmationToken: '' },
    { ...f.consent, priceMinor: '1' }, { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION, expectedGrossMinor: '650' }])
    await assert.rejects(f.controller.accept(p.acceptance.id, p.token, input));
  assert.equal(f.calls.pay, 0);
  await assert.rejects(f.controller.prepare('post_purchase', f.originalId, f.offerId, 'O'.repeat(43), { price: '1' }), { code: 'unknown_field' });
});

test('original capability and exact-store completed capture/fee/refund proof fail closed', async () => {
  for (const change of [f => { f.controls.originalStatus = 'pending'; }, f => { f.attempt.actual_fee_minor = '0'; },
    f => { f.attempt.refunded_minor = '1'; }, f => { f.attempt.counted_at = null; }, f => { f.feeStore.account_id = 'biz_Foreign'; },
    f => { f.original.capability_expires_at = new Date(Date.now() - 1).toISOString(); },
    f => { f.attempt.counted_at = new Date(Date.now() - 25 * 60 * 60000).toISOString(); }]) {
    const f = fixture(); await f.publish(); change(f); await assert.rejects(f.prepare()); assert.equal(f.calls.create, 0);
  }
  const f = fixture(); await f.publish();
  await assert.rejects(f.controller.prepare('post_purchase', f.originalId, f.offerId, 'not-original-token', {}));
});

test('unpublished, foreign, edited and discounted offers cannot silently become payable', async () => {
  const f = fixture(); await assert.rejects(f.prepare()); await f.publish();
  f.resources.get(f.offerId).version = 2; await assert.rejects(f.prepare());
  const discounted = fixture(); discounted.resources.get(discounted.offerId).config.discountPercent = 10;
  await assert.rejects(discounted.publish(), { code: 'customer_offer_discount_unsupported' });
  const foreign = fixture(); foreign.resources.get(foreign.offerId).store_id = randomUUID(); await assert.rejects(foreign.publish());
  assert.equal(f.calls.pay + discounted.calls.pay + foreign.calls.pay, 0);
});

test('live price, publication, inventory and paid-store revocation are checked before charge', async () => {
  for (const change of [f => { f.controls.stock = 0; }, f => { f.controls.price = '4.99'; }, f => { f.controls.published = false; },
    f => { f.controls.paid = false; }, f => { f.resources.get(f.offerId).config.description = 'changed'; }]) {
    const f = fixture(); await f.publish(); const p = await f.prepare(); change(f);
    await assert.rejects(f.controller.accept(p.acceptance.id, p.token, f.consent)); assert.equal(f.calls.pay, 0);
  }
});

test('acceptance bearer expiry and wrong bearer cannot authorize a new charge', async () => {
  const f = fixture(); await f.publish(); const p = await f.prepare();
  await assert.rejects(f.controller.read(p.acceptance.id, 'X'.repeat(43)), { code: 'not_found' });
  f.acceptances.get(p.acceptance.id).capability_expires_at = new Date(Date.now() - 1).toISOString();
  await assert.rejects(f.controller.accept(p.acceptance.id, p.token, f.consent), { code: 'not_found' }); assert.equal(f.calls.pay, 0);
});

test('ambiguous native submission persists a one-way marker; retries and reads never call pay twice', async () => {
  const f = fixture(); await f.publish(); const p = await f.prepare(); f.controls.payError = true; f.controls.childReadError = true;
  const result = await f.controller.accept(p.acceptance.id, p.token, f.consent);
  assert.equal(result.acceptance.state, 'unknown'); assert.ok(f.acceptances.get(p.acceptance.id).submission_started_at);
  assert.equal(JSON.stringify(result).includes('SECRET_MUST_NOT_LEAK'), false);
  await f.controller.accept(p.acceptance.id, p.token, f.consent); assert.equal(f.calls.pay, 1);
  f.controls.childReadError = false; f.controls.childStatus = 'succeeded';
  assert.equal((await f.controller.read(p.acceptance.id, p.token)).acceptance.state, 'succeeded'); assert.equal(f.calls.pay, 1);
});

test('lost prepare quote response retries exactly the same child request, without charge', async () => {
  const f = fixture(); await f.publish(); f.controls.createTimeout = true;
  await assert.rejects(f.prepare()); const a = [...f.acceptances.values()][0]; assert.equal(a.state, 'preparing');
  const p = await f.prepare(); assert.equal(p.acceptance.id, a.id); assert.equal(f.calls.create, 2);
  assert.equal(f.calls.pay, 0); assert.equal(f.calls.feeEvents.size, 0);
});

test('concurrent acceptance remains one payment even with an isolated nonblocking repository lock', async () => {
  const f = fixture(); await f.publish(); const p = await f.prepare();
  const results = await Promise.allSettled([f.controller.accept(p.acceptance.id, p.token, f.consent), f.controller.accept(p.acceptance.id, p.token, f.consent)]);
  assert.ok(results.some(r => r.status === 'fulfilled')); assert.equal(f.calls.pay, 1);
});

test('retention requires real cancellation customer capability, Premium, adapter capability and explicit acceptance', async () => {
  const f = fixture(); await f.controller.publish({ user: f.user }, f.row, f.flowId, { version: 1 });
  const p = await f.controller.prepare('retention', f.intentId, f.flowId, f.customerToken, {});
  assert.equal(f.calls.retention, 0); assert.equal(p.discountPercent, 15); assert.equal(p.trueOneClick, false);
  assert.equal(JSON.stringify(p).includes(f.customerToken), false);
  await assert.rejects(f.controller.accept(p.acceptance.id, p.token, { accepted: false, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION }));
  const consent = { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION };
  assert.equal((await f.controller.accept(p.acceptance.id, p.token, consent)).acceptance.state, 'succeeded');
  await f.controller.accept(p.acceptance.id, p.token, consent); assert.equal(f.calls.retention, 1); assert.equal(f.calls.pay, 0);
  const disabled = fixture(); disabled.controls.retentionCapability = false;
  await disabled.controller.publish({ user: disabled.user }, disabled.row, disabled.flowId, { version: 1 });
  await assert.rejects(disabled.controller.prepare('retention', disabled.intentId, disabled.flowId, disabled.customerToken, {}), { code: 'customer_retention_unsupported' });
  await assert.rejects(f.controller.prepare('retention', f.intentId, f.flowId, 'wrong-token', {}));
});

test('revoked cancellation intent, Premium downgrade, and foreign provider success cannot apply or prove retention', async () => {
  for (const mutation of [f => { f.intent.status = 'active'; }, f => { f.row.plan = 'standard'; }]) {
    const f = fixture(); await f.controller.publish({ user: f.user }, f.row, f.flowId, { version: 1 });
    const p = await f.controller.prepare('retention', f.intentId, f.flowId, f.customerToken, {}); mutation(f);
    await assert.rejects(f.controller.accept(p.acceptance.id, p.token, { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION }));
    assert.equal(f.calls.retention, 0);
  }
  const f = fixture(); await f.controller.publish({ user: f.user }, f.row, f.flowId, { version: 1 });
  const p = await f.controller.prepare('retention', f.intentId, f.flowId, f.customerToken, {});
  f.retention.readRetention = async () => ({ status: 'succeeded', storeId: randomUUID() });
  assert.equal((await f.controller.accept(p.acceptance.id, p.token, { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION })).acceptance.state, 'review');
});

async function loopback(f, work) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://loopback.invalid');
      const protectedContext = req.headers['x-fixture-merchant'] === 'yes' ? { session: { user: f.user }, row: f.row } : {};
      if (!await f.controller.handle(req, res, url, protectedContext)) { res.writeHead(404); res.end(); }
    } catch (error) { errorResponse(res, error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = async (path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: ENV.APP_ORIGIN }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: response.status, data: await response.json() };
  };
  try { await work(request); } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('loopback public routing enforces exact origin, JSON, expiring bearer and sanitized errors; merchant status requires parent context', async () => {
  const f = fixture(); await f.publish();
  await loopback(f, async request => {
    const path = `/api/customer-upsells/checkouts/${f.originalId}/offers/${f.offerId}/prepare`;
    assert.equal((await request(path, {}, { Origin: 'https://foreign.example.test', 'X-Mulch-Checkout-Token': 'O'.repeat(43) })).status, 403);
    assert.equal((await request(path, { amount: '1' }, { 'X-Mulch-Checkout-Token': 'O'.repeat(43) })).status, 400);
    const prepared = await request(path, {}, { 'X-Mulch-Checkout-Token': 'O'.repeat(43) }); assert.equal(prepared.status, 201);
    const p = prepared.data;
    const accepted = await request(`/api/customer-upsells/acceptances/${p.acceptance.id}/accept`, f.consent, { 'X-Mulch-Upsell-Token': p.token });
    assert.equal(accepted.status, 200); assert.equal(accepted.data.acceptance.state, 'succeeded');
    assert.equal((await request(`/api/stores/${f.row.id}/customer-upsells`)).status, 404);
    assert.equal((await request(`/api/stores/${f.row.id}/customer-upsells`, undefined, { 'X-Fixture-Merchant': 'yes' })).status, 200);
    f.controls.paid = false;
    const blocked = await request(`/api/customer-upsells/checkouts/${f.originalId}/offers`, undefined, { 'X-Mulch-Checkout-Token': 'O'.repeat(43) });
    assert.equal(blocked.status, 503); assert.equal(JSON.stringify(blocked.data).includes('paid store gate'), false);
  });
  assert.ok(f.calls.rates > 0);
});

test('migration is additive/idempotent and never changes shared shopper, fee, privilege or completion schema', () => {
  const sql = readFileSync(new URL('../migrations/011_customer_upsells.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mulch_customer_upsell_acceptances/);
  assert.match(sql, /UNIQUE\(kind,source_id,offer_id\)/); assert.match(sql, /submission_started_at/);
  assert.match(sql, /ON CONFLICT\(version\) DO NOTHING/);
  assert.doesNotMatch(sql, /\b(?:DROP|DELETE FROM|GRANT|TRUNCATE|ALTER TABLE)\b/i);
  assert.match(sql, /Original acceptance, consent and submission marker are immutable/);
});

// These feature tests use synthetic adapters ONLY; no native verification claim.
test('discounted upsell invokes shared createWithOffer and checks exact net goods and discount', async () => {
  const f = fixture(); f.repo.extensionsReady = async () => true;
  f.resources.get(f.offerId).config.discountPercent = 10;
  let selected;
  f.checkout.createWithOffer = async (storeId, input, offer) => {
    selected = offer; const created = await f.checkout.create(storeId, input);
    Object.assign(created.summary, { goodsMinor: '450', originalGoodsMinor: '500', discountMinor: '50', taxMinor: '45', grossMinor: '595' });
    return created;
  };
  await f.publish(); const p = await f.prepare();
  assert.deepEqual(selected, { offerId: f.offerId, offerVersion: 1 });
  assert.equal(p.checkout.checkout.grossMinor, 595); assert.equal(p.checkout.checkout.discountMinor, 50);
  await f.controller.accept(p.acceptance.id, p.token, { ...f.consent, expectedGrossMinor: '595' });
  assert.equal(f.calls.pay, 1); assert.equal(f.calls.feeEvents.size, 1); assert.equal(p.trueOneClick, false);
  const bad = fixture(); bad.repo.extensionsReady = async () => true; bad.resources.get(bad.offerId).config.discountPercent = 10;
  bad.checkout.createWithOffer = bad.checkout.create;
  await bad.publish(); await assert.rejects(bad.prepare(), { code: 'customer_offer_changed' }); assert.equal(bad.calls.pay, 0);
});

function savedFixture() {
  let f; const customer = { genuineCustomer: true, csrf: 'synthetic' }; let savedCalls = 0, authorizationCalls = 0;
  const grant = () => ({ store_id: f.row.id, owner_id: f.row.owner_id, account_id: f.b.accountId, shop_id: f.b.shopId,
    shop_domain: f.b.shopDomain, checkoutId: f.originalId, subject: 'user_SyntheticUpsellBuyer', setupIntentId: 'sint_PreviouslySaved',
    memberId: 'mber_PreviouslySaved', paymentMethodId: 'payt_PreviouslySaved', expiresAt: new Date(Date.now()+600000).toISOString() });
  const extensions = { savedMethodConfigured: true,
    async authorizeSavedMethod(req, purchase, expected) {
      authorizationCalls++; if (req !== customer || f.controls.savedRevoked) throw new Error('mock genuine saved authority denied');
      assert.equal(purchase.row.id, f.originalId); if (expected) assert.equal(expected.paymentMethodId, grant().paymentMethodId);
      return expected ?? grant();
    },
    async paySavedMethod(id, token, proof, verifyBuyer) {
      assert.equal(f.controls.authorityActive, 0); assert.equal(proof.paymentMethodId, 'payt_PreviouslySaved');
      assert.ok([...f.acceptances.values()].find(a => a.child_checkout_id === id).submission_started_at);
      await verifyBuyer(); savedCalls++;
      if (f.controls.payError) throw new Error('SYNTHETIC_SAVED_OUTCOME_LOST_SECRET');
      f.controls.childStatus = 'succeeded'; f.calls.feeEvents.add(id);
      return f.checkout.get(id,token);
    }
  };
  f = fixture({ upsellsProvider: extensions }); f.repo.extensionsReady = async () => true;
  f.prepareSaved = () => f.controller.prepare('post_purchase',f.originalId,f.offerId,'O'.repeat(43),{paymentMode:'saved_card'},customer);
  return { f, customer, savedCalls: () => savedCalls, authorizationCalls: () => authorizationCalls };
}
test('true saved-card branch requires prior verified authority, explicit consent, no fresh token and a durable once-only marker', async () => {
  const { f,customer,savedCalls,authorizationCalls } = savedFixture(); await f.publish(); const p = await f.prepareSaved();
  assert.equal(p.trueOneClick,true); assert.equal(p.requiresBuyerConfirmationToken,false); assert.equal(p.paymentMode,'saved_card');
  assert.equal(p.savedMethodAuthorizationVerified,true); assert.equal(p.requiresGenuineBuyerSignIn,true); assert.equal(p.billing,undefined);
  assert.doesNotMatch(JSON.stringify(p),/payt_|mber_|sint_|PreviouslySaved/); assert.equal(savedCalls(),0);
  const consent = {accepted:true,consentVersion:CUSTOMER_UPSELLS_CONSENT_VERSION,expectedGrossMinor:'650'};
  await assert.rejects(f.controller.accept(p.acceptance.id,p.token,{...consent,confirmationToken:'ctok_WrongMode'},customer),{code:'unknown_field'});
  await assert.rejects(f.controller.accept(p.acceptance.id,p.token,{...consent,accepted:false},customer));
  await assert.rejects(f.controller.accept(p.acceptance.id,p.token,consent,{merchant:true})); assert.equal(savedCalls(),0);
  const result = await f.controller.accept(p.acceptance.id,p.token,consent,customer); assert.equal(result.acceptance.state,'succeeded');
  await f.controller.accept(p.acceptance.id,p.token,consent,customer); await f.controller.read(p.acceptance.id,p.token,customer);
  assert.equal(savedCalls(),1); assert.equal(f.calls.pay,0); assert.equal(f.calls.feeEvents.size,1); assert.ok(authorizationCalls()>3);
  await assert.rejects(f.prepare(),{code:'customer_offer_changed'});
});
test('saved-card lost outcome and prior authorization revocation never fall back or re-charge', async () => {
  const { f,customer,savedCalls } = savedFixture(); await f.publish(); const p = await f.prepareSaved();
  const consent = {accepted:true,consentVersion:CUSTOMER_UPSELLS_CONSENT_VERSION,expectedGrossMinor:'650'};
  f.controls.savedRevoked = true; await assert.rejects(f.controller.accept(p.acceptance.id,p.token,consent,customer)); assert.equal(savedCalls(),0);
  f.controls.savedRevoked = false; f.controls.payError = true; f.controls.childReadError = true;
  const result = await f.controller.accept(p.acceptance.id,p.token,consent,customer); assert.equal(result.acceptance.state,'unknown');
  assert.doesNotMatch(JSON.stringify(result),/SECRET|PreviouslySaved/);
  await f.controller.accept(p.acceptance.id,p.token,consent,customer); assert.equal(savedCalls(),1); assert.equal(f.calls.pay,0);
  f.controls.childReadError = false; f.controls.childStatus = 'succeeded';
  assert.equal((await f.controller.read(p.acceptance.id,p.token,customer)).acceptance.state,'succeeded'); assert.equal(savedCalls(),1);
});
test('saved-card mode is honestly unavailable without default shared saved-method hook and prior authorization', async () => {
  const f = fixture(); await f.publish();
  await assert.rejects(f.controller.prepare('post_purchase',f.originalId,f.offerId,'O'.repeat(43),{paymentMode:'saved_card'},{}),{code:'customer_saved_method_unavailable'});
  assert.equal(f.calls.create+f.calls.pay,0);
  const p = await f.prepare(); assert.equal(p.trueOneClick,false); assert.equal(p.paymentMode,'confirmation_token');
});

test('scoped zero-discount upsell proves original reservation and uses the existing offer-bound creator, never an ordinary cart', async () => {
  for (const reserved of [true, false]) {
    const f = fixture(); let historical = 0, offered = 0;
    const originalSnapshot = new Vault(KEY).open(f.original.snapshot_ciphertext, `mulch-shopper-snapshot:${f.original.id}`);
    const authorization = { async schemaReady() { return true; }, assertAllowed() { assert.fail('Controller never directly charges'); },
      withPayment() { assert.fail('Controller never directly reserves'); }, async assertReserved(input) {
        historical++; assert.equal(input.storeId, f.row.id); assert.equal(input.attemptId, f.attempt.id);
        assert.equal(input.grossMinor, '1000'); assert.equal(input.mode, 'verification');
        assert.equal(input.reviewId, f.original.review_id); assert.equal(input.shippingResourceId, originalSnapshot.review.shipping_resource_id);
        assert.equal(input.shippingVersion, originalSnapshot.review.shipping_version);
        assert.equal(input.accountId, f.original.account_id); assert.equal('operation' in input, false);
        if (!reserved) throw Object.assign(new Error('Unreserved original capture'), { code: 'payment_authorization_attempt_conflict' });
      } };
    f.options.models.fees = { paymentAuthorization: authorization, repository: { paymentAuthorization: authorization } };
    f.checkout.createWithOffer = async (storeId, clean, selector) => { offered++;
      assert.deepEqual(selector, { offerId: f.offerId, offerVersion: 1 }); return f.checkout.create(storeId, clean); };
    const controller = createCustomerUpsells({ ...f.options, env: { ...ENV, WHOP_ENVIRONMENT: 'production',
      MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes', MULCH_TRANSACTION_FEES_ENABLED: 'yes', MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true',
      LIVE_PAYMENT_ACTIVATION_APPROVED: 'true', MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: 'yes' } });
    assert.equal(controller.configured, true);
    await controller.publish({ user: f.user }, f.row, f.offerId, { version: 1, variantId: 'gid://shopify/ProductVariant/12', quantity: 1 });
    const prepared = controller.prepare('post_purchase', f.originalId, f.offerId, 'O'.repeat(43), {});
    if (reserved) { assert.equal((await prepared).acceptance.state, 'prepared'); assert.equal(offered, 1); }
    else { await assert.rejects(prepared, { code: 'payment_authorization_attempt_conflict' }); assert.equal(offered, 0); assert.equal(f.acceptances.size, 0); }
    assert.equal(historical, 1); assert.equal(f.calls.pay, 0); assert.equal(f.calls.orderWrites, 0);
  }
});

test('scoped zero-discount upsell fails closed without operation-aware offer creation or policy schema', async () => {
  for (const mode of ['creator', 'schema']) {
    const f = fixture(); const authorization = { async schemaReady() { return mode !== 'schema'; },
      assertAllowed() { assert.fail('No approval'); }, withPayment() { assert.fail('No reservation'); }, assertReserved() { assert.fail('No original read'); } };
    f.options.models.fees = { paymentAuthorization: authorization, repository: { paymentAuthorization: authorization } };
    if (mode !== 'creator') f.checkout.createWithOffer = () => assert.fail('No quote');
    const controller = createCustomerUpsells({ ...f.options, env: { ...ENV, WHOP_ENVIRONMENT: 'production',
      MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes', MULCH_TRANSACTION_FEES_ENABLED: 'yes', MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true',
      LIVE_PAYMENT_ACTIVATION_APPROVED: 'true', MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: 'yes' } });
    await assert.rejects(controller.publish({ user: f.user }, f.row, f.offerId,
      { version: 1, variantId: 'gid://shopify/ProductVariant/12', quantity: 1 }), { code: 'customer_upsells_unavailable' });
    assert.equal(f.calls.create + f.calls.pay, 0);
  }
});

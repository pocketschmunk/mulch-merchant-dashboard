import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/security.js';
import { validateConfig } from '../src/validation.js';
import { createSubscriberSetup, subscriberPreview, compileSubscriberVariant } from '../src/subscriber-setup.js';

const STORE = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const RESOURCE = '44444444-4444-4444-8444-444444444444';
const PRODUCT = 'gid://shopify/Product/123';
const SHOP = 'gid://shopify/Shop/456';
const PARENT = 'biz_9mMz04b8KEJcd7';
const LEGACY = { name: 'Monthly mulch', cadence: 'monthly', discountPercent: 10, trialDays: 0, productId: PRODUCT };
const PRICED = { ...LEGACY, priceMinor: '10000', currency: 'usd', taxMode: 'exclusive' };
const ROW = { id: STORE, owner_id: OWNER, shop_domain: 'fixture.myshopify.com', plan: 'premium', shop_id: SHOP };
const SESSION = { user: { id: OWNER }, csrfToken: 'synthetic-only' };
const ITEM = { id: RESOURCE, kind: 'subscription-rule', title: 'Monthly mulch', status: 'draft', version: 1,
  config: PRICED, createdAt: '2026-12-04T00:00:00.000Z', updatedAt: '2026-12-04T00:00:00.000Z' };
const BINDING = { storeId: STORE, ownerId: OWNER, shopDomain: ROW.shop_domain, shopId: SHOP,
  parentAccountId: PARENT, accountId: 'biz_fixtureChild', productId: 'prod_fixtureProduct',
  productVerified: true, sameShopifyProductId: PRODUCT };
const coded = code => error => error instanceof AppError && error.code === code;

function fixture(options = {}) {
  const events = [];
  const current = { ...ROW, ...options.row };
  const state = { items: options.items ?? [ITEM], saved: [], paidCalls: 0 };
  const forbidden = () => { throw new Error('Native/provider IO is forbidden in subscriber setup.'); };
  function read(name, row) {
    assert.equal(events.at(-1), 'storeRow', `${name} must follow a fresh paid/Premium store read`);
    assert.equal(row, current, `${name} must use the reread owned row`);
    events.push(name);
  }
  const models = {
    async storeRow(ownerId, storeId) {
      events.push('storeRow'); state.paidCalls++;
      assert.equal(ownerId, OWNER); assert.equal(storeId, STORE);
      if (options.paidError) throw options.paidError;
      if (options.expireAt === state.paidCalls) throw new AppError('not_found', 'Synthetic paid proof expired.', 404);
      return current;
    },
    async resources(row, kind) { read('resources', row); assert.equal(kind, 'subscription-rule'); return state.items; },
    async saveResource(user, storeId, kind, input, id) {
      assert.equal(events.at(-1), 'storeRow'); events.push('saveResource');
      assert.equal(user.id, OWNER); assert.equal(storeId, STORE); assert.equal(kind, 'subscription-rule');
      if (options.saveError) throw options.saveError;
      if (id && (id !== RESOURCE || input.version !== state.items[0].version)) throw new AppError('version_conflict', 'Synthetic stale draft.', 409);
      const item = { ...ITEM, id: id || RESOURCE, title: input.title, config: input.config, version: id ? input.version + 1 : 1 };
      state.saved.push({ user, storeId, kind, input, id }); state.items = [item]; return item;
    }, pool: { query: forbidden, connect: forbidden }
  };
  const connection = { connected: options.connected !== false, shopDomain: ROW.shop_domain,
    sync: { lastSyncedAt: '2026-12-04T12:00:00.000Z', truncated: true },
    shopId: SHOP, raw: { secret: 'do-not-disclose' }, accountId: 'biz_hidden' };
  const shopify = {
    async status(row) { read('shopify.status', row); if (options.shopifyError) throw options.shopifyError; return { ...connection, ...options.connection }; },
    async products(row) {
      read('shopify.products', row);
      return { ...connection, ...options.snapshot, items: options.products ?? [{ id: PRODUCT, title: 'Mulch', status: 'ACTIVE', source: 'shopify-read-only', handle: 'mulch', raw: { secret: 'do-not-disclose' } }] };
    }, sync: forbidden, begin: forbidden, withVerifiedOwnership: forbidden, orders: forbidden
  };
  const merchantOnboarding = {
    async status(row) {
      read('merchantOnboarding.status', row);
      if (options.onboardingError) throw options.onboardingError;
      return { accountCreated: true, verificationApproved: true, state: 'verified', accountId: 'biz_hidden',
        readyForPayments: true, raw: { secret: 'do-not-disclose' }, ...options.onboarding };
    }, connection: forbidden, paymentBinding: forbidden, callback: forbidden
  };
  return { service: createSubscriberSetup({ models, shopify, merchantOnboarding }), state, events, current };
}

test('validation preserves exact legacy five fields and accepts only complete canonical USD price groups', () => {
  assert.deepEqual(validateConfig('subscription-rule', LEGACY, 'premium'), LEGACY);
  assert.deepEqual(validateConfig('subscription-rule', { ...LEGACY, trialDays: 7 }, 'premium'), { ...LEGACY, trialDays: 7 });
  assert.deepEqual(validateConfig('subscription-rule', PRICED, 'premium'), PRICED);
  for (const fields of [{ priceMinor: '10000' }, { currency: 'usd' }, { taxMode: 'inclusive' },
    { priceMinor: '10000', currency: 'usd' }, { priceMinor: '10000', taxMode: 'inclusive' }, { currency: 'usd', taxMode: 'inclusive' }]) {
    assert.throws(() => validateConfig('subscription-rule', { ...LEGACY, ...fields }, 'premium'), coded('invalid_input'));
  }
  for (const priceMinor of ['0', '99', '0100', '+100', '100.00', ' 100', '100000001', 100, null]) {
    assert.throws(() => validateConfig('subscription-rule', { ...PRICED, priceMinor }, 'premium'), coded('invalid_input'));
  }
  for (const change of [{ currency: 'USD' }, { currency: 'eur' }, { taxMode: 'automatic' }, { trialDays: 91 },
    { discountPercent: 1.001 }, { discountPercent: 1.00000000001 }, { priceMinor: '100', discountPercent: 1 }, { discountPercent: 100 }]) {
    assert.throws(() => validateConfig('subscription-rule', { ...PRICED, ...change }, 'premium'), coded('invalid_input'));
  }
  for (const key of ['accountId', 'account_id', 'whopPlanId', 'planId', 'variant_id', 'product_id', 'productVerified',
    'binding', 'app_fee_amount', 'app_fee_percentage', 'initial_price', 'renewal_price', 'additionalInitialChargeMinor',
    'cancelAtPeriodEnd', 'selfServiceRefunds', 'canEnroll', 'readyForPayments', 'apiKey']) {
    assert.throws(() => validateConfig('subscription-rule', { ...PRICED, [key]: 'client-controlled' }, 'premium'), coded('unknown_field'));
  }
  assert.throws(() => validateConfig('subscription-rule', PRICED, 'standard'), coded('premium_required'));
});

test('pure previews use integer basis points, BigInt half-up cents, exact cadences, and zero extra initial charge', () => {
  const original = structuredClone(PRICED);
  assert.deepEqual(subscriberPreview(PRICED), { currency: 'usd', basePriceMinor: '10000', renewalPriceMinor: '9000',
    firstChargeMinor: '9000', billingPeriodDays: 30, taxMode: 'exclusive', additionalInitialChargeMinor: '0',
    trialDays: 0, cancelAtPeriodEnd: true, selfServiceRefunds: false, whopPlanId: null, canEnroll: false });
  assert.deepEqual(PRICED, original);
  for (const [cadence, billingPeriodDays] of [['weekly', 7], ['monthly', 30], ['quarterly', 90]]) {
    const preview = subscriberPreview({ ...PRICED, cadence, priceMinor: '201', discountPercent: 50, taxMode: 'inclusive' });
    assert.equal(preview.renewalPriceMinor, '100'); assert.equal(preview.firstChargeMinor, '100');
    assert.equal(preview.billingPeriodDays, billingPeriodDays); assert.equal(preview.additionalInitialChargeMinor, '0');
  }
  for (const [priceMinor, discountPercent, expected] of [['10005', 33.33, '6670'], ['999', 1.25, '987'],
    ['100000000', 99.99, '10000'], ['100', 0, '100']]) {
    assert.equal(subscriberPreview({ ...PRICED, priceMinor, discountPercent }).renewalPriceMinor, expected);
  }
  assert.throws(() => subscriberPreview(LEGACY), coded('invalid_input'));
});

test('status is an exact sanitized draft view and preserves legacy offers with honest null-preview issues', async () => {
  const legacy = { ...ITEM, id: OTHER, config: { ...LEGACY, trialDays: 7 } };
  const missing = { ...ITEM, config: { ...PRICED, productId: 'gid://shopify/Product/999' } };
  const f = fixture({ items: [ITEM, legacy, missing], products: [
    { id: PRODUCT, title: 'Mulch', status: 'ACTIVE', source: 'shopify-read-only', secret: 'do-not-disclose' },
    { id: PRODUCT, title: 'Duplicate', status: 'ACTIVE', source: 'shopify-read-only' },
    { id: 'gid://shopify/Product/1234', title: 'Draft', status: 'DRAFT', source: 'shopify-read-only' },
    { id: 'gid://shopify/Product/1235', title: 'Untrusted', status: 'ACTIVE', source: 'client' },
    { id: 'gid://shopify/Product/0', title: 'Zero ID', status: 'ACTIVE', source: 'shopify-read-only' },
    { id: 'prod_native', title: 'Native', status: 'ACTIVE', source: 'shopify-read-only' }, null
  ] });
  assert.equal(Object.isFrozen(f.service), true); assert.deepEqual(Object.keys(f.service), ['status', 'save']);
  const result = await f.service.status({ ...ROW, plan: 'standard' }); // stale caller plan is not authority
  assert.deepEqual(Object.keys(result), ['storeId', 'currency', 'shopify', 'products', 'whop', 'offers', 'liveEnrollment', 'message']);
  assert.equal(result.storeId, STORE); assert.equal(result.currency, 'usd'); assert.equal(result.liveEnrollment, false);
  assert.deepEqual(result.products, [{ id: PRODUCT, title: 'Mulch', status: 'ACTIVE' }]);
  assert.deepEqual(result.shopify, { connected: true, shopDomain: ROW.shop_domain, lastSyncedAt: '2026-12-04T12:00:00.000Z', truncated: true });
  assert.deepEqual(result.whop, { accountCreated: true, verificationApproved: true, state: 'verified', readyForSubscriptions: false });
  assert.equal(result.offers[0].item, ITEM); assert.deepEqual(result.offers[0].preview, subscriberPreview(PRICED));
  assert.deepEqual(result.offers[0].issues, []); assert.equal(result.offers[1].item, legacy); assert.equal(result.offers[1].preview, null);
  assert.ok(result.offers[1].issues.some(issue => /price/i.test(issue))); assert.ok(!result.offers[1].issues.some(issue => /unsupported.*trial/i.test(issue)));
  assert.equal(result.offers[2].preview, null); assert.ok(result.offers[2].issues.some(issue => /ACTIVE/.test(issue)));
  assert.match(result.message, /disabled/); assert.doesNotMatch(JSON.stringify(result), /do-not-disclose|biz_hidden|prod_native|shopId|readyForPayments/);
  assert.deepEqual(f.events, ['storeRow', 'shopify.status', 'storeRow', 'shopify.products', 'storeRow', 'merchantOnboarding.status', 'storeRow', 'resources', 'storeRow']);
});

test('unconnected Shopify never reads products and normalized onboarding never leaks raw state or IDs', async () => {
  const f = fixture({ connected: false, connection: { sync: { lastSyncedAt: 'malformed', truncated: 'yes' } },
    onboarding: { state: 'biz_secretState', accountCreated: 'yes', verificationApproved: 'yes' } });
  const result = await f.service.status(ROW);
  assert.deepEqual(result.products, []); assert.equal(f.events.includes('shopify.products'), false);
  assert.deepEqual(result.shopify, { connected: false, shopDomain: ROW.shop_domain, lastSyncedAt: null, truncated: false });
  assert.deepEqual(result.whop, { accountCreated: false, verificationApproved: false, state: 'unconnected', readyForSubscriptions: false });
  assert.equal(result.offers[0].preview, null); assert.doesNotMatch(JSON.stringify(result), /biz_secretState/);
  const wrongShop = fixture({ connection: { shopDomain: 'foreign.myshopify.com' } });
  assert.equal((await wrongShop.service.status(ROW)).shopify.connected, false);
  assert.equal(wrongShop.events.includes('shopify.products'), false);
  const revoked = fixture({ snapshot: { connected: false } });
  assert.deepEqual((await revoked.service.status(ROW)).products, []);
});

test('Premium, owned-store and paid/auth errors fail before reads and are never hidden by status or save', async () => {
  for (const plan of ['standard', 'Premium', undefined]) {
    const f = fixture({ row: { plan } });
    await assert.rejects(f.service.status(ROW), coded('premium_required'));
    await assert.rejects(f.service.save(SESSION, ROW, { title: ITEM.title, config: PRICED }), coded('premium_required'));
    assert.ok(f.events.every(event => event === 'storeRow'));
  }
  for (const row of [{ owner_id: OTHER }, { id: OTHER }]) {
    const f = fixture({ row }); await assert.rejects(f.service.status(ROW), coded('not_found'));
    assert.deepEqual(f.events, ['storeRow']);
  }
  const changed = fixture({ row: { shop_domain: 'changed.myshopify.com' } });
  await assert.rejects(changed.service.status(ROW), coded('subscriber_setup_binding_changed'));
  const unauthenticated = fixture();
  for (const session of [null, { user: { id: OTHER } }]) {
    await assert.rejects(unauthenticated.service.save(session, ROW, { title: ITEM.title, config: PRICED }), coded('unauthenticated'));
  }
  assert.deepEqual(unauthenticated.events, []);
  for (const code of ['not_found', 'subscription_required', 'unauthenticated']) {
    const error = new AppError(code, 'Synthetic access failure.', 403);
    const f = fixture({ paidError: error });
    await assert.rejects(f.service.status(ROW), received => received === error);
    await assert.rejects(f.service.save(SESSION, ROW, { title: ITEM.title, config: PRICED }), received => received === error);
  }
  const expiring = fixture({ expireAt: 3 }); await assert.rejects(expiring.service.status(ROW), coded('not_found'));
  assert.equal(expiring.events.includes('merchantOnboarding.status'), false);
});

test('save delegates only validated Resource fields and existing model version/paid enforcement', async () => {
  const f = fixture();
  const item = await f.service.save(SESSION, ROW, { title: ' First draft ', config: PRICED });
  assert.equal(item.kind, 'subscription-rule'); assert.equal(item.title, 'First draft'); assert.equal(item.version, 1);
  assert.deepEqual(f.state.saved[0].input, { title: 'First draft', config: PRICED }); assert.equal(f.state.saved[0].id, null);
  const updated = await f.service.save(SESSION, ROW, { title: 'Updated', config: { ...PRICED, cadence: 'weekly' }, version: 1 }, RESOURCE);
  assert.equal(updated.version, 2); assert.equal(updated.config.cadence, 'weekly');
  await assert.rejects(f.service.save(SESSION, ROW, { title: 'Stale', config: PRICED, version: 1 }, RESOURCE), coded('version_conflict'));
  assert.equal(f.state.saved.length, 2); assert.equal(f.events.includes('merchantOnboarding.status'), false);
  for (const code of ['premium_required', 'not_found', 'version_conflict', 'subscriber_product_unavailable']) {
    const error = new AppError(code, 'Synthetic atomic model rejection.', 409);
    const denied = fixture({ saveError: error });
    await assert.rejects(denied.service.save(SESSION, ROW, { title: ITEM.title, config: PRICED }), received => received === error);
  }
});

test('new setup saves reject legacy/partial/client fields and unavailable, foreign or malformed snapshot products', async () => {
  for (const config of [LEGACY, { ...LEGACY, priceMinor: '10000' }, { ...PRICED, trialDays: 91 },
    { ...PRICED, productId: 'gid://shopify/Product/0' }, { ...PRICED, accountId: 'biz_client' }]) {
    const f = fixture(); await assert.rejects(f.service.save(SESSION, ROW, { title: ITEM.title, config }));
    assert.equal(f.state.saved.length, 0); assert.equal(f.events.includes('shopify.products'), false);
  }
  for (const input of [{ title: ITEM.title, config: PRICED, version: 1 }, { title: ITEM.title, config: PRICED, binding: BINDING },
    { title: ITEM.title, config: PRICED, whopPlanId: 'plan_client' }]) {
    const f = fixture(); await assert.rejects(f.service.save(SESSION, ROW, input), coded('unknown_field')); assert.equal(f.state.saved.length, 0);
  }
  for (const options of [{ connected: false }, { products: [] }, { products: null, snapshot: { connected: false } },
    { products: [{ id: 'gid://shopify/Product/999', title: 'Foreign', status: 'ACTIVE', source: 'shopify-read-only' }] },
    { products: [{ id: PRODUCT, title: 'Draft', status: 'DRAFT', source: 'shopify-read-only' }] },
    { products: [{ id: PRODUCT, title: 'Untrusted', status: 'ACTIVE', source: 'client' }] },
    { products: [{ id: PRODUCT, title: { raw: true }, status: 'ACTIVE', source: 'shopify-read-only' }] },
    { products: [{ id: PRODUCT, title: 'Archived', status: 'ARCHIVED', source: 'shopify-read-only' }] },
    { snapshot: { shopDomain: 'foreign.myshopify.com' } }]) {
    const f = fixture(options);
    await assert.rejects(f.service.save(SESSION, ROW, { title: ITEM.title, config: PRICED }), coded('subscriber_product_unavailable'));
    assert.equal(f.state.saved.length, 0);
  }
  for (const input of [{ title: ITEM.title, config: PRICED }, { title: ITEM.title, config: PRICED, version: 0 }]) {
    const f = fixture(); await assert.rejects(f.service.save(SESSION, ROW, input, RESOURCE)); assert.equal(f.state.saved.length, 0);
  }
});

test('internal recipe binds the verified child/product, has exact modern fields, stable versioned identity, and no activation', () => {
  const args = { resource: { ...ITEM, store_id: STORE, config: { ...PRICED, name: 'A subscription name that must be cut to thirty characters' } }, store: ROW, binding: BINDING };
  const recipe = compileSubscriberVariant(args);
  assert.deepEqual(recipe.body, { account_id: 'biz_fixtureChild', product_id: 'prod_fixtureProduct', billing_type: 'renewal',
    billing_period: 30, initial_price: 0, renewal_price: 90, currency: 'usd', override_tax_type: 'exclusive',
    title: args.resource.config.name.slice(0, 30), trial_period_days: 0, visibility: 'hidden', release_method: 'buy_now',
    allow_multiple_quantity: false, offer_cancel_discount: false,
    payment_method_configuration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false },
    metadata: { mulch_store_id: STORE, mulch_resource_id: RESOURCE, mulch_resource_version: '1', shopify_product_id: PRODUCT } });
  assert.equal(recipe.body.title.length, 30); assert.equal(recipe.readyForPayments, false); assert.equal(recipe.requiresRenewalFeeVerification, true);
  assert.equal(recipe.idempotencyKey, `mulch-subscriber-variant-v1:${STORE}:${RESOURCE}:1`);
  assert.deepEqual(compileSubscriberVariant(args), recipe);
  assert.notEqual(compileSubscriberVariant({ ...args, resource: { ...args.resource, version: 2 } }).idempotencyKey, recipe.idempotencyKey);
  assert.deepEqual(Object.keys(recipe), ['body', 'idempotencyKey', 'readyForPayments', 'requiresRenewalFeeVerification']);
  for (const [cadence, days] of [['weekly', 7], ['quarterly', 90]]) {
    const next = compileSubscriberVariant({ ...args, resource: { ...args.resource, config: { ...PRICED, cadence, priceMinor: '201', discountPercent: 50 } } });
    assert.equal(next.body.billing_period, days); assert.equal(next.body.initial_price, 0); assert.equal(next.body.renewal_price, 1);
  }
  for (const binding of [null, { ...BINDING, storeId: OTHER }, { ...BINDING, ownerId: OTHER },
    { ...BINDING, shopDomain: 'foreign.myshopify.com' }, { ...BINDING, shopId: 'gid://shopify/Shop/999' },
    { ...BINDING, parentAccountId: 'biz_otherParent' }, { ...BINDING, accountId: PARENT }, { ...BINDING, accountId: 'plan_GcWXKubnKvKib' },
    { ...BINDING, shopId: { toString: () => SHOP } }, { ...BINDING, productId: { toString: () => BINDING.productId } },
    { ...BINDING, productId: 'plan_HchAp18dt8rm5' }, { ...BINDING, productId: PARENT }, { ...BINDING, productId: PRODUCT },
    { ...BINDING, productVerified: false }, { ...BINDING, productVerified: 'true' }, { ...BINDING, sameShopifyProductId: 'gid://shopify/Product/999' }]) {
    assert.throws(() => compileSubscriberVariant({ ...args, binding }), coded('subscriber_binding_invalid'));
  }
  assert.throws(() => compileSubscriberVariant({ ...args, resource: { ...ITEM, store_id: OTHER } }), coded('subscriber_binding_invalid'));
  assert.throws(() => compileSubscriberVariant({ ...args, resource: ITEM }), coded('subscriber_binding_invalid'));
  assert.throws(() => compileSubscriberVariant({ ...args, resource: { ...args.resource, version: 0 } }), coded('invalid_input'));
  assert.throws(() => compileSubscriberVariant({ ...args, resource: { ...args.resource, config: LEGACY } }), coded('invalid_input'));
  assert.throws(() => compileSubscriberVariant({ ...args, store: { ...ROW, plan: 'standard' } }), coded('premium_required'));
  assert.throws(() => compileSubscriberVariant({ ...args, store: { ...ROW, shop_domain: undefined }, binding: { ...BINDING, shopDomain: undefined } }), coded('subscriber_binding_invalid'));
});

test('all setup operations and pure recipes make zero native/network IO and propagate adapter access failures', async () => {
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = () => { networkCalls++; throw new Error('Network forbidden.'); };
  try {
    const f = fixture();
    await f.service.status(ROW); await f.service.save(SESSION, ROW, { title: ITEM.title, config: PRICED });
    subscriberPreview(PRICED); compileSubscriberVariant({ resource: { ...ITEM, store_id: STORE }, store: ROW, binding: BINDING });
    assert.equal(networkCalls, 0);
    for (const field of ['shopifyError', 'onboardingError']) {
      for (const code of ['unauthenticated', 'not_found', 'subscription_required', 'premium_required']) {
        const error = new AppError(code, 'Synthetic adapter access rejection.', 403);
        await assert.rejects(fixture({ [field]: error }).service.status(ROW), received => received === error);
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});

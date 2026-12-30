import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createShopperReview } from '../src/shopper-review.js';
import { SHOPPER_CART_QUERY } from '../src/shopper-checkout.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from '../src/owner-admin.js';

const NOW = Date.now();
const ADMIN = Object.freeze({ id: OWNER_ADMIN_USER_ID, email: OWNER_ADMIN_EMAIL });
const clone = value => structuredClone(value);
test.beforeEach(t => {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Native provider fetch is forbidden in shopper review tests'));
});
const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  assert.doesNotMatch(error.message, /PRIVATE_|Bearer|synthetic-owner@example/);
  return true;
});

function fixture() {
  const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: 'review-fixture.myshopify.com', plan: 'standard', consent: true };
  const binding = { storeId: row.id, ownerId: row.owner_id, shopDomain: row.shop_domain, shopId: 'gid://shopify/Shop/123', accountId: 'biz_SyntheticReview' };
  const shipping = { id: randomUUID(), store_id: row.id, kind: 'shipping', version: 3, status: 'configured',
    config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '500', freeOverMinor: '20000' }] } };
  const input = { storeId: row.id, productId: 'prod_SyntheticReview', taxMode: 'exclusive',
    allowedVariants: ['gid://shopify/ProductVariant/2', 'gid://shopify/ProductVariant/1'],
    shippingResourceId: shipping.id, shippingVersion: shipping.version, expiresAt: new Date(NOW + 3600000).toISOString() };
  const nodes = input.allowedVariants.map(id => ({ __typename: 'ProductVariant', id, taxable: true, requiresComponents: false,
    inventoryItem: { requiresShipping: true }, product: { status: 'ACTIVE', requiresSellingPlan: false, sellingPlanGroups: { nodes: [] } } }));
  const shop = { id: binding.shopId, myshopifyDomain: row.shop_domain, currencyCode: 'USD', taxesIncluded: false, taxShipping: true };
  const product = { id: input.productId, accountId: binding.accountId, taxCodeId: 'ptc_SyntheticReview', collectShippingAddress: true };
  const saved = { id: randomUUID(), store_id: row.id, owner_id: row.owner_id, shop_domain: row.shop_domain, shop_id: binding.shopId,
    account_id: binding.accountId, product_id: input.productId, tax_code_id: product.taxCodeId, tax_mode: input.taxMode,
    allowed_variants: [...input.allowedVariants].sort(), shipping_resource_id: shipping.id, shipping_version: shipping.version,
    expires_at: new Date(NOW + 3600000), approved_by: ADMIN.id, enabled: true, private: 'PRIVATE_REVIEW' };
  const checkout = { storeId: row.id, ownerId: row.owner_id, shopId: binding.shopId, accountId: binding.accountId,
    productId: input.productId, overrideTaxType: input.taxMode, reviewId: saved.id };
  const state = { schema: true, schemaThrows: false, admin: { ...ADMIN, auth_provider: 'email', email_verified_at: new Date(NOW - 1000) },
    reviews: [clone(saved)], shipping: clone(shipping), assertHook: null, productHook: null, nativeHook: null, queryHook: null };
  const calls = { sql: [], authority: [], native: [], provider: [], asserts: 0, connect: 0, release: 0 };
  let transaction;
  const pool = { async query(sql, values = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    calls.sql.push({ sql: q, values: clone(values) });
    if (state.queryHook) await state.queryHook(q, values);
    if (q.startsWith('SELECT to_regclass(')) {
      if (state.schemaThrows) throw new Error('Synthetic schema lookup unavailable');
      return { rows: [{ migrations: 'migrations', reviews: state.schema ? 'reviews' : null,
        checkouts: state.schema ? 'checkouts' : null, limits: state.schema ? 'limits' : null, stores: 'stores', attempts: 'attempts' }] };
    }
    if (q === 'SELECT version FROM mulch_schema_migrations WHERE version=6') return { rows: state.schema ? [{ version: 6 }] : [] };
    if (q.startsWith('SELECT id FROM mulch_users ')) {
      assert.match(q, /^SELECT id FROM mulch_users WHERE id=\$1 AND email=\$2 AND auth_provider='email' AND email_verified_at IS NOT NULL(?: FOR SHARE)?$/);
      if (q.endsWith(' FOR SHARE')) assert.ok(transaction, 'Durable administrator proof is pinned in the approval transaction');
      assert.deepEqual(values, [ADMIN.id, ADMIN.email]);
      const admin = state.admin;
      return { rows: admin && admin.id === values[0] && admin.email === values[1] && admin.auth_provider === 'email' && admin.email_verified_at
        ? [{ id: admin.id }] : [] };
    }
    if (q.startsWith('SELECT * FROM mulch_shopper_checkout_reviews ')) {
      assert.equal(q, 'SELECT * FROM mulch_shopper_checkout_reviews WHERE store_id=$1 AND owner_id=$2 AND shop_domain=$3 AND enabled AND expires_at>clock_timestamp()');
      assert.deepEqual(values, [row.id, row.owner_id, row.shop_domain]);
      return { rows: state.reviews.filter(review => review.store_id === values[0] && review.owner_id === values[1]
        && review.shop_domain === values[2] && review.enabled && new Date(review.expires_at).getTime() > NOW).map(clone) };
    }
    if (q.startsWith('SELECT * FROM mulch_app_resources ')) {
      assert.match(q, /^SELECT \* FROM mulch_app_resources WHERE id=\$1 AND store_id=\$2 AND kind='shipping'(?: FOR SHARE)?$/);
      return { rows: state.shipping?.id === values[0] && state.shipping.store_id === values[1] ? [clone(state.shipping)] : [] };
    }
    if (q === 'BEGIN') { assert.equal(transaction, undefined); transaction = clone(state.reviews); return { rows: [] }; }
    if (q === 'COMMIT') { assert.ok(transaction); transaction = undefined; return { rows: [] }; }
    if (q === 'ROLLBACK') { if (transaction) state.reviews = transaction; transaction = undefined; return { rows: [] }; }
    if (q === 'SELECT id FROM mulch_app_stores WHERE id=$1 FOR UPDATE') {
      assert.ok(transaction); assert.deepEqual(values, [row.id]); return { rows: [{ id: row.id }] };
    }
    if (q === 'UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE store_id=$1 AND enabled') {
      for (const review of state.reviews) if (review.store_id === values[0] && review.enabled) review.enabled = false;
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO mulch_shopper_checkout_reviews ')) {
      assert.ok(transaction, 'Review evidence must be saved durably within an explicit transaction');
      const keys = ['id', 'store_id', 'owner_id', 'shop_domain', 'shop_id', 'account_id', 'product_id', 'tax_code_id', 'tax_mode',
        'allowed_variants', 'shipping_resource_id', 'shipping_version', 'expires_at', 'approved_by'];
      assert.equal(values.length, keys.length);
      const value = { ...Object.fromEntries(keys.map((key, index) => [key, clone(values[index])])), enabled: true };
      state.reviews.push(value); return { rows: [clone(value)] };
    }
    assert.fail(`Unexpected SQL; synthetic review fixture permits no payment/native/billing writes: ${q}`);
  }, async connect() { calls.connect++; return { query: pool.query.bind(pool), release() { calls.release++; } }; } };
  const native = { deadline: NOW + 60000, async read(query, variables) {
    calls.native.push({ query, variables: clone(variables) });
    assert.equal(query, SHOPPER_CART_QUERY);
    if (state.nativeHook) await state.nativeHook();
    return { shop: clone(shop), nodes: clone(nodes) };
  } };
  const provider = { async readProduct(productId, accountId, deadline) {
    calls.provider.push({ productId, accountId, deadline });
    assert.equal(productId, input.productId); assert.equal(accountId, binding.accountId); assert.equal(deadline, native.deadline);
    if (state.productHook) await state.productHook();
    return clone(product);
  } };
  const authority = { async withStore(storeId, work) {
    calls.authority.push(storeId); assert.equal(storeId, row.id);
    return work({ row: clone(row), native, binding: clone(binding), async assertCurrent() {
      calls.asserts++; if (state.assertHook) await state.assertHook(calls.asserts);
      return { binding: clone(binding) };
    } });
  } };
  const review = createShopperReview({ pool, authority, provider, env: { APP_ORIGIN: 'https://shopper.example.test' } });
  return { row, binding, shipping, input, nodes, shop, product, saved, checkout, state, calls, pool, native, provider, authority, review };
}
function noAuthorityOrWrites(f) {
  assert.equal(f.calls.authority.length, 0); assert.equal(f.calls.native.length, 0); assert.equal(f.calls.provider.length, 0);
  assert.equal(f.calls.connect, 0);
  assert.equal(f.calls.sql.some(({ sql }) => /^(INSERT|UPDATE|DELETE|BEGIN)/.test(sql)), false);
}

test('review approve/revoke require exact owner-admin ID and email, not role flags or newly recreated same-email account', async () => {
  for (const user of [null, {}, { ...ADMIN, id: randomUUID() }, { ...ADMIN, email: 'other@example.test' },
    { id: randomUUID(), email: ADMIN.email, role: 'admin', owner_admin_access: true }]) {
    const f = fixture();
    await rejects(f.review.approve(user, f.input), 'shopper_review_admin_required');
    await rejects(f.review.revoke(user, { storeId: f.row.id }), 'shopper_review_admin_required');
    assert.equal(f.calls.sql.length, 0); noAuthorityOrWrites(f);
  }
});

test('exact in-memory admin identity still needs durable exact email-provider verified row for approve/revoke', async () => {
  for (const mutate of [f => { f.state.admin = null; }, f => { f.state.admin.id = randomUUID(); },
    f => { f.state.admin.email = 'changed@example.test'; }, f => { f.state.admin.auth_provider = 'whop'; },
    f => { f.state.admin.email_verified_at = null; }]) {
    const f = fixture(); mutate(f);
    await rejects(f.review.approve(ADMIN, f.input), 'shopper_review_admin_required');
    await rejects(f.review.revoke(ADMIN, { storeId: f.row.id }), 'shopper_review_admin_required');
    assert.equal(f.calls.sql.length, 2); noAuthorityOrWrites(f);
  }
});

test('approved review records exact native store/account/product/tax and pinned shipping but never activates/fabricates payments', async () => {
  const f = fixture(); const originalInput = clone(f.input); const before = clone(f.state.reviews);
  const result = await f.review.approve(ADMIN, f.input);
  assert.deepEqual(f.input, originalInput, 'Approval must not mutate client input');
  assert.equal(result.paymentsActivated, false); assert.equal(result.review.approved, true);
  assert.equal(result.review.accountId, f.binding.accountId); assert.equal(result.review.taxCodeId, f.product.taxCodeId);
  assert.deepEqual(result.review.allowedVariants, [...f.input.allowedVariants].sort());
  assert.equal(result.review.shippingResourceId, f.shipping.id); assert.equal(result.review.shippingVersion, f.shipping.version);
  assert.equal(f.state.reviews[0].enabled, false); assert.equal(f.state.reviews.length, before.length + 1);
  const durable = f.state.reviews.at(-1);
  assert.equal(durable.owner_id, f.row.owner_id); assert.equal(durable.approved_by, ADMIN.id);
  assert.equal(durable.shop_domain, f.binding.shopDomain); assert.equal(durable.shop_id, f.binding.shopId);
  assert.equal(durable.product_id, f.input.productId);
  assert.equal(f.calls.connect, 1); assert.equal(f.calls.release, 1); assert.equal(f.calls.asserts, 2);
  assert.deepEqual(f.calls.native[0].variables, { ids: [...f.input.allowedVariants].sort() });
  assert.equal(f.calls.provider.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|owner_id|approved_by|payment_id|clientSecret|paidUntil/);
  assert.equal(f.calls.sql.some(({ sql }) => /^(INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:mulch_fee_|mulch_merchant_|mulch_entitlements|mulch_billing)/.test(sql)), false);
});

test('review never accepts caller account/readiness/approval/tax-code claims or duplicate variants', async () => {
  for (const extra of [{ accountId: 'biz_Foreign' }, { readyForPayments: true }, { approved: true }, { approvedBy: ADMIN.id }, { taxCodeId: 'ptc_Fake' }]) {
    const f = fixture();
    await rejects(f.review.approve(ADMIN, { ...f.input, ...extra }), 'unknown_field'); noAuthorityOrWrites(f);
  }
  const f = fixture();
  await rejects(f.review.approve(ADMIN, { ...f.input, allowedVariants: [f.input.allowedVariants[0], f.input.allowedVariants[0]] }), 'invalid_input');
  noAuthorityOrWrites(f);
});

test('missing schema safely reports no saved review and denies approve/revoke/verify without native calls or fabrication', async () => {
  for (const failure of ['absent', 'lookup-error']) {
    const f = fixture(); f.state.schema = false; f.state.schemaThrows = failure === 'lookup-error';
    assert.equal(await f.review.current(f.row), null);
    const status = await f.review.status(f.row, ADMIN);
    assert.equal(status.sourceImplemented, true); assert.equal(status.schemaReady, false); assert.equal(status.review, null);
    assert.equal(status.canApprove, true, 'Admin identity is not schema installation or payment readiness');
    assert.equal(status.paymentsActivated, undefined); assert.equal(status.readyForPayments, undefined);
    assert.match(status.message, /does not activate payments/);
    await rejects(f.review.approve(ADMIN, f.input), 'shopper_schema_required');
    await rejects(f.review.revoke(ADMIN, { storeId: f.row.id }), 'shopper_schema_required');
    await rejects(f.review.verify(f.row, f.checkout, f.binding), 'shopper_review_required');
    assert.equal(f.calls.sql.some(({ sql }) => sql.includes('FROM mulch_shopper_checkout_reviews')), false);
    noAuthorityOrWrites(f);
  }
});

test('verify emits only current exact persisted owner-admin review proof and rechecks durable admin', async () => {
  const f = fixture();
  const proof = await f.review.verify(f.row, f.checkout, f.binding);
  assert.deepEqual(proof, { approved: true, storeId: f.row.id, ownerId: f.row.owner_id, shopId: f.binding.shopId,
    accountId: f.binding.accountId, productId: f.input.productId, reference: `shopper-review:${f.saved.id}`, expiresAt: f.saved.expires_at.toISOString() });
  assert.ok(Object.isFrozen(proof)); assert.doesNotMatch(JSON.stringify(proof), /PRIVATE_|allowedVariants|shippingResource|approved_by|payment/);
  f.state.admin.email_verified_at = null;
  await rejects(f.review.verify(f.row, f.checkout, f.binding), 'shopper_review_required');
  noAuthorityOrWrites(f);
});

test('verify rejects absent/expired/disabled/foreign/forged reviews even when checkout claims approval', async () => {
  const mutations = [f => { f.state.reviews = []; }, f => { f.state.reviews[0].enabled = false; },
    f => { f.state.reviews[0].expires_at = new Date(NOW); }, f => { f.state.reviews[0].approved_by = randomUUID(); },
    f => { f.state.reviews[0].store_id = randomUUID(); }, f => { f.state.reviews[0].owner_id = randomUUID(); },
    f => { f.state.reviews[0].shop_domain = 'foreign.myshopify.com'; }, f => { f.state.reviews[0].account_id = 'biz_Foreign'; },
    f => { f.state.reviews[0].shop_id = 'gid://shopify/Shop/999'; }, f => { f.state.reviews[0].product_id = 'prod_Foreign'; },
    f => { f.state.reviews[0].tax_mode = 'inclusive'; }, f => { f.checkout.storeId = randomUUID(); },
    f => { f.checkout.ownerId = randomUUID(); }, f => { f.checkout.accountId = 'biz_Foreign'; },
    f => { f.checkout.shopId = 'gid://shopify/Shop/999'; }, f => { f.checkout.reviewId = randomUUID(); }];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f); f.checkout.approved = true; f.checkout.readyForPayments = true;
    await rejects(f.review.verify(f.row, f.checkout, f.binding), 'shopper_review_required'); noAuthorityOrWrites(f);
  }
  const f = fixture(); f.state.reviews.push(clone(f.saved));
  await rejects(f.review.verify(f.row, f.checkout, f.binding), 'shopper_review_required'); noAuthorityOrWrites(f);
});

test('revoke disables only target durable review; stale caller identity and later verify cannot restore it', async () => {
  const f = fixture(); const foreign = { ...clone(f.saved), id: randomUUID(), store_id: randomUUID() };
  f.state.reviews.push(foreign);
  assert.deepEqual(await f.review.revoke(ADMIN, { storeId: f.row.id }), { revoked: true, paymentsActivated: false });
  assert.equal(f.state.reviews[0].enabled, false); assert.equal(f.state.reviews[1].enabled, true);
  await rejects(f.review.verify(f.row, f.checkout, f.binding), 'shopper_review_required');
  f.state.admin = null;
  await rejects(f.review.revoke(ADMIN, { storeId: f.row.id }), 'shopper_review_admin_required');
  assert.equal(f.calls.provider.length, 0); assert.equal(f.calls.native.length, 0); assert.equal(f.calls.connect, 0);
  assert.equal(f.calls.sql.filter(({ sql }) => sql.startsWith('UPDATE ')).length, 1);
});

test('approve refuses wrong native shop/account/product, unsupported catalog/tax or unpinned shipping before saving review', async () => {
  const mutations = [f => { f.shop.id = 'gid://shopify/Shop/999'; }, f => { f.shop.myshopifyDomain = 'foreign.myshopify.com'; },
    f => { f.shop.currencyCode = 'EUR'; }, f => { f.shop.taxesIncluded = true; }, f => { f.nodes[0].taxable = false; },
    f => { f.nodes[0].inventoryItem.requiresShipping = false; }, f => { f.nodes[0].requiresComponents = true; },
    f => { f.nodes[0].product.requiresSellingPlan = true; }, f => { f.nodes[0].product.status = 'DRAFT'; },
    f => { f.product.accountId = 'biz_Foreign'; }, f => { f.product.id = 'prod_Foreign'; }, f => { f.product.collectShippingAddress = false; },
    f => { f.state.shipping.version++; }, f => { f.state.shipping.status = 'disabled'; }];
  for (const mutate of mutations) {
    const f = fixture(); const before = clone(f.state.reviews); mutate(f);
    await rejects(f.review.approve(ADMIN, f.input), 'shopper_review_required');
    assert.deepEqual(f.state.reviews, before); assert.equal(f.calls.connect, 0);
  }
  const f = fixture(); f.shop.taxShipping = false;
  await rejects(f.review.approve(ADMIN, f.input), 'shopper_shipping_tax_unsupported'); assert.equal(f.calls.connect, 0);
});

test('explicitly reviewed draft shipping is approved only at its pinned resource version/configuration', async () => {
  const f = fixture(); f.state.shipping.status = 'draft';
  const result = await f.review.approve(ADMIN, f.input);
  assert.equal(result.review.approved, true); assert.equal(result.paymentsActivated, false);
  assert.equal(result.review.shippingResourceId, f.shipping.id); assert.equal(result.review.shippingVersion, f.shipping.version);
  assert.equal(f.state.shipping.status, 'draft', 'Review does not fabricate a merchant activation status');
});

test('approval rechecks current binding and shipping inside transaction and rolls back on changed evidence', async () => {
  for (const kind of ['binding', 'shipping']) {
    const f = fixture(); const before = clone(f.state.reviews);
    if (kind === 'binding') f.state.assertHook = count => { if (count === 2) f.binding.accountId = 'biz_Foreign'; };
    else f.state.queryHook = q => { if (q.endsWith("kind='shipping' FOR SHARE")) f.state.shipping.config.zones[0].rateMinor = '999'; };
    await rejects(f.review.approve(ADMIN, f.input), 'shopper_review_required');
    assert.deepEqual(f.state.reviews, before); assert.equal(f.calls.connect, 1); assert.equal(f.calls.release, 1);
    assert.ok(f.calls.sql.some(({ sql }) => sql === 'ROLLBACK'));
    assert.equal(f.calls.sql.some(({ sql }) => sql.startsWith('INSERT INTO mulch_shopper_checkout_reviews')), false);
  }
});

test('approval cannot durably publish owner-admin evidence after admin verification is revoked during provider await', async () => {
  const f = fixture(); const before = clone(f.state.reviews);
  f.state.productHook = () => { f.state.admin.email_verified_at = null; };
  await assert.rejects(f.review.approve(ADMIN, f.input), error => ['shopper_review_admin_required', 'shopper_review_required'].includes(error.code));
  assert.deepEqual(f.state.reviews, before);
});

test('approval refuses Whop connected accounts whose tax_remitted_by is none and allows whop or self', async () => {
  const denied = fixture(); const before = clone(denied.state.reviews);
  denied.binding.taxRemittedBy = 'none';
  await rejects(denied.review.approve(ADMIN, denied.input), 'shopper_tax_remitter_required');
  assert.deepEqual(denied.state.reviews, before); assert.equal(denied.calls.connect, 0);
  for (const mode of ['whop', 'self']) {
    const ok = fixture(); ok.binding.taxRemittedBy = mode;
    const result = await ok.review.approve(ADMIN, ok.input);
    assert.equal(result.review.approved, true);
  }
});

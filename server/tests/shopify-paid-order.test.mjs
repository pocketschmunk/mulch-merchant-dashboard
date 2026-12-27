import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import { createShopify } from '../src/shopify.js';
import { createProvider, SHOP_QUERY, PRODUCTS_QUERY, ORDER_CREATE_MUTATION, tokenPair, shopIdentity, grantedScopes, paidOrderVariables } from '../src/shopify-provider.js';
import { SCOPES, PAID_ORDER_SCOPES, REQUESTED_SCOPES, REQUESTED_PAID_ORDER_SCOPES, TEST_SHOP, shopifyConfiguration, encryptToken, decryptToken, opaque } from '../src/shopify-security.js';
import { merchantUse } from '../src/shopify-merchant-apps.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { AppError } from '../src/security.js';
import { ShopperOrderIssue, orderIssue, safeOrderIssue, verifyNativeOrder } from '../src/shopper-order-contract.js';

const BASE = Date.now(); let now = BASE;
const variables = () => ({ order: { currency: 'USD', sourceIdentifier: 'synthetic-reference', lineItems: [{ variantId: 'gid://shopify/ProductVariant/4', quantity: 1 }] },
  options: { inventoryBehaviour: 'DECREMENT_OBEYING_POLICY', sendReceipt: false, sendFulfillmentReceipt: false } });
const rejected = (promise, code) => assert.rejects(promise, error => {
  assert.ok(error instanceof AppError); assert.equal(error.code, code); assert.doesNotMatch(error.message, /PRIVATE|@|ciphertext|Bearer/); return true;
});
test.beforeEach(t => {
  now = BASE; t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Real provider I/O is forbidden'));
  t.mock.method(net.Socket.prototype, 'connect', () => assert.fail('Real DB/network I/O is forbidden'));
});

function fixture({ enabled = 'true', merchantApps = false, refresh = false } = {}) {
  const env = { APP_ORIGIN: 'https://merchant.example.test', SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: merchantApps ? 'paid-owned' : TEST_SHOP,
    SHOPIFY_MERCHANT_APPS_ENABLED: merchantApps ? 'yes' : undefined, MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: enabled,
    MULCH_SHOPIFY_CLIENT_ID: 'fixture-global-client-1111', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-global-secret-1111',
    MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const bound = { checkoutId: randomUUID(), attemptId: randomUUID(), paymentId: 'pay_Fixture123', storeId: randomUUID(), ownerId: randomUUID(),
    shopDomain: TEST_SHOP, shopId: 'gid://shopify/Shop/123', accountId: 'biz_Fixture123' };
  const config = shopifyConfiguration(env), scopes = config.scopes;
  const state = {
    checkout: { id: bound.checkoutId, store_id: bound.storeId, owner_id: bound.ownerId, provider: 'whop', environment: 'production',
      parent_account_id: MERCHANT_WHOP_PARENT, account_id: bound.accountId, product_id: 'prod_Fixture123', shop_id: bound.shopId,
      gross_minor: '1120', tax_minor: '120', command_hash: 'a'.repeat(64), expires_at: new Date(BASE - 86400000) },
    attempt: { id: bound.attemptId, store_id: bound.storeId, command_key: `mulch-checkout-${bound.checkoutId}`, request_hash: 'a'.repeat(64),
      order_reference: `mulch-checkout:${bound.checkoutId}`, payment_id: bound.paymentId, gross_minor: '1120', tax_minor: '120',
      status: 'pending', counted_at: new Date(BASE - 60000) },
    store: { id: bound.storeId, owner_id: bound.ownerId, shop_domain: bound.shopDomain, paid_until: new Date(BASE - 86400000), consent: false },
    fee: { id: bound.storeId, merchant_id: bound.ownerId, shop_domain: bound.shopDomain, account_id: bound.accountId, product_id: 'prod_Fixture123' },
    account: { store_id: bound.storeId, owner_id: bound.ownerId, parent_account_id: MERCHANT_WHOP_PARENT, external_id: `mulch-store:${bound.storeId}`,
      shop_domain: bound.shopDomain, shop_id: bound.shopId, account_id: bound.accountId, state: 'bound' },
    current: { store_id: bound.storeId, owner_id: bound.ownerId, shop_domain: bound.shopDomain, shop_id: bound.shopId, status: 'connected', generation: 7,
      scopes: [...scopes], access_expires_at: new Date(BASE + (refresh ? 10000 : 3600000)), refresh_expires_at: new Date(BASE + 86400000),
      active_merchant_generation: merchantApps ? 5 : undefined, merchant_client_id: merchantApps ? 'fixture-merchant-client-1111' : undefined },
    hook: null, nativeHook: null, response: null, nativeScopes: null, refreshScopes: null
  };
  const credential = { owner_id: bound.ownerId, client_id: state.current.merchant_client_id, generation: state.current.active_merchant_generation };
  const use = name => merchantApps ? merchantUse(credential, name) : name;
  if (merchantApps) state.current.merchant_secret_ciphertext = encryptToken(config.key, 'PRIVATE_MERCHANT_SECRET', bound.shopDomain, bound.storeId, use('client-secret'));
  state.current.access_ciphertext = encryptToken(config.key, 'PRIVATE_ACCESS', bound.shopDomain, bound.storeId, use('access'));
  state.current.refresh_ciphertext = encryptToken(config.key, 'PRIVATE_REFRESH', bound.shopDomain, bound.storeId, use('refresh'));
  const calls = { sql: [], native: [], models: 0, release: 0, connect: 0 };
  const pool = { async query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim(); calls.sql.push(q); if (state.hook) await state.hook(q);
    if (/^SELECT pg_try_advisory_lock/.test(q)) return { rows: [{ acquired: true }] };
    if (/^SELECT pg_advisory_unlock/.test(q)) return { rows: [{}] };
    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(q)) return { rows: [] };
    if (q.startsWith('SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=4)')) return { rows: [{ ready: true, inherited: true }] };
    if (q.startsWith('SELECT c.active_merchant_generation')) return { rows: [] };
    if (q.includes('FROM mulch_shopify_connections')) return { rows: state.current ? [structuredClone(state.current)] : [] };
    if (q.startsWith("UPDATE mulch_shopify_connections SET shop_id=$2,status='connected'")) {
      Object.assign(state.current, { access_ciphertext: params[2], refresh_ciphertext: params[3], access_expires_at: params[4], refresh_expires_at: params[5], scopes: params[6] });
      return { rows: [], rowCount: 1 };
    }
    for (const [table, key] of [['mulch_shopper_checkouts', 'checkout'], ['mulch_fee_attempts', 'attempt'], ['mulch_app_stores', 'store'], ['mulch_fee_stores', 'fee'], ['mulch_merchant_whop_accounts', 'account']]) {
      if (q.includes(`FROM ${table} `)) return { rows: state[key] ? [structuredClone(state[key])] : [] };
    }
    assert.fail(`Unauthorized SQL: ${q}`);
  }, async connect() { calls.connect++; return { query: pool.query.bind(pool), release() { calls.release++; } }; } };
  const models = { async storeRow() { calls.models++; assert.fail('Paid completion must not require active SaaS entitlement or synthesized browser session'); } };
  const transport = {
    async oauth(shop, body) {
      calls.native.push('refresh'); assert.equal(body.refresh_token, 'PRIVATE_REFRESH'); assert.equal(shop, bound.shopDomain);
      if (state.nativeHook) await state.nativeHook('refresh');
      return { access_token: 'PRIVATE_ROTATED_ACCESS', refresh_token: 'PRIVATE_ROTATED_REFRESH', expires_in: 3600, refresh_token_expires_in: 86400,
        scope: (state.refreshScopes || scopes).join(',') };
    },
    async graphql({ shop, accessToken, query, variables: input, apiVersion }) {
      assert.equal(shop, bound.shopDomain); assert.match(accessToken, /^PRIVATE_/); assert.equal(apiVersion, '2026-10');
      const kind = query === SHOP_QUERY ? 'identity' : query === ORDER_CREATE_MUTATION ? 'create' : 'read';
      calls.native.push(kind); if (state.nativeHook) await state.nativeHook(kind, input);
      if (kind === 'identity') return { data: { shop: { id: state.current.shop_id, myshopifyDomain: state.current.shop_domain },
        currentAppInstallation: { accessScopes: (state.nativeScopes || state.current.scopes).map(handle => ({ handle })) } } };
      if (kind === 'create') return state.response || { data: { orderCreate: { order: { id: 'gid://shopify/Order/456', name: '#Fixture', unexpected: 'PRIVATE_DO_NOT_EXPOSE' }, userErrors: [] } } };
      return { data: { products: { nodes: [] } } };
    }
  };
  const shopify = createShopify({ pool, env, models, transport });
  return { bound, config, env, state, calls, pool, models, transport, use, shopify, run: work => shopify.withPaidOrderOwnership(bound, work) };
}

test('genuine native proof mismatch keeps only its server-owned classification through paid ownership', async () => {
  for (const merchantApps of [false, true]) {
    const f = fixture({ merchantApps }); let original;
    await assert.rejects(f.run(() => {
      try { verifyNativeOrder({ id: 'gid://shopify/Order/1', billingAddress: null, shippingAddress: null }, { order: {} }); }
      catch (error) {
        original = error;
        Object.assign(error, { message: 'PRIVATE@example.test Bearer PRIVATE', stack: 'PRIVATE_STACK', cause: new Error('PRIVATE_CAUSE'),
          userData: { address: 'PRIVATE_ADDRESS' }, providerResponse: 'PRIVATE_BODY' });
        throw error;
      }
    }), error => {
      assert.ok(error instanceof ShopperOrderIssue); assert.notEqual(error, original);
      assert.equal(error.orderIssue, 'native_proof_mismatch'); assert.equal(error.message, 'Shopper order requires reconciliation.');
      assert.deepEqual(Object.keys(error), ['orderIssue']); assert.equal(error.userData, undefined); assert.equal(error.cause, undefined);
      assert.doesNotMatch(String(error.stack) + JSON.stringify(error), /PRIVATE|@|Bearer/); return true;
    });
    assert.deepEqual(f.calls.native, ['identity']); assert.equal(f.calls.release, f.calls.connect);
  }
});

test('closed shared orderIssue factory remains compatible with all original server classifications', async () => {
  const codes = ['capture_pending', 'capture_review', 'identity_mismatch', 'snapshot_mismatch', 'refund_review',
    'native_access_unavailable', 'native_lookup_unavailable', 'native_lookup_ambiguous', 'native_proof_mismatch',
    'native_outcome_unknown', 'native_rejected', 'development_store_blocked', 'native_identity_mismatch'];
  for (const code of codes) {
    const original = orderIssue(code); assert.ok(original instanceof Error);
    const f = fixture(); await assert.rejects(f.run(() => { throw original; }), error => {
      assert.ok(error instanceof ShopperOrderIssue); assert.notEqual(error, original); assert.equal(error.orderIssue, code); return true;
    });
    assert.throws(() => { original.orderIssue = 'PRIVATE'; }, TypeError);
  }
  for (const code of [undefined, null, {}, 'PRIVATE@example.test', 'native_proof_mismatch ', 'toString']) {
    assert.throws(() => orderIssue(code), error => error instanceof TypeError && !error.message.includes('PRIVATE'));
    assert.throws(() => new ShopperOrderIssue(code), TypeError);
  }
});

test('unbranded, spoofed and arbitrary callback errors are sanitized even with recognized orderIssue strings', async () => {
  const throwingGetter = Object.defineProperty(new Error('PRIVATE_EMAIL@example.test'), 'orderIssue', { get() { assert.fail('Untrusted classification getter'); } });
  const errors = [new Error('PRIVATE ordinary callback failure'), Object.assign(new Error('PRIVATE native mismatch'), { orderIssue: 'native_proof_mismatch', userData: 'PRIVATE' }),
    Object.assign(new Error('PRIVATE arbitrary classification'), { orderIssue: 'PRIVATE@example.test' }),
    { orderIssue: 'native_lookup_ambiguous', message: 'PRIVATE', userData: 'PRIVATE' },
    Object.assign(Object.create(ShopperOrderIssue.prototype), { orderIssue: 'native_proof_mismatch', message: 'PRIVATE' }),
    throwingGetter, null, undefined, 'PRIVATE'];
  for (const original of errors) {
    assert.equal(safeOrderIssue(original), null);
    const f = fixture(); await assert.rejects(f.run(() => { throw original; }), error => {
      assert.ok(error instanceof AppError); assert.equal(error.code, 'shopify_provider_unavailable');
      assert.equal(error.orderIssue, undefined); assert.equal(error.userData, undefined);
      assert.doesNotMatch(String(error.stack) + JSON.stringify(error), /PRIVATE|@/); return true;
    });
    assert.deepEqual(f.calls.native, ['identity']); assert.equal(f.calls.release, f.calls.connect);
  }
});

test('only exact true requests paid writes plus history; readonly native policy still denies writes', async () => {
  for (const enabled of [undefined, '', 'false', 'yes', 'TRUE', true]) {
    const f = fixture({ enabled });
    // An undefined option uses the fixture default; explicitly remove env field.
    const config = shopifyConfiguration({ ...f.env, MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: enabled });
    assert.deepEqual(config.scopes, REQUESTED_SCOPES); assert.equal(config.orderWriteRequested, false);
    const adapter = createShopify({ pool: f.pool, env: { ...f.env, MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: enabled }, models: f.models, transport: f.transport });
    await rejected(adapter.withPaidOrderOwnership(f.bound, async () => assert.fail()), 'shopify_order_write_disabled'); assert.deepEqual(f.calls.native, []);
  }
  const f = fixture(); assert.deepEqual(f.config.scopes, REQUESTED_PAID_ORDER_SCOPES);
  const pair = { access_token: 'synthetic', refresh_token: 'synthetic', expires_in: 3600, refresh_token_expires_in: 86400, scope: PAID_ORDER_SCOPES.join(',') };
  assert.throws(() => tokenPair(pair), { code: 'shopify_scope_invalid' }); assert.deepEqual(tokenPair(pair, PAID_ORDER_SCOPES).scopes, PAID_ORDER_SCOPES);
  for (const scopes of [SCOPES, [...PAID_ORDER_SCOPES, 'write_products'], [...PAID_ORDER_SCOPES, 'write_orders']]) assert.throws(() => grantedScopes(scopes, PAID_ORDER_SCOPES), { code: 'shopify_scope_invalid' });
  const data = { shop: { id: f.bound.shopId, myshopifyDomain: TEST_SHOP }, currentAppInstallation: { accessScopes: PAID_ORDER_SCOPES.map(handle => ({ handle })) } };
  assert.throws(() => shopIdentity(data, TEST_SHOP), { code: 'shopify_scope_invalid' }); assert.equal(shopIdentity(data, TEST_SHOP, PAID_ORDER_SCOPES).id, f.bound.shopId);
});

test('paid mode accepts only the explicit write grant with optional implied read handle and preserves native handles', () => {
  const canonical = ['read_products', 'write_orders'];
  for (const handles of [canonical, [...canonical].reverse(), PAID_ORDER_SCOPES]) {
    const expected = PAID_ORDER_SCOPES.filter(scope => handles.includes(scope));
    for (const input of [handles, handles.join(','), handles.join(', ')]) {
      assert.deepEqual(grantedScopes(input, PAID_ORDER_SCOPES), expected);
      assert.throws(() => grantedScopes(input), { code: 'shopify_scope_invalid' });
    }
    const pair = { access_token: 'synthetic', refresh_token: 'synthetic', expires_in: 3600, refresh_token_expires_in: 86400, scope: handles.join(',') };
    assert.deepEqual(tokenPair(pair, PAID_ORDER_SCOPES).scopes, expected);
    assert.throws(() => tokenPair(pair), { code: 'shopify_scope_invalid' });
    const data = { shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: TEST_SHOP }, currentAppInstallation: { accessScopes: handles.map(handle => ({ handle })) } };
    assert.deepEqual(shopIdentity(data, TEST_SHOP, PAID_ORDER_SCOPES).scopes, expected);
    assert.throws(() => shopIdentity(data, TEST_SHOP), { code: 'shopify_scope_invalid' });
  }
  for (const input of [null, [], SCOPES, ['write_orders'], ['read_products'], ['read_orders', 'write_orders'],
    [...canonical, 'write_orders'], [...canonical, 'write_products'], [...canonical, 'read_customers'],
    [...canonical, undefined], [...canonical, ''], [...canonical, null], [...canonical, ,]]) {
    assert.throws(() => grantedScopes(input, PAID_ORDER_SCOPES), { code: 'shopify_scope_invalid' });
  }
});

test('captured-order ownership accepts either native representation without widening the saved or live grant', async () => {
  for (const saved of [['read_products', 'write_orders'], PAID_ORDER_SCOPES, ['read_products', 'write_orders', 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
    for (const native of [['read_products', 'write_orders'], PAID_ORDER_SCOPES, ['read_products', 'write_orders', 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
      const f = fixture({ merchantApps: true }); f.state.current.scopes = [...saved]; f.state.nativeScopes = [...native];
      await f.run(capability => capability.read(PRODUCTS_QUERY, {}));
      assert.deepEqual(f.calls.native, ['identity', 'read']);
      assert.deepEqual(f.state.current.scopes, saved);
    }
  }
});

test('canonical write grant survives guarded refresh and persists only returned native handles', async () => {
  for (const saved of [['read_products', 'write_orders'], PAID_ORDER_SCOPES, ['read_products', 'write_orders', 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
    for (const native of [['read_products', 'write_orders'], PAID_ORDER_SCOPES, ['read_products', 'write_orders', 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
      const f = fixture({ refresh: true, merchantApps: true }); f.state.current.scopes = [...saved];
      f.state.refreshScopes = ['read_products', 'write_orders']; f.state.nativeScopes = [...native];
      await f.run(capability => capability.read(PRODUCTS_QUERY, {}));
      assert.deepEqual(f.calls.native, ['refresh', 'identity', 'read']);
      assert.deepEqual(f.state.current.scopes, ['read_products', 'write_orders']);
      assert.equal(f.state.current.active_merchant_generation, 5);
    }
  }
});

test('begin returns opt-in indicator only for explicit configured order consent and requests exactly configured scopes', async () => {
  for (const enabled of ['false', 'true']) {
    const f = fixture({ enabled }); const session = { user: { id: f.bound.ownerId }, csrfToken: opaque() };
    f.models.storeRow = async () => ({ ...f.state.store });
    const original = f.pool.query;
    f.pool.query = async (sql, params) => {
      if (sql.includes('mulch_auth_sessions')) return { rows: [{ expires_at: new Date(BASE + 3600000) }] };
      if (/^(INSERT|UPDATE|DELETE)/.test(sql.trim())) return { rows: [] };
      return original(sql, params);
    };
    const response = await f.shopify.begin(session, f.state.store);
    assert.equal(response.orderWriteRequested, enabled === 'true' ? true : undefined);
    assert.equal(new URL(response.url).searchParams.get('scope'), (enabled === 'true' ? REQUESTED_PAID_ORDER_SCOPES : REQUESTED_SCOPES).join(','));
  }
});

test('server capability completes expired captured checkout with no sessions or SaaS checks and no token exposure', async () => {
  for (const merchantApps of [false, true]) {
    const f = fixture({ merchantApps }); let escaped;
    const result = await f.run(async native => {
      escaped = native; assert.ok(Object.isFrozen(native));
      assert.deepEqual(Object.keys(native).sort(), ['createOrder', 'deadline', 'read', 'recordExternalRefund', 'shop', 'shopId']);
      assert.doesNotMatch(JSON.stringify(native), /PRIVATE|token|ciphertext|client_id/);
      await native.read(PRODUCTS_QUERY, { after: null });
      const result = await native.createOrder(variables());
      await rejected(native.recordExternalRefund({}), 'shopify_order_write_used');
      await rejected(native.createOrder(variables()), 'shopify_order_write_used'); return result;
    });
    assert.equal(result.order.id, 'gid://shopify/Order/456'); assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    assert.deepEqual(f.calls.native, ['identity', 'read', 'create']); assert.equal(f.calls.models, 0);
    assert.equal(f.calls.sql.some(q => /auth_sessions|entitlements|billing_checks|^(INSERT|UPDATE|DELETE)/.test(q)), false);
    await rejected(escaped.read(PRODUCTS_QUERY, {}), 'shopify_sync_deadline'); await rejected(escaped.createOrder(variables()), 'shopify_sync_deadline');
    await rejected(escaped.recordExternalRefund({}), 'shopify_sync_deadline');
    assert.equal(f.calls.release, f.calls.connect);
  }
});

test('all durable checkout, capture, account, amount and order-reference mismatches fail closed', async () => {
  const mutations = [
    f => { f.state.checkout = null; }, f => { f.state.checkout.owner_id = randomUUID(); }, f => { f.state.checkout.store_id = randomUUID(); },
    f => { f.state.checkout.account_id = 'biz_Foreign'; }, f => { f.state.checkout.shop_id = 'gid://shopify/Shop/999'; },
    f => { f.state.checkout.environment = 'sandbox'; }, f => { f.state.checkout.parent_account_id = 'biz_Foreign'; },
    f => { f.state.checkout.command_hash = 'b'.repeat(64); }, f => { f.state.attempt.counted_at = null; },
    f => { f.state.attempt.payment_id = 'pay_Foreign'; }, f => { f.state.attempt.gross_minor = '999'; }, f => { f.state.attempt.tax_minor = '119'; },
    f => { f.state.attempt.order_reference = 'foreign'; }, f => { f.state.attempt.command_key = 'foreign'; }, f => { f.state.attempt.store_id = randomUUID(); },
    f => { f.state.store.owner_id = randomUUID(); }, f => { f.state.store.shop_domain = 'foreign.myshopify.com'; },
    f => { f.state.fee.account_id = 'biz_Foreign'; }, f => { f.state.fee.merchant_id = randomUUID(); }, f => { f.state.fee.product_id = 'prod_Foreign'; },
    f => { f.state.account.account_id = 'biz_Foreign'; }, f => { f.state.account.owner_id = randomUUID(); }, f => { f.state.account.shop_id = 'gid://shopify/Shop/999'; },
    f => { f.state.account.state = 'blocked'; }, f => { f.state.account.parent_account_id = 'biz_Foreign'; }
  ];
  for (const mutate of mutations) { const f = fixture(); mutate(f); await rejected(f.run(async () => assert.fail()), 'shopify_paid_order_binding_invalid'); assert.deepEqual(f.calls.native, []); }
});

test('scope/native identity mismatch and revoked active connection are rejected', async () => {
  for (const mutate of [f => { f.state.current.scopes = [...SCOPES]; }, f => { f.state.nativeScopes = [...SCOPES]; },
    f => { f.state.nativeScopes = [...PAID_ORDER_SCOPES, 'write_products']; }]) {
    const f = fixture(); mutate(f); await rejected(f.run(async () => assert.fail()), 'shopify_scope_invalid');
  }
  for (const mutate of [f => { f.state.current.status = 'uninstalled'; }, f => { f.state.current.owner_id = randomUUID(); },
    f => { f.state.current.shop_domain = 'foreign.myshopify.com'; }, f => { f.state.current.shop_id = 'gid://shopify/Shop/999'; },
    f => { f.state.current.active_merchant_generation = null; }]) {
    const f = fixture({ merchantApps: true }); mutate(f); await rejected(f.run(async () => assert.fail()), 'shopify_reauthorization_required');
  }
});

test('fresh final guard rejects owner/domain/account and connection/app generation changes immediately before mutation', async () => {
  for (const [mutate, code] of [
    [f => { f.state.store.owner_id = randomUUID(); }, 'shopify_paid_order_binding_invalid'],
    [f => { f.state.store.shop_domain = 'foreign.myshopify.com'; }, 'shopify_paid_order_binding_invalid'],
    [f => { f.state.account.account_id = 'biz_Foreign'; }, 'shopify_paid_order_binding_invalid'],
    [f => { f.state.current.generation++; }, 'shopify_reauthorization_required'],
    [f => { f.state.current.active_merchant_generation++; }, 'shopify_reauthorization_required'],
    [f => { f.state.current.merchant_client_id = 'foreign-client-id'; }, 'shopify_reauthorization_required'],
    [f => { f.state.current.merchant_secret_ciphertext = 'PRIVATE_CHANGED'; }, 'shopify_reauthorization_required']
  ]) { const f = fixture({ merchantApps: true }); await rejected(f.run(native => { mutate(f); return native.createOrder(variables()); }), code); assert.equal(f.calls.native.includes('create'), false); }
});

test('rotating offline token refresh retains app generation and validates refreshed scopes without browser auth', async () => {
  const f = fixture({ refresh: true, merchantApps: true }); await f.run(native => native.createOrder(variables()));
  assert.deepEqual(f.calls.native, ['refresh', 'identity', 'create']);
  assert.equal(decryptToken(f.config.key, f.state.current.access_ciphertext, f.bound.shopDomain, f.bound.storeId, f.use('access')), 'PRIVATE_ROTATED_ACCESS');
  assert.equal(f.state.current.active_merchant_generation, 5);
  const mismatch = fixture({ refresh: true }); mismatch.state.refreshScopes = [...SCOPES];
  await rejected(mismatch.run(async () => assert.fail()), 'shopify_scope_invalid'); assert.deepEqual(mismatch.calls.native, ['refresh']);
  const changed = fixture({ refresh: true, merchantApps: true }); changed.state.nativeHook = kind => { if (kind === 'refresh') changed.state.current.active_merchant_generation++; };
  await rejected(changed.run(async () => assert.fail()), 'shopify_reauthorization_required');
});

test('expired and escaped callbacks plus mixed/unbounded reads cannot reach Shopify', async () => {
  const f = fixture(); await f.run(async native => {
    for (const query of ['mutation Bad { orderCreate { id } }', 'query Good { shop { id } } mutation Bad { orderCreate { id } }', 'x'.repeat(20001)]) {
      await rejected(native.read(query, {}), 'shopify_checkout_read_invalid');
    }
    await rejected(native.read(PRODUCTS_QUERY, { x: 'x'.repeat(32769) }), 'shopify_checkout_read_invalid');
    await rejected(native.read(PRODUCTS_QUERY, []), 'shopify_checkout_read_invalid');
  }); assert.deepEqual(f.calls.native, ['identity']);
  const expired = fixture(); await rejected(expired.run(async native => { now = BASE + 24001; await native.createOrder(variables()); }), 'shopify_sync_deadline');
  now = BASE; const late = fixture(); late.state.nativeHook = kind => { if (kind === 'read') now = BASE + 24001; };
  await rejected(late.run(native => native.read(PRODUCTS_QUERY, {})), 'shopify_sync_deadline');
});

test('orderCreate accepts only exact enforced options and no fulfillment creation/status', async () => {
  for (const change of [v => { v.query = 'mutation Arbitrary'; }, v => { v.options.sendReceipt = true; },
    v => { v.options.sendFulfillmentReceipt = true; }, v => { v.options.inventoryBehaviour = 'BYPASS'; },
    v => { v.options.extra = true; }, v => { v.order.fulfillment = {}; }, v => { v.order.fulfillmentStatus = 'FULFILLED'; },
    v => { v.order.fulfillments = []; }, v => { v.order.note = 'x'.repeat(131073); }]) {
    const v = variables(); change(v); assert.throws(() => paidOrderVariables(v), { code: 'shopify_order_input_invalid' });
  }
  const f = fixture(); let count = 0;
  f.state.nativeHook = async kind => { if (kind === 'create') { count++; throw new Error('PRIVATE timeout after commit'); } };
  await rejected(f.run(native => native.createOrder(variables())), 'shopify_order_outcome_unknown'); assert.equal(count, 1);
});

test('parallel order calls reserve exactly one mutation before awaits and reads have a finite operation budget', async () => {
  const f = fixture();
  await f.run(async native => {
    const results = await Promise.allSettled([native.createOrder(variables()), native.createOrder(variables())]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const failure = results.find(result => result.status === 'rejected');
    assert.equal(failure.reason.code, 'shopify_order_write_used');
  });
  assert.equal(f.calls.native.filter(kind => kind === 'create').length, 1);
  const bounded = fixture();
  await bounded.run(async native => {
    for (let count = 0; count < 16; count++) await native.read(PRODUCTS_QUERY, {});
    await rejected(native.read(PRODUCTS_QUERY, {}), 'shopify_checkout_read_invalid');
  });
  assert.equal(bounded.calls.native.filter(kind => kind === 'read').length, 16);
});

test('mutation throttles, network failures, malformed outcomes and native validation errors are single-attempt and sanitized', async () => {
  const cases = [
    [{ errors: [{ message: 'PRIVATE throttle', extensions: { code: 'THROTTLED' } }] }, 'shopify_order_outcome_unknown'],
    [{ errors: { networkStatusCode: 503, message: 'PRIVATE transport' } }, 'shopify_order_outcome_unknown'],
    [{ data: { orderCreate: null } }, 'shopify_order_outcome_unknown'],
    [{ data: { orderCreate: { order: null, userErrors: [] } } }, 'shopify_order_outcome_unknown'],
    [{ data: { orderCreate: { userErrors: [{ message: 'PRIVATE missing order outcome' }] } } }, 'shopify_order_outcome_unknown'],
    [{ data: { orderCreate: { order: { id: 'gid://shopify/Order/1' }, userErrors: [{ message: 'PRIVATE partial' }] } } }, 'shopify_order_outcome_unknown']
  ];
  for (const [response, code] of cases) { const f = fixture(); f.state.response = response; await rejected(f.run(native => native.createOrder(variables())), code); assert.equal(f.calls.native.filter(k => k === 'create').length, 1); }
});

test('definite native userErrors return only a generic rejection; successful nested projections drop unexpected private data', async () => {
  const f = fixture();
  f.state.response = { data: { orderCreate: { order: null, userErrors: [{ field: ['PRIVATE_EMAIL'], message: 'PRIVATE@example.test rejected', code: 'PRIVATE_VALUE' }] } } };
  const result = await f.run(native => native.createOrder(variables()));
  assert.equal(result.order, null); assert.equal(result.userErrors.length, 1); assert.doesNotMatch(JSON.stringify(result), /PRIVATE|@/);
  assert.equal(f.calls.native.filter(k => k === 'create').length, 1);
  const success = fixture();
  success.state.response = { data: { orderCreate: { order: { id: 'gid://shopify/Order/7', totalPriceSet: { shopMoney: { amount: '11.20', currencyCode: 'USD', token: 'PRIVATE' }, token: 'PRIVATE' } }, userErrors: [] } } };
  assert.deepEqual(await success.run(native => native.createOrder(variables())), { order: { id: 'gid://shopify/Order/7', totalPriceSet: { shopMoney: { amount: '11.20', currencyCode: 'USD' } } }, userErrors: [] });
});

test('official SDK mutation transport has zero retries even on 429, 5xx or lost response', async t => {
  const provider = createProvider({ orderWriteRequested: true });
  for (const status of [429, 503, 'timeout']) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls++; assert.equal(url, `https://${TEST_SHOP}/admin/api/2026-10/graphql.json`);
      assert.equal(JSON.parse(init.body).query, ORDER_CREATE_MUTATION);
      if (status === 'timeout') throw new Error('PRIVATE response lost');
      return new Response(JSON.stringify({ errors: 'PRIVATE' }), { status, headers: { 'content-type': 'application/json' } });
    });
    await rejected(provider.createOrder(TEST_SHOP, 'PRIVATE_SYNTHETIC_TOKEN', variables(), BASE + 24000), 'shopify_order_outcome_unknown'); assert.equal(calls, 1);
  }
});

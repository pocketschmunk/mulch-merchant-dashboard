import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createApp } from '../src/app.js';
import { ShopperWhopProvider } from '../src/shopper-whop.js';
import { shopperSummary, shopperResult } from '../src/shopper-routes.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { AppError } from '../src/security.js';

// Only the explicitly injected fake fetch and the loopback HTTP test server may
// be used. No process.env, native credential, provider account or database exists.
test.beforeEach(t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Native fetch is forbidden in shopper route tests'));
});
const ORIGIN = 'https://shopper.example.test';
const ACCOUNT = 'biz_SyntheticShopper';
const PRODUCT = 'prod_SyntheticPhysical';
const TOKEN = 'ctok_SyntheticCard';
const LOCATION = Object.freeze({ country: 'US', state: 'CA', postal_code: '94105', city: 'San Francisco', line1: '99 Synthetic Street', line2: 'Unit 2' });
const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  assert.doesNotMatch(error.message, /SYNTHETIC_PAYMENT_KEY|99 Synthetic|ctok_Synthetic|PRIVATE_PROVIDER/);
  return true;
});

function whopFixture(extraEnv = {}) {
  const env = { APP_ORIGIN: ORIGIN, WHOP_ENVIRONMENT: 'production', WHOP_PLATFORM_ACCOUNT_ID: MERCHANT_WHOP_PARENT,
    WHOP_API_KEY: 'SYNTHETIC_PAYMENT_KEY_ONLY', MULCH_MERCHANT_WHOP_API_KEY: 'SYNTHETIC_ONBOARDING_KEY_ONLY',
    MULCH_BILLING_API_KEY: 'SYNTHETIC_BILLING_KEY_ONLY', ...extraEnv };
  const state = { status: 200, body: null, headers: {}, hook: null };
  const calls = [];
  const product = { id: PRODUCT, account: { id: ACCOUNT }, visibility: 'visible',
    product_tax_code: { id: 'ptc_SyntheticPhysical' }, collect_shipping_address: true, private: 'PRIVATE_PROVIDER' };
  const token = { id: TOKEN, object: 'confirmation_token', status: 'pending', expires_at: new Date(Date.now() + 60000).toISOString(),
    payment_method_preview: { type: 'card', category: 'card' }, billing_address: { ...LOCATION }, private: 'PRIVATE_PROVIDER' };
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.method, 'GET', 'Read adapter must never POST, create or charge');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (state.hook) return state.hook(url, options);
    const body = state.body ?? (url.includes('/confirmation_tokens/') ? token : product);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: state.status, headers: state.headers });
  };
  return { env, state, calls, product, token, provider: new ShopperWhopProvider(env, fetcher), deadline: () => Date.now() + 1000 };
}

test('Whop product and confirmation reads pin exact paths, account query and independent API dates', async () => {
  const f = whopFixture();
  const product = await f.provider.readProduct(PRODUCT, ACCOUNT, f.deadline());
  assert.deepEqual(product, { id: PRODUCT, accountId: ACCOUNT, taxCodeId: 'ptc_SyntheticPhysical', collectShippingAddress: true });
  assert.ok(Object.isFrozen(product));
  const token = await f.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, f.deadline());
  assert.deepEqual(token, { id: TOKEN, expiresAt: f.token.expires_at });
  assert.ok(Object.isFrozen(token));
  assert.deepEqual(f.calls.map(call => call.url), [
    `https://api.whop.com/api/v1/products/${PRODUCT}`,
    `https://api.whop.com/api/v1/confirmation_tokens/${TOKEN}?account_id=${ACCOUNT}`
  ]);
  assert.deepEqual(f.calls.map(call => call.options.headers['Api-Version-Date']), ['2026-12-03-3', '2026-11-25']);
  for (const { options } of f.calls) {
    assert.deepEqual(Object.keys(options).sort(), ['headers', 'method', 'redirect', 'signal']);
    assert.equal(options.headers.Authorization, `Bearer ${f.env.WHOP_API_KEY}`);
    assert.equal(options.headers.Accept, 'application/json');
    assert.equal(options.signal.aborted, false);
  }
  assert.doesNotMatch(JSON.stringify({ product, token }), /PRIVATE_PROVIDER|billing_address|payment_method_preview|Bearer/);
});

test('explicit product-only review reads work with the charge environment disabled and enable nothing else', async () => {
  const f = whopFixture({ WHOP_ENVIRONMENT: 'disabled', MULCH_SHOPPER_PRODUCT_REVIEW_READS_ENABLED: 'true',
    MULCH_SHOPPER_CHECKOUT_ENABLED: 'false', MULCH_TRANSACTION_FEES_ENABLED: 'false', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false',
    TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false' });
  const before = structuredClone(f.provider.env);
  assert.equal(f.provider.readConfigured(), false, 'The flag never configures general shopper reads');
  assert.equal((await f.provider.readProduct(PRODUCT, ACCOUNT, f.deadline())).id, PRODUCT);
  await rejects(f.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, f.deadline()), 'shopper_provider_unavailable');
  for (const path of ['/accounts', '/payments', `/products/${PRODUCT}?account_id=${ACCOUNT}`, '/products/prod_Synthetic/../accounts']) {
    await rejects(f.provider.shopperRead(path, f.deadline()), 'shopper_provider_unavailable');
  }
  for (const operation of [() => f.provider.quote({}, 'synthetic'), () => f.provider.createPayment({}, 'synthetic'),
    () => f.provider.payment('pay_Synthetic'), () => f.provider.createAccount({ country: 'US' }), () => f.provider.link(ACCOUNT, ORIGIN)]) {
    await rejects(operation(), 'provider_disabled');
  }
  assert.equal(f.calls.length, 1, 'Only the single exact product GET is permitted');
  assert.equal(f.calls[0].url, `https://api.whop.com/api/v1/products/${PRODUCT}`);
  assert.deepEqual(f.provider.env, before, 'All payment gates and credentials remain unchanged');
});

test('product-only review opt-in never accepts sandbox, invalid modes, missing consent or reused keys', async () => {
  for (const env of [{ WHOP_ENVIRONMENT: 'sandbox' }, { WHOP_ENVIRONMENT: 'unknown' },
    { WHOP_ENVIRONMENT: 'disabled', MULCH_SHOPPER_PRODUCT_REVIEW_READS_ENABLED: undefined },
    { WHOP_ENVIRONMENT: 'disabled', MULCH_SHOPPER_PRODUCT_REVIEW_READS_ENABLED: 'false' },
    { WHOP_ENVIRONMENT: 'disabled', WHOP_API_KEY: 'SYNTHETIC_ONBOARDING_KEY_ONLY' },
    { WHOP_ENVIRONMENT: 'disabled', WHOP_API_KEY: 'SYNTHETIC_BILLING_KEY_ONLY' },
    { WHOP_ENVIRONMENT: 'disabled', WHOP_PLATFORM_ACCOUNT_ID: ACCOUNT }]) {
    const f = whopFixture({ MULCH_SHOPPER_PRODUCT_REVIEW_READS_ENABLED: 'true', ...env });
    await rejects(f.provider.readProduct(PRODUCT, ACCOUNT, f.deadline()), 'shopper_provider_unavailable');
    assert.equal(f.calls.length, 0);
  }
});

test('Whop reads require dedicated production key/root and reject arbitrary paths, parent target or expired deadline before fake I/O', async () => {
  for (const env of [{ WHOP_ENVIRONMENT: 'sandbox' }, { WHOP_ENVIRONMENT: 'disabled' },
    { WHOP_PLATFORM_ACCOUNT_ID: ACCOUNT }, { WHOP_API_KEY: 'short' },
    { WHOP_API_KEY: 'SYNTHETIC_ONBOARDING_KEY_ONLY' }, { WHOP_API_KEY: 'SYNTHETIC_BILLING_KEY_ONLY' }]) {
    const f = whopFixture(env);
    await rejects(f.provider.readProduct(PRODUCT, ACCOUNT, f.deadline()), 'shopper_provider_unavailable');
    assert.equal(f.calls.length, 0);
  }
  const f = whopFixture();
  for (const path of ['/accounts', '/payments', `/products/${PRODUCT}?account_id=${ACCOUNT}`, `/confirmation_tokens/${TOKEN}`, '/products/prod_Synthetic/../accounts']) {
    await rejects(f.provider.shopperRead(path, f.deadline()), 'shopper_provider_unavailable');
  }
  await rejects(f.provider.readProduct(PRODUCT, MERCHANT_WHOP_PARENT, f.deadline()), 'shopper_provider_unavailable');
  await rejects(f.provider.verifyToken(TOKEN, MERCHANT_WHOP_PARENT, LOCATION, f.deadline()), 'shopper_provider_unavailable');
  await rejects(f.provider.readProduct(PRODUCT, ACCOUNT, Date.now() - 1), 'shopper_provider_unavailable');
  assert.equal(f.calls.length, 0);
});

test('product proof uses nested account.id and native tax-code ID, never legacy/client identity claims', async () => {
  const mutations = [value => { value.id = 'prod_Foreign'; }, value => { value.account.id = 'biz_Foreign'; },
    value => { delete value.account; value.account_id = ACCOUNT; }, value => { value.account = ACCOUNT; },
    value => { delete value.product_tax_code; value.tax_code_id = 'ptc_SyntheticPhysical'; },
    value => { value.product_tax_code.id = 'unverified'; }, value => { value.visibility = 'archived'; },
    value => { value.collect_shipping_address = 'true'; }];
  for (const mutate of mutations) {
    const f = whopFixture(); mutate(f.product);
    await rejects(f.provider.readProduct(PRODUCT, ACCOUNT, f.deadline()), 'shopper_product_not_verified');
    assert.equal(f.calls.length, 1);
  }
});

test('confirmation token must be matching, unexpired, pending and both card type/category', async () => {
  for (const mutate of [value => { value.id = 'ctok_Foreign'; }, value => { value.object = 'payment_method'; },
    value => { value.status = 'used'; }, value => { value.status = 'succeeded'; },
    value => { value.expires_at = new Date(Date.now() - 1).toISOString(); }, value => { value.expires_at = 'not-a-date'; },
    value => { value.payment_method_preview.type = 'bank_account'; }, value => { value.payment_method_preview.category = 'wallet'; },
    value => { delete value.billing_address; }]) {
    const f = whopFixture(); mutate(f.token);
    await rejects(f.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, f.deadline()), 'shopper_token_invalid');
  }
});

test('apple_pay and google_pay wallet tokens are accepted only when MULCH_EXPRESS_WALLETS_VERIFIED=yes while shop_pay and paypal remain rejected', async () => {
  for (const walletType of ['apple_pay', 'google_pay']) {
    const blocked = whopFixture();
    blocked.token.payment_method_preview = { id: null, type: walletType, category: 'wallet', display_name: walletType };
    await rejects(blocked.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, blocked.deadline()), 'shopper_token_invalid');

    const allowed = whopFixture({ MULCH_EXPRESS_WALLETS_VERIFIED: 'yes' });
    allowed.token.payment_method_preview = { id: null, type: walletType, category: 'wallet', display_name: walletType };
    const verified = await allowed.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, allowed.deadline());
    assert.equal(verified.id, TOKEN);
  }
  for (const bad of [{ type: 'shop_pay', category: 'wallet' }, { type: 'paypal_express', category: 'wallet' }, { type: 'apple_pay', category: 'card' }]) {
    const f = whopFixture({ MULCH_EXPRESS_WALLETS_VERIFIED: 'yes' });
    f.token.payment_method_preview = { id: null, ...bad, display_name: bad.type };
    await rejects(f.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, f.deadline()), 'shopper_token_invalid');
  }
});

test('wrong-account token is rejected through exact native account_id query and cannot fall back to another account', async () => {
  const f = whopFixture();
  f.state.hook = async url => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.size, 1);
    assert.equal(parsed.searchParams.get('account_id'), 'biz_Foreign');
    return new Response(JSON.stringify({ error: { code: 'not_found', private: 'PRIVATE_PROVIDER' } }), { status: 404 });
  };
  await rejects(f.provider.verifyToken(TOKEN, 'biz_Foreign', LOCATION, f.deadline()), 'shopper_provider_unavailable');
  assert.equal(f.calls.length, 1, 'No second lookup, alternate account or replacement token is permitted');
});

test('confirmation location must match country, state and postal code without inferred/defaulted fields', async () => {
  for (const field of ['country', 'state', 'postal_code']) {
    const f = whopFixture(); f.token.billing_address[field] = 'foreign';
    await rejects(f.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, f.deadline()), 'shopper_token_location_mismatch');
    const missing = whopFixture(); delete missing.token.billing_address[field];
    await rejects(missing.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, missing.deadline()), 'shopper_token_location_mismatch');
  }
});

test('confirmation token rejects a changed full billing location even within the same country/state/postal code', async () => {
  for (const field of ['city', 'line1', 'line2']) {
    const f = whopFixture(); f.token.billing_address[field] = 'Different synthetic location';
    await rejects(f.provider.verifyToken(TOKEN, ACCOUNT, LOCATION, f.deadline()), 'shopper_token_location_mismatch');
  }
});

test('Whop read failures, malformed/nonobject bodies, oversize responses and late responses fail closed', async () => {
  for (const mutate of [f => { f.state.status = 503; }, f => { f.state.body = '{invalid'; }, f => { f.state.body = '[]'; },
    f => { f.state.body = 'null'; }, f => { f.state.headers = { 'content-length': '524289' }; },
    f => { f.state.body = JSON.stringify({ oversized: 'x'.repeat(524289) }); },
    f => { f.state.hook = () => { throw new Error('PRIVATE_PROVIDER'); }; }]) {
    const f = whopFixture(); mutate(f);
    await rejects(f.provider.readProduct(PRODUCT, ACCOUNT, f.deadline()), 'shopper_provider_unavailable');
  }
  const f = whopFixture(); const deadline = Date.now() + 5;
  f.state.hook = async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    return new Response(JSON.stringify(f.product));
  };
  await rejects(f.provider.readProduct(PRODUCT, ACCOUNT, deadline), 'shopper_provider_unavailable');
});

function appFixture() {
  const storeId = randomUUID(), checkoutId = randomUUID(), foreignCheckoutId = randomUUID();
  const capability = 'S'.repeat(43);
  const calls = { auth: 0, csrf: 0, entitlements: 0, rateLimit: [], storeInfo: [], create: [], authorize: [], get: [], pay: [] };
  const row = { id: checkoutId, account_id: ACCOUNT, owner_id: randomUUID(), snapshot_ciphertext: 'PRIVATE_SNAPSHOT', capability_hash: 'PRIVATE_HASH' };
  const result = { id: checkoutId, status: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString(),
    action: { clientSecret: 'SYNTHETIC_SCOPED_3DS', private: 'PRIVATE_ACTION' }, payment: { private: 'PRIVATE_PAYMENT' },
    summary: { currency: 'usd', storeName: 'Synthetic Physical Store', goodsMinor: '246', shippingMinor: '50', taxMinor: '24', grossMinor: '320',
      addedBuyerFeeMinor: '0', private: 'PRIVATE_SUMMARY', billing: LOCATION,
      items: [{ variantId: 'gid://shopify/ProductVariant/1', title: 'Synthetic physical item', quantity: 2, unitPriceMinor: '123', private: 'PRIVATE_ITEM' }] } };
  const checkout = { configured: true,
    async rateLimit(...args) { calls.rateLimit.push(args); },
    async storeInfo(id) { calls.storeInfo.push(id); return { storeName: result.summary.storeName, schemaReady: true, paymentsEnabled: true }; },
    async create(id, body) { calls.create.push({ id, body }); return { ...structuredClone(result), token: capability, checkoutUrl: `${ORIGIN}/checkout/shopper/${checkoutId}#token=${capability}` }; },
    async authorize(id, token) {
      calls.authorize.push({ id, token });
      if (id !== checkoutId || token !== capability) throw new AppError('not_found', 'Checkout not found.', 404);
      return structuredClone(row);
    },
    async get(id, token) { calls.get.push({ id, token }); return structuredClone(result); },
    async pay(id, token, body) { calls.pay.push({ id, token, body }); return structuredClone(result); } };
  const forbidden = () => assert.fail('Merchant/database/native operation is forbidden for synthetic public shopper requests');
  const pool = { query: forbidden, connect: forbidden };
  const auth = { configured: true, async session() { calls.auth++; return null; }, handle: forbidden,
    verifyCsrf() { calls.csrf++; return false; } };
  const entitlements = { async access() { calls.entitlements++; forbidden(); }, refresh: forbidden };
  const server = createApp({ pool, env: { APP_ORIGIN: ORIGIN, WHOP_ENVIRONMENT: 'disabled' }, auth, entitlements,
    shopperCheckout: checkout, shopperReview: { status: forbidden, approve: forbidden, revoke: forbidden },
    shopperProvider: { readProduct: forbidden, verifyToken: forbidden }, shopperAuthority: { withStore: forbidden },
    shopify: {}, merchantOnboarding: {}, transactionFees: {}, subscriberSetup: {} });
  return { storeId, checkoutId, foreignCheckoutId, capability, calls, row, result, checkout, server,
    storePath: `/api/shopper/stores/${storeId}`, checkoutPath: `/api/shopper/checkouts/${checkoutId}` };
}
async function withApp(f, work) {
  await new Promise((resolve, reject) => { f.server.once('error', reject); f.server.listen(0, '127.0.0.1', resolve); });
  const request = (path, { method = 'GET', origin, token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: f.server.address().port, path, method, headers: {
      ...(origin !== undefined ? { Origin: origin } : {}), ...(token !== undefined ? { 'X-Mulch-Checkout-Token': token } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(Buffer.concat(chunks).toString()) }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
  try { return await work(request); }
  finally { f.server.closeAllConnections(); await new Promise(resolve => f.server.close(resolve)); }
}
const publicOnly = f => {
  assert.equal(f.calls.auth, 0, 'Public shopper routes must precede merchant session authentication');
  assert.equal(f.calls.csrf, 0, 'Shopper capability is not a merchant CSRF/session');
  assert.equal(f.calls.entitlements, 0);
};

test('actual createApp serves public shopper GETs without merchant authentication, Origin, cookies or CSRF', async () => {
  const f = appFixture();
  await withApp(f, async request => {
    const info = await request(f.storePath);
    assert.equal(info.status, 200); assert.equal(info.data.storeName, f.result.summary.storeName);
    assert.equal(info.data.paymentAccountId, undefined);
    const status = await request(f.checkoutPath, { token: f.capability, headers: { Cookie: 'invalid-merchant-session', 'X-CSRF-Token': 'not-merchant-csrf' } });
    assert.equal(status.status, 200); assert.equal(status.data.status, 'pending');
    assert.equal(status.headers['cache-control'], 'private, no-store');
    assert.equal(status.headers['referrer-policy'], 'no-referrer');
    assert.equal(status.headers['access-control-allow-origin'], undefined);
  });
  publicOnly(f); assert.equal(f.calls.get.length, 1);
  assert.ok(f.calls.rateLimit.every(([bucket]) => /^(peer:127\.0\.0\.1:|checkout:)/.test(bucket)));
});

test('actual createApp requires exact Origin for both public POSTs before body/rate-limit/merchant auth, but no merchant CSRF', async () => {
  const f = appFixture();
  await withApp(f, async request => {
    for (const path of [`${f.storePath}/checkouts`, `${f.checkoutPath}/pay`]) {
      for (const origin of [undefined, 'null', 'https://foreign.example.test', `${ORIGIN}/`, `${ORIGIN}:443`, 'https://SHOPPER.example.test']) {
        const response = await request(path, { method: 'POST', origin, token: f.capability, body: { confirmationToken: TOKEN } });
        assert.equal(response.status, 403); assert.equal(response.data.error, 'csrf_invalid');
      }
    }
    assert.equal(f.calls.rateLimit.length, 0); assert.equal(f.calls.authorize.length, 0); assert.equal(f.calls.create.length, 0); assert.equal(f.calls.pay.length, 0);
    const createBody = { requestId: randomUUID(), items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 2 }] };
    const created = await request(`${f.storePath}/checkouts`, { method: 'POST', origin: ORIGIN, body: createBody });
    assert.equal(created.status, 201); assert.equal(created.data.token, f.capability);
    assert.deepEqual(f.calls.create, [{ id: f.storeId, body: createBody }]);
    const paid = await request(`${f.checkoutPath}/pay`, { method: 'POST', origin: ORIGIN, token: f.capability, body: { confirmationToken: TOKEN } });
    assert.equal(paid.status, 200); assert.equal(paid.data.clientSecret, 'SYNTHETIC_SCOPED_3DS');
    assert.deepEqual(f.calls.pay, [{ id: f.checkoutId, token: f.capability, body: { confirmationToken: TOKEN } }]);
  });
  publicOnly(f);
});

test('actual createApp rejects all shopper query parameters and requires capability in token header, not URL/body/merchant authorization', async () => {
  const f = appFixture();
  await withApp(f, async request => {
    for (const path of [`${f.storePath}?token=${f.capability}`, `${f.checkoutPath}?token=${f.capability}`, `${f.checkoutPath}?unrecognized=1`]) {
      const response = await request(path, { token: f.capability });
      assert.equal(response.status, 400); assert.equal(response.data.error, 'invalid_input');
    }
    assert.equal((await request(`${f.checkoutPath}/pay?token=${f.capability}`, { method: 'POST', origin: ORIGIN, body: { confirmationToken: TOKEN } })).status, 400);
    assert.equal(f.calls.rateLimit.length, 0); assert.equal(f.calls.authorize.length, 0);
    const noHeader = await request(f.checkoutPath, { headers: { Authorization: `Bearer ${f.capability}`, Cookie: `checkoutToken=${f.capability}` } });
    assert.equal(noHeader.status, 404); assert.equal(f.calls.authorize.length, 0);
    const bodyToken = await request(`${f.checkoutPath}/pay`, { method: 'POST', origin: ORIGIN, body: { confirmationToken: TOKEN, token: f.capability } });
    assert.equal(bodyToken.status, 404); assert.equal(f.calls.authorize.length, 0);
    for (const body of [{ confirmationToken: TOKEN, grossMinor: '1' }, { confirmationToken: TOKEN, accountId: 'biz_Foreign' }, { confirmationToken: TOKEN, token: f.capability }]) {
      assert.equal((await request(`${f.checkoutPath}/pay`, { method: 'POST', origin: ORIGIN, token: f.capability, body })).status, 400);
    }
    assert.equal(f.calls.pay.length, 0);
  });
  publicOnly(f);
});

test('actual createApp normalizes exact minor-unit strings and scopes 3DS secret to authorized concrete checkout only', async () => {
  const f = appFixture();
  await withApp(f, async request => {
    for (const [path, token] of [[f.checkoutPath, 'X'.repeat(43)], [`/api/shopper/checkouts/${f.foreignCheckoutId}`, f.capability]]) {
      const denied = await request(path, { token });
      assert.equal(denied.status, 404); assert.equal(denied.data.clientSecret, undefined);
      assert.equal(JSON.stringify(denied.data).includes('SYNTHETIC_SCOPED_3DS'), false);
    }
    assert.equal(f.calls.get.length, 0);
    const response = await request(f.checkoutPath, { token: f.capability });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { checkout: { id: f.checkoutId, storeName: 'Synthetic Physical Store', currency: 'usd', paymentAccountId: ACCOUNT,
      grossMinor: 320, taxMinor: 24, subtotalMinor: 246, shippingMinor: 50, discountMinor: 0, expiresAt: f.result.expiresAt,
      items: [{ variantId: 'gid://shopify/ProductVariant/1', title: 'Synthetic physical item', quantity: 2, unitPriceMinor: 123, lineTotalMinor: 246 }] },
      status: 'pending', clientSecret: 'SYNTHETIC_SCOPED_3DS' });
    assert.doesNotMatch(JSON.stringify(response.data), /PRIVATE_|confirmationToken|capability_hash|snapshot_ciphertext|billing|payment_method/);
    assert.equal(response.data.token, undefined);
  });
  publicOnly(f);
});

test('summary refuses numeric/noncanonical/unsafe cents and line total overflow rather than rounding JSON money', () => {
  const f = appFixture();
  for (const invalid of [1, '-1', '01', '1.0', '1e3', ' 1', '9007199254740992']) {
    const value = structuredClone(f.result); value.summary.grossMinor = invalid;
    assert.throws(() => shopperSummary(value, f.row), error => error.code === 'shopper_summary_invalid');
  }
  const max = structuredClone(f.result); max.summary.grossMinor = '9007199254740991';
  assert.equal(shopperSummary(max, f.row).grossMinor, Number.MAX_SAFE_INTEGER);
  max.summary.items[0].unitPriceMinor = '9007199254740991';
  assert.throws(() => shopperSummary(max, f.row), error => error.code === 'shopper_summary_invalid');
  const foreign = structuredClone(f.result); foreign.id = f.foreignCheckoutId;
  assert.throws(() => shopperSummary(foreign, f.row), error => error.code === 'shopper_summary_invalid');
  assert.throws(() => shopperResult({ ...f.result, status: 'invented_success' }, f.row), error => error.code === 'shopper_status_invalid');
});

test('original merchant API remains 401 without a real session despite shopper token/header and exact Origin', async () => {
  const f = appFixture();
  await withApp(f, async request => {
    for (const [path, method, body] of [['/api/stores', 'GET'], [`/api/stores/${f.storeId}/transaction-fees`, 'GET'],
      [`/api/stores/${f.storeId}/transaction-fees/charge`, 'POST', { checkoutId: f.checkoutId, confirmationToken: TOKEN }],
      ['/api/admin/shopper-reviews', 'POST', {}]]) {
      const response = await request(path, { method, body, token: f.capability, origin: ORIGIN });
      assert.equal(response.status, 401); assert.equal(response.data.error, 'unauthenticated');
    }
  });
  assert.equal(f.calls.auth, 4); assert.equal(f.calls.csrf, 0); assert.equal(f.calls.entitlements, 0);
  assert.equal(f.calls.authorize.length, 0); assert.equal(f.calls.rateLimit.length, 0);
});

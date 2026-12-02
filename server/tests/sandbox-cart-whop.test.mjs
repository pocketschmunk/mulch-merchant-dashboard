import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cartCheckoutMetadata, matchingCartMetadata, createSandboxCartWhop, SANDBOX_CART_FLOW } from '../src/sandbox-cart-whop.js';
import { checkoutMetadata, matchingMetadata, SANDBOX_FLOW, SANDBOX_ORIGIN, sandboxWhopConfiguration } from '../src/sandbox-whop.js';

// Synthetic credentials and in-memory native Responses only; never fetch Whop.
const config = { configured: true, accountId: 'biz_sandbox123', apiKey: 'sandbox-fixture-api-key-123456', webhookSecret: 'ws_fixture_webhook_secret_123456' };
const money = amount => ({ amount, currency: 'usd', decimals: 2, display_decimals: 2 });
const hash = quote => createHash('sha256').update(JSON.stringify(quote)).digest('hex');
function attempt(total = '17.49') {
  const quote = { currencyCode: 'USD', ready: true, total, subtotal: '16.00', shipping: '2.00', tax: '1.49', totalDiscounts: '2.00',
    lines: [{ variantId: 'gid://shopify/ProductVariant/123', quantity: 2, subtotal: '16.00' }] };
  return { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', store_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', account_id: config.accountId,
    checkout_configuration_id: 'ch_fake123', variant_id: 'plan_fake123', payment_id: 'pay_fake123', quote, quote_hash: hash(quote) };
}
function checkout(a = attempt(), price = Number(a.quote.total)) {
  return { id: a.checkout_configuration_id, account_id: a.account_id, mode: 'payment', currency: 'usd', metadata: cartCheckoutMetadata(a),
    variant: { id: a.variant_id, account_id: a.account_id, account: { id: a.account_id }, billing_type: 'one_time', currency: 'usd', initial_price: price,
      renewal_price: 0, billing_period: null, trial_period_days: null },
    purchase_url: `https://sandbox.whop.com/checkout/${a.checkout_configuration_id}/`, redirect_url: `${SANDBOX_ORIGIN}/checkout/sandbox/${a.id}` };
}
function payment(a = attempt()) {
  return { id: a.payment_id, account_id: a.account_id, checkout_configuration_id: a.checkout_configuration_id, variant_id: a.variant_id,
    currency: 'usd', status: 'paid', substatus: 'succeeded', billing_reason: 'one_time', metadata: cartCheckoutMetadata(a), paid_at: '2026-11-29T21:00:00Z',
    total: money(a.quote.total), subtotal: money(a.quote.total), amount_charged: money(a.quote.total), tax_amount: null, refunded_amount: null,
    surcharge: null, presentment_tax_amount: null, presentment_refunded_amount: money('0.00'), tax_refunded_amount: money('0.00'), refunded_at: null,
    presentment_total: money(a.quote.total), line_items: [{ variant_id: a.variant_id, quantity: 1, subtotal: money(a.quote.total), discount_amount: null }] };
}
function mock(value, status = 200, settings = config) {
  const calls = [];
  const adapter = createSandboxCartWhop(settings, async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify(typeof value === 'function' ? value() : value), { status });
  });
  return { calls, adapter };
}
const rejected = (code, reason) => error => {
  assert.equal(error.code, code);
  if (reason) assert.match(error.message, reason);
  return true;
};

test('cart metadata is exact, hash-required and incompatible with both fixed customer and merchant billing flows', () => {
  const a = attempt(); const metadata = cartCheckoutMetadata(a);
  assert.equal(SANDBOX_CART_FLOW, 'mulch-sandbox-cart-v1');
  assert.notEqual(SANDBOX_CART_FLOW, SANDBOX_FLOW);
  assert.deepEqual(metadata, { mulch_flow: SANDBOX_CART_FLOW, mulch_environment: 'sandbox', mulch_checkout_id: a.id, mulch_store_id: a.store_id, mulch_quote_hash: a.quote_hash });
  assert.equal(matchingCartMetadata(metadata, a), true);
  assert.equal(matchingCartMetadata(checkoutMetadata(a), a), false);
  assert.equal(matchingMetadata(metadata, a), false);
  for (const [key, value] of [['mulch_flow', 'mulch-merchant-billing-v1'], ['mulch_environment', 'production'], ['mulch_checkout_id', 'other'], ['mulch_store_id', 'other'], ['mulch_quote_hash', 'f'.repeat(64)]]) {
    assert.equal(matchingCartMetadata({ ...metadata, [key]: value }, a), false, key);
  }
  for (const value of [null, [], {}, { ...metadata, buyer_token: 'must-not-pass' }, Object.create(metadata)]) assert.equal(matchingCartMetadata(value, a), false);
  for (const quote_hash of [undefined, null, '', 'A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), { toString: () => 'a'.repeat(64) }]) {
    const bad = { ...a, quote_hash };
    assert.throws(() => cartCheckoutMetadata(bad), { code: 'sandbox_cart_attempt_invalid' });
    assert.equal(matchingCartMetadata(metadata, bad), false);
  }
});

test('shared configuration guard result is consumed without reading runtime env; exact account and disabled configuration fail before fetching', async () => {
  // This is a plain test fixture, not process.env or a credentials file.
  const env = { MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox',
    RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled',
    LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false',
    MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: config.accountId, MULCH_SANDBOX_CUSTOMER_API_KEY: config.apiKey, MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: config.webhookSecret,
    MULCH_BILLING_ACCOUNT_ID: config.accountId, MULCH_BILLING_ENVIRONMENT: 'sandbox' };
  const guarded = sandboxWhopConfiguration(env);
  assert.equal(guarded.configured, true);
  assert.equal((await mock(checkout(), 200, guarded).adapter.create(attempt())).id, 'ch_fake123');
  for (const settings of [null, { ...config, configured: false }, { ...config, configured: 'true' }, { ...config, accountId: 'biz_9mMz04b8KEJcd7' },
    { ...config, accountId: 'wrong' }, { ...config, apiKey: '' }, { ...config, webhookSecret: 'wrong' },
    sandboxWhopConfiguration({ ...env, LIVE_PAYMENT_ACTIVATION_APPROVED: 'true' })]) {
    const { adapter, calls } = mock(checkout(), 200, settings);
    await assert.rejects(adapter.create(attempt()), { code: 'sandbox_cart_unconfigured' });
    await assert.rejects(adapter.payment(attempt()), { code: 'sandbox_cart_unconfigured' });
    assert.equal(calls.length, 0);
  }
  const { adapter, calls } = mock(checkout());
  await assert.rejects(adapter.create({ ...attempt(), account_id: 'biz_otherSandbox' }), { code: 'sandbox_cart_attempt_invalid' });
  assert.equal(calls.length, 0);
});

test('dynamic cart POST prices Shopify gross once with hidden stock one, card only, no fees/subscriptions/trials/gift card or buyer token', async () => {
  const a = attempt(); a.buyer_token = 'capability-token-must-stay-in-browser'; a.return_url = 'https://evil.test/?token=secret';
  const { adapter, calls } = mock(checkout(a));
  assert.deepEqual(Object.keys(adapter).sort(), ['create', 'payment', 'recover']); assert.equal(Object.isFrozen(adapter), true);
  assert.deepEqual(await adapter.create(a), { id: a.checkout_configuration_id, variantId: a.variant_id, purchaseUrl: `https://sandbox.whop.com/checkout/${a.checkout_configuration_id}/` });
  const { url, options } = calls[0]; const body = JSON.parse(options.body);
  assert.equal(url, 'https://sandbox-api.whop.com/api/v1/checkout_configurations');
  assert.equal(options.method, 'POST'); assert.equal(options.redirect, 'error'); assert.equal(options.signal instanceof AbortSignal, true);
  assert.deepEqual(options.headers, { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json', 'Api-Version-Date': '2026-11-25',
    'Content-Type': 'application/json', 'Idempotency-Key': `mulch-sandbox-cart:${a.id}:v1` });
  assert.deepEqual(Object.keys(body).sort(), ['account_id', 'metadata', 'mode', 'payment_method_configuration', 'redirect_url', 'variant']);
  assert.deepEqual(body.variant, { account_id: config.accountId, title: 'Mulch sandbox cart',
    description: 'Fake cart payment only. No real goods, charge or fulfillment. Not a Mulch subscription.', billing_type: 'one_time', initial_price: 17.49,
    currency: 'usd', visibility: 'hidden', release_method: 'buy_now', force_create_new_plan: true, stock: 1, unlimited_stock: false });
  assert.ok(body.variant.title.length <= 30);
  assert.deepEqual(body.payment_method_configuration, { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false });
  assert.equal(body.redirect_url, `${SANDBOX_ORIGIN}/checkout/sandbox/${a.id}`);
  assert.deepEqual(body.metadata, cartCheckoutMetadata(a));
  for (const forbidden of ['application_fee', 'billing_period', 'renewal_price', 'trial_period', 'gift_card', a.buyer_token, 'evil.test', 'gid://shopify', 'shipping', 'totalDiscounts']) {
    assert.equal(options.body.includes(forbidden), false, forbidden);
  }
  await assert.rejects(adapter.recover({ ...a, pay_started_at: new Date().toISOString(), pay_request_id: a.id }),
    { code: 'sandbox_cart_checkout_recovery_unverified' });
  assert.equal(calls.length, 1, 'Parent-account recovery must not send a GET or POST.');
});

test('canonical totals are exact integer cents before JSON-number conversion, including both sandbox bounds', async () => {
  for (const total of ['0.50', '0.51', '10.00', '17.49', '31.07', '499.99', '500.00']) {
    const a = attempt(total); const { adapter, calls } = mock(checkout(a));
    await adapter.create(a); assert.equal(JSON.parse(calls[0].options.body).variant.initial_price, Number(total));
  }
  for (const total of ['0.00', '0.49', '500.01', '501.00', '10', '10.0', '10.000', '010.00', ' 10.00', '10.00 ', '+10.00', '-10.00', '1e1', 'NaN', '99999999999999999999.00', 17.49, null]) {
    const a = attempt(); a.quote.total = total;
    const { adapter, calls } = mock(checkout());
    await assert.rejects(adapter.create(a), { code: 'sandbox_cart_quote_invalid' }, String(total)); assert.equal(calls.length, 0);
  }
  for (const change of [{ ready: false }, { ready: 'true' }, { currencyCode: 'usd' }, { currencyCode: 'CAD' }, { lines: [] }, { lines: null }]) {
    const a = attempt(); Object.assign(a.quote, change);
    const { adapter, calls } = mock(checkout());
    await assert.rejects(adapter.create(a), { code: 'sandbox_cart_quote_invalid' }); assert.equal(calls.length, 0);
  }
});

test('unsafe attempt IDs/native bindings, production plans, cyclic and oversized quotes are rejected before any request', async () => {
  for (const change of [{ id: '../token' }, { store_id: 'not-a-uuid' }, { payment_id: 'pay_fake123?token=secret' }, { variant_id: 'plan_GcWXKubnKvKib' },
    { variant_id: 'plan_HchAp18dt8rm5' }, { checkout_configuration_id: 'ch_other/path' }]) {
    const { adapter, calls } = mock(checkout());
    await assert.rejects(adapter.create({ ...attempt(), ...change }), { code: 'sandbox_cart_attempt_invalid' }); assert.equal(calls.length, 0);
  }
  for (const extra of ['x'.repeat(262145), null]) {
    const a = attempt(); if (extra === null) a.quote.circular = a.quote; else a.quote.extra = extra;
    const { adapter, calls } = mock(checkout());
    await assert.rejects(adapter.create(a), { code: 'sandbox_cart_quote_invalid' }); assert.equal(calls.length, 0);
  }
});

test('idempotency and body never rotate after provider errors; no automatic POST retry; old fixed key is never used', async () => {
  const a = attempt(); const { adapter, calls } = mock({ error: { message: 'Validation failed: initial_price is invalid' } }, 400);
  for (let i = 0; i < 2; i++) await assert.rejects(adapter.create(a), rejected('sandbox_cart_provider_rejected', /initial_price is invalid/));
  assert.equal(calls.length, 2, 'Only explicit create calls send a POST');
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls[0].options.headers['Idempotency-Key'], `mulch-sandbox-cart:${a.id}:v1`);
  assert.equal(calls[0].options.headers['Idempotency-Key'], calls[1].options.headers['Idempotency-Key']);
  assert.equal(calls[0].options.headers['Idempotency-Key'].includes('mulch-sandbox-checkout:'), false);
  const independent = mock(checkout(a)); await independent.adapter.create(a);
  assert.equal(independent.calls[0].options.body, calls[0].options.body);
  assert.equal(independent.calls[0].options.headers['Idempotency-Key'], calls[0].options.headers['Idempotency-Key']);
});

test('the same attempt cannot reuse its key with any changed quote/hash/store, including equal-gross component tampering after failure', async () => {
  const a = attempt(); const { adapter, calls } = mock({ error: { message: 'Temporary native error' } }, 503);
  await assert.rejects(adapter.create(a), { code: 'sandbox_cart_provider_rejected' });
  const changes = [b => { b.quote.total = '17.50'; }, b => { b.quote_hash = 'f'.repeat(64); }, b => { b.quote.shipping = '1.00'; },
    b => { b.quote.lines[0].quantity = 3; }, b => { b.store_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; },
    b => { b.quote = attempt('18.00').quote; b.quote_hash = hash(b.quote); }];
  for (const change of changes) {
    const b = structuredClone(a); change(b);
    await assert.rejects(adapter.create(b), { code: 'sandbox_cart_attempt_changed' });
  }
  assert.equal(calls.length, 1);
  await assert.rejects(adapter.create(structuredClone(a)), { code: 'sandbox_cart_provider_rejected' });
  assert.equal(calls[0].options.body, calls[1].options.body);
});

test('response checks use the captured immutable binding, not attempt/config objects mutated while fetching', async () => {
  const a = attempt(); const original = structuredClone(a); const settings = { ...config }; const calls = [];
  const adapter = createSandboxCartWhop(settings, async (url, options) => {
    calls.push({ url, options }); a.quote.total = '400.00'; a.quote_hash = 'f'.repeat(64); a.account_id = 'biz_other';
    settings.accountId = 'biz_9mMz04b8KEJcd7'; settings.apiKey = 'evil-key'; settings.configured = false;
    return new Response(JSON.stringify(checkout(original)));
  });
  assert.equal((await adapter.create(a)).id, original.checkout_configuration_id);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${config.apiKey}`);
  assert.equal(JSON.parse(calls[0].options.body).variant.initial_price, 17.49);
});

test('creation allows initially absent native IDs then verifies persisted IDs on retries', async () => {
  const a = attempt(); const fresh = { ...a, checkout_configuration_id: null, variant_id: null, payment_id: null };
  const { adapter, calls } = mock(checkout(a));
  assert.equal((await adapter.create(fresh)).id, a.checkout_configuration_id);
  assert.equal((await adapter.create(a)).variantId, a.variant_id);
  await assert.rejects(adapter.create({ ...a, checkout_configuration_id: 'ch_other' }), rejected('sandbox_cart_checkout_invalid', /checkout ID mismatch/));
  await assert.rejects(adapter.create({ ...a, variant_id: 'plan_other' }), rejected('sandbox_cart_checkout_invalid', /variant ID mismatch/));
  assert.equal(calls.length, 4);
});

test('native payment-mode null checkout currency uses the mandatory exact USD variant, without changing the same request', async () => {
  const a = attempt('32.95');
  const value = checkout(a); value.currency = null;
  delete value.variant.account_id; delete value.variant.account;
  const { adapter, calls } = mock(value);
  const expected = { id: a.checkout_configuration_id, variantId: a.variant_id, purchaseUrl: value.purchase_url };
  assert.deepEqual(await adapter.create(a), expected);
  assert.deepEqual(await adapter.create(a), expected);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls[0].options.headers['Idempotency-Key'], calls[1].options.headers['Idempotency-Key']);
  assert.equal(JSON.parse(calls[0].options.body).variant.initial_price, 32.95);
  const absent = structuredClone(value); delete absent.currency;
  assert.deepEqual(await mock(absent).adapter.create(a), expected);
  for (const currency of ['eur', 'USD', '', 0, false, {}, []]) {
    await assert.rejects(mock({ ...value, currency }).adapter.create(a), rejected('sandbox_cart_checkout_invalid', /checkout currency mismatch/));
  }
  for (const currency of [null, undefined, 'eur', 'USD']) {
    const wrong = structuredClone(value); wrong.variant.currency = currency;
    await assert.rejects(mock(wrong).adapter.create(a), rejected('sandbox_cart_checkout_invalid', /billing, currency or exact gross mismatch/));
  }
  await assert.rejects(mock({ ...value, mode: 'setup' }).adapter.create(a), rejected('sandbox_cart_checkout_invalid', /mode or cart metadata mismatch/));
});

test('native checkout rejects account, metadata/cross-flow, checkout/variant, subscription/trial, currency and non-exact initial-price tampering', async () => {
  const a = attempt();
  const changes = [v => { v.account_id = 'biz_other'; }, v => { v.id = 'ch_other'; }, v => { v.id = 'pay_fake123'; },
    v => { v.mode = 'setup'; }, v => { v.metadata = checkoutMetadata(a); }, v => { v.metadata.mulch_quote_hash = 'f'.repeat(64); },
    v => { v.metadata.buyer_token = 'extra'; }, v => { v.variant.id = 'plan_other'; }, v => { v.variant.id = 'plan_GcWXKubnKvKib'; },
    v => { v.variant.account_id = 'biz_other'; }, v => { v.variant.account.id = 'biz_other'; }, v => { v.variant.billing_type = 'renewal'; },
    v => { v.variant.currency = 'eur'; }, v => { v.currency = 'EUR'; }, v => { v.variant.initial_price = 17.5; },
    v => { v.variant.initial_price = '17.490'; }, v => { v.variant.initial_price = 17.490000000000002; }, v => { v.variant.initial_price = '1.749e1'; },
    v => { v.variant.initial_price = null; }, v => { v.variant.trial_period_days = 1; }, v => { v.variant.billing_period = 30; },
    v => { v.variant.renewal_price = 0.01; }, v => { v.redirect_url += '?buyer_token=secret'; }];
  for (const change of changes) {
    const value = checkout(a); change(value);
    await assert.rejects(mock(value).adapter.create(a), { code: 'sandbox_cart_checkout_invalid' });
  }
  for (const price of [17.49, '17.49']) assert.equal((await mock(checkout(a, price)).adapter.create(a)).id, a.checkout_configuration_id);
});

test('checkout URLs must be the exact sandbox Whop checkout ID and cannot carry capabilities, queries, redirects or live hosts', async () => {
  const a = attempt();
  for (const purchase_url of ['https://whop.com/checkout/ch_fake123/', 'http://sandbox.whop.com/checkout/ch_fake123/',
    'https://x@sandbox.whop.com/checkout/ch_fake123/', 'https://sandbox.whop.com/checkout/ch_fake123/#token',
    'https://sandbox.whop.com/checkout/ch_other/', 'https://sandbox.whop.com/checkout/ch_fake123/?buyer_token=secret',
    'https://sandbox.whop.com.evil.test/checkout/ch_fake123/', 'https://sandbox.whop.com/%63heckout/ch_fake123/',
    'https://sandbox.whop.com/checkout/ch_fake123/\u007f']) {
    await assert.rejects(mock({ ...checkout(a), purchase_url }).adapter.create(a));
  }
});

test('native GET verifies exact quote gross and returns only the sandbox payment contract', async () => {
  const a = attempt(); const { adapter, calls } = mock(payment(a));
  assert.deepEqual(await adapter.payment(a, Date.now() + 5000), { id: a.payment_id, amount: '17.49', currencyCode: 'USD', paidAt: '2026-11-29T21:00:00.000Z', environment: 'sandbox' });
  const { url, options } = calls[0];
  assert.equal(url, 'https://sandbox-api.whop.com/api/v1/payments/pay_fake123'); assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
  assert.equal(options.headers['Api-Version-Date'], '2026-11-25'); assert.equal(options.body, undefined);
  assert.equal(options.headers['Idempotency-Key'], undefined); assert.equal(options.headers['Content-Type'], undefined);
  const minimal = payment(a);
  for (const key of ['surcharge', 'presentment_tax_amount', 'presentment_refunded_amount', 'tax_refunded_amount', 'refunded_at', 'presentment_total']) delete minimal[key];
  delete minimal.line_items[0].discount_amount;
  assert.equal((await mock(minimal).adapter.payment(a)).amount, '17.49', 'Optional newer response fields are not required under the fixed API pin');
});

test('payment requires all persisted native IDs and an unexpired finite deadline before fetching', async () => {
  for (const field of ['payment_id', 'variant_id', 'checkout_configuration_id']) {
    const a = attempt(); delete a[field]; const { adapter, calls } = mock(payment());
    await assert.rejects(adapter.payment(a), { code: 'sandbox_cart_attempt_invalid' }); assert.equal(calls.length, 0);
  }
  for (const deadline of [Date.now() - 1, 0, NaN, Infinity, 'future']) {
    const { adapter, calls } = mock(payment());
    await assert.rejects(adapter.payment(attempt(), deadline), { code: 'sandbox_cart_provider_unavailable' }); assert.equal(calls.length, 0);
  }
});

test('native payment rejects cross-account, cross-checkout, cross-variant, cross-flow, quote-hash, lifecycle, billing and timestamp tampering with preserved validation reasons', async () => {
  const a = attempt();
  const changes = [v => { v.id = 'pay_other'; }, v => { v.account_id = 'biz_other'; }, v => { v.checkout_configuration_id = 'ch_other'; },
    v => { v.variant_id = 'plan_other'; }, v => { v.metadata = checkoutMetadata(a); }, v => { v.metadata.mulch_flow = 'mulch-merchant-billing-v1'; },
    v => { v.metadata.mulch_quote_hash = 'f'.repeat(64); }, v => { v.metadata.mulch_checkout_id = 'other'; }, v => { v.metadata.mulch_store_id = 'other'; },
    v => { v.metadata.mulch_environment = 'production'; }, v => { v.metadata.extra = 'unexpected'; }, v => { v.currency = 'USD'; },
    v => { v.status = 'pending'; }, v => { v.substatus = 'partially_refunded'; }, v => { v.billing_reason = 'subscription_cycle'; },
    v => { v.paid_at = null; }, v => { v.paid_at = 'not a date'; }, v => { v.paid_at = '1'; }];
  for (const change of changes) {
    const value = payment(a); change(value);
    await assert.rejects(mock(value).adapter.payment(a), rejected('sandbox_cart_payment_unverified', /unverified: .*No Shopify order was created/));
  }
});

test('native gross, buyer fees and Whop tax must independently match: Shopify tax is already in the single initial-price gross', async () => {
  const a = attempt();
  const changes = [v => { v.total = money('17.48'); }, v => { v.subtotal = money('16.00'); }, v => { v.amount_charged = money('17.50'); },
    v => { v.tax_amount = money('1.49'); }, v => { v.tax_amount = money('0.01'); }, v => { v.surcharge = money('0.01'); },
    v => { v.presentment_tax_amount = money('0.01'); }, v => { v.presentment_total = money('17.50'); }];
  for (const change of changes) {
    const value = payment(a); change(value);
    await assert.rejects(mock(value).adapter.payment(a), { code: 'sandbox_cart_payment_unverified' });
  }
  const value = payment(a); value.tax_amount = money('0.00'); value.refunded_amount = money('0.00'); value.surcharge = money('0.00');
  assert.equal((await mock(value).adapter.payment(a)).amount, '17.49');
});

test('a different quote gross, including the old successful USD10 fixed payment, cannot satisfy the cart payment', async () => {
  const a = attempt();
  for (const total of ['10.00', '17.48', '17.50']) {
    const value = payment(a); value.total = value.subtotal = value.amount_charged = money(total); value.line_items[0].subtotal = money(total);
    await assert.rejects(mock(value).adapter.payment(a), rejected('sandbox_cart_payment_unverified', /exact cart gross mismatch/));
  }
  const ten = attempt('10.00'); const fixedValue = payment(ten); fixedValue.metadata = checkoutMetadata(ten);
  await assert.rejects(mock(fixedValue).adapter.payment(ten), rejected('sandbox_cart_payment_unverified', /cart metadata/));
});

test('all native refund evidence is rejected even if the payment still reports paid/succeeded and unchanged amount_charged', async () => {
  const a = attempt();
  for (const [key, value] of [['refunded_amount', money('0.01')], ['presentment_refunded_amount', money('0.01')], ['tax_refunded_amount', money('0.01')],
    ['refunded_at', '2026-11-30T01:00:00Z'], ['substatus', 'refunded']]) {
    await assert.rejects(mock({ ...payment(a), [key]: value }).adapter.payment(a), { code: 'sandbox_cart_payment_unverified' }, key);
  }
});

test('native Money rejects numeric, rounded, exponent, wrong decimals/currency and missing values, while exact decimal strings compare in cents', async () => {
  const a = attempt();
  for (const value of [null, undefined, 17.49, money(17.49), money('17.490'), money('17.490000000000002'), money('1.749e1'), money('-17.49'),
    money('017.49'), { ...money('17.49'), currency: 'USD' }, { ...money('17.49'), decimals: '2' }, { ...money('17.49'), decimals: 3 }]) {
    await assert.rejects(mock({ ...payment(a), total: value }).adapter.payment(a), { code: 'sandbox_cart_payment_unverified' });
  }
  for (const field of ['tax_amount', 'refunded_amount']) {
    const value = payment(a); delete value[field];
    await assert.rejects(mock(value).adapter.payment(a), { code: 'sandbox_cart_payment_unverified' });
  }
  const ten = attempt('10.00'); const value = payment(ten);
  value.total = value.subtotal = value.amount_charged = money('10');
  assert.equal((await mock(value).adapter.payment(ten)).amount, '10.00');
});

test('exactly one plan line quantity one and full gross is required; extra surcharge lines and Whop discounts fail', async () => {
  const a = attempt(); const line = payment(a).line_items[0];
  for (const line_items of [[], null, [null], [line, line], [{ ...line, variant_id: 'plan_other' }], [{ ...line, quantity: 2 }],
    [{ ...line, quantity: '1' }], [{ ...line, subtotal: money('16.00') }], [{ ...line, discount_amount: money('0.01') }]]) {
    await assert.rejects(mock({ ...payment(a), line_items }).adapter.payment(a), { code: 'sandbox_cart_payment_unverified' });
  }
});

test('provider errors retain bounded validation reasons but scrub keys, webhook secrets, URLs, emails, opaque IDs and control characters', async () => {
  const sensitive = [config.apiKey, config.webhookSecret, 'buyer@example.test', 'https://private.example.test/token', 'pay_opaqueIdentifier', 'z'.repeat(80)];
  const { adapter, calls } = mock({ error: { message: `Validation failed: initial_price must be valid. ${sensitive.join(' ')} www.private.example.test\n\u0000\u202e ${' detail'.repeat(100)}` } }, 400);
  await assert.rejects(adapter.create(attempt()), error => {
    assert.equal(error.code, 'sandbox_cart_provider_rejected'); assert.equal(error.status, 502); assert.match(error.message, /HTTP 400.*Validation failed: initial_price must be valid/);
    for (const secret of sensitive.concat(['www.private.example.test'])) assert.equal(error.message.includes(secret), false, secret);
    assert.equal(/[\p{Cc}\p{Cf}]/u.test(error.message), false); assert.ok(error.message.length < 450);
    assert.equal(error.message.includes('Check sandbox authentication'), false); return true;
  });
  assert.equal(calls.length, 1);
});

test('HTTP auth/rate/server errors never expose arbitrary provider bodies or fallback endpoints; only 401/403 get permission hints', async () => {
  for (const status of [401, 403, 429, 500]) {
    const calls = []; const adapter = createSandboxCartWhop(config, async (url, options) => { calls.push({ url, options }); return new Response('not JSON <private> buyer@example.test', { status }); });
    await assert.rejects(adapter.create(attempt()), error => {
      assert.equal(error.code, 'sandbox_cart_provider_rejected'); assert.equal(error.status, status === 429 || status >= 500 ? 503 : 502);
      assert.match(error.message, new RegExp(`HTTP ${status}`)); assert.equal(error.message.includes('Check sandbox authentication/permissions'), [401, 403].includes(status));
      assert.equal(error.message.includes('not JSON'), false); assert.equal(error.message.includes('buyer@example.test'), false); return true;
    });
    assert.equal(calls.length, 1); assert.equal(calls[0].url, 'https://sandbox-api.whop.com/api/v1/checkout_configurations');
  }
});

test('network errors, malformed responses and redirects fail closed without automatic retry or exception detail leakage', async () => {
  for (const response of [() => { throw new Error(`${config.apiKey} https://private.test`); }, () => new Response('not JSON'),
    () => new Response('{}', { status: 302, headers: { Location: 'https://api.whop.com/api/v1/checkout_configurations' } }),
    () => ({ redirected: true, status: 200 })]) {
    let calls = 0; const adapter = createSandboxCartWhop(config, async () => { calls++; return response(); });
    await assert.rejects(adapter.create(attempt()), error => {
      assert.equal(error.code, 'sandbox_cart_provider_unavailable'); assert.equal(error.message.includes(config.apiKey), false); assert.equal(error.message.includes('private.test'), false); return true;
    });
    assert.equal(calls, 1);
  }
});

test('native response bodies are capped at 256 KiB and cancel the stream; both success and error bodies are bounded', async () => {
  for (const status of [200, 400]) {
    let canceled = false; let calls = 0;
    const adapter = createSandboxCartWhop(config, async () => {
      calls++;
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(262145)); }, cancel() { canceled = true; } }), { status });
    });
    await assert.rejects(adapter.create(attempt()), { code: 'sandbox_cart_provider_unavailable' });
    assert.equal(canceled, true); assert.equal(calls, 1);
  }
});

test('payment deadline also bounds stalled response-body reads, aborts and cancels without leaking details', async () => {
  let canceled = false; let signal;
  const adapter = createSandboxCartWhop(config, async (_url, options) => {
    signal = options.signal;
    return new Response(new ReadableStream({ cancel() { canceled = true; } }));
  });
  // AbortSignal.timeout is unref'ed; keep this synthetic stalled-fetch test alive.
  const keepalive = setTimeout(() => {}, 2000);
  try {
    await assert.rejects(adapter.payment(attempt(), Date.now() + 40), { code: 'sandbox_cart_provider_unavailable' });
    assert.equal(signal.aborted, true); assert.equal(canceled, true);
  } finally { clearTimeout(keepalive); }
});

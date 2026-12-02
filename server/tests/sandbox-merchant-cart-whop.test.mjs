import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cartCheckoutMetadata, matchingCartMetadata, createSandboxCartWhop, SANDBOX_CART_FLOW, SANDBOX_MERCHANT_CART_FLOW } from '../src/sandbox-cart-whop.js';
import { checkoutMetadata, SANDBOX_ORIGIN, SANDBOX_WHOP_BASE, SANDBOX_WHOP_VERSION } from '../src/sandbox-whop.js';
import { decimalMinor, feeFor, POLICY_VERSION } from '../../fee-service/src/policy.js';

// OFFLINE ONLY: synthetic credentials, injected fetchers and in-memory Responses.
// No process.env, provider connections, listeners, database clients or billing writes.
const ROOT = 'biz_ErfFBxmtTYn871';
const CHILD = 'biz_offlineMerchant123';
const PRODUCTION = 'biz_9mMz04b8KEJcd7';
const config = { configured: true, accountId: ROOT, apiKey: 'offline-merchant-api-key-123456',
  webhookSecret: 'ws_offlineMerchantSigningSecret123456', merchantFeesEnabled: true };
const money = amount => ({ amount, currency: 'usd', decimals: 2, display_decimals: 2 });
const hash = quote => createHash('sha256').update(JSON.stringify(quote)).digest('hex');
const collectedAt = '2026-11-29T21:01:00.000Z';

function attempt({ total = '17.49', tax = '1.49', lifetime = '0', basisPoints = 280 } = {}) {
  const quote = { ready: true, currencyCode: 'USD', subtotal: '16.00', shipping: '2.00', tax,
    totalDiscounts: '2.00', total, lines: [{ variantId: 'gid://shopify/ProductVariant/123', quantity: 2, subtotal: '16.00' }] };
  const a = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', store_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    account_id: CHILD, payment_flow: 'merchant-v1', quote, quote_hash: hash(quote),
    checkout_configuration_id: 'ch_offlineMerchant123', variant_id: 'plan_offlineMerchant123', payment_id: 'pay_offlineMerchant123' };
  const calculated = feeFor({ lifetimeMinor: lifetime, grossMinor: decimalMinor(total).toString(), earnedBasisPoints: basisPoints });
  a.fee = { checkout_id: a.id, store_id: a.store_id, account_id: CHILD, parent_account_id: ROOT,
    quote_hash: a.quote_hash, policy_version: POLICY_VERSION, lifetime_before_minor: lifetime,
    gross_minor: calculated.grossMinor, tax_minor: decimalMinor(tax).toString(), fee_minor: calculated.feeMinor,
    basis_points: calculated.basisPoints };
  return a;
}
function legacyAttempt() {
  const a = attempt(); delete a.fee; a.account_id = ROOT; a.payment_flow = 'parent-v1'; return a;
}
function checkout(a = attempt()) {
  return { id: a.checkout_configuration_id, account_id: a.account_id, mode: 'payment', currency: null,
    metadata: cartCheckoutMetadata(a), variant: { id: a.variant_id, account_id: a.account_id, account: { id: a.account_id },
      billing_type: 'one_time', initial_price: Number(a.quote.total), currency: 'usd', renewal_price: 0,
      billing_period: null, trial_period_days: null,
      ...(a.fee ? { application_fee_amount: Number(a.fee.fee_minor) / 100 } : {}) },
    purchase_url: `https://sandbox.whop.com/checkout/${a.checkout_configuration_id}/`,
    redirect_url: `${SANDBOX_ORIGIN}/checkout/sandbox/${a.id}` };
}
function payment(a = attempt()) {
  return { id: a.payment_id, account_id: a.account_id, checkout_configuration_id: a.checkout_configuration_id,
    variant_id: a.variant_id, currency: 'usd', status: 'paid', substatus: 'succeeded', billing_reason: 'one_time',
    paid_at: '2026-11-29T21:00:00Z', metadata: cartCheckoutMetadata(a), total: money(a.quote.total),
    subtotal: money(a.quote.total), amount_charged: money(a.quote.total), tax_amount: null, refunded_amount: null,
    surcharge: null, presentment_tax_amount: null, refunded_at: null,
    line_items: [{ variant_id: a.variant_id, quantity: 1, subtotal: money(a.quote.total), discount_amount: null }] };
}
function applicationLine(a = attempt(), change = {}) {
  return { id: 'fee_offlineApplication123', origin: 'application_fee', collected_at: collectedAt,
    settlement_amount: money((Number(a.fee.fee_minor) / 100).toFixed(2)), ...change };
}
const feePage = data => ({ data, page_info: { has_next_page: false } });
function mock({ a = attempt(), offer = checkout(a), proof = payment(a), fees = feePage(a.fee ? [applicationLine(a)] : []), settings = config,
  responseFor } = {}) {
  const calls = [];
  const adapter = createSandboxCartWhop(settings, async (url, options) => {
    calls.push({ url, options });
    assert.ok(url.startsWith(`${SANDBOX_WHOP_BASE}/`), 'No live or foreign provider endpoint');
    let value;
    if (responseFor) value = responseFor(url, options, calls.length);
    else if (options.method === 'POST' && url === `${SANDBOX_WHOP_BASE}/checkout_configurations`) value = offer;
    else if (options.method === 'GET' && url === `${SANDBOX_WHOP_BASE}/payments/${a.payment_id}`) value = proof;
    else if (options.method === 'GET' && url === `${SANDBOX_WHOP_BASE}/payments/${a.payment_id}/fees`) value = fees;
    else assert.fail(`Unexpected mocked operation: ${options.method} ${url}`);
    return value instanceof Response ? value : new Response(JSON.stringify(value));
  });
  return { adapter, calls };
}
const unverified = { code: 'sandbox_cart_payment_unverified' };

test('merchant metadata has an exact new flow and frozen tax-inclusive fee binding, without buyer data', () => {
  const a = attempt();
  assert.equal(SANDBOX_MERCHANT_CART_FLOW, 'mulch-sandbox-merchant-cart-v1');
  assert.notEqual(SANDBOX_MERCHANT_CART_FLOW, SANDBOX_CART_FLOW);
  const expected = { mulch_flow: SANDBOX_MERCHANT_CART_FLOW, mulch_environment: 'sandbox', mulch_checkout_id: a.id,
    mulch_store_id: a.store_id, mulch_quote_hash: a.quote_hash, mulch_platform_id: ROOT, mulch_fee_policy: POLICY_VERSION,
    mulch_fee_minor: a.fee.fee_minor, mulch_fee_basis_points: String(a.fee.basis_points), mulch_gross_minor: a.fee.gross_minor };
  assert.deepEqual(cartCheckoutMetadata(a), expected);
  assert.equal(matchingCartMetadata(expected, a), true);
  for (const [key, value] of [['mulch_flow', SANDBOX_CART_FLOW], ['mulch_environment', 'production'],
    ['mulch_quote_hash', 'f'.repeat(64)], ['mulch_platform_id', CHILD], ['mulch_fee_policy', 'other'],
    ['mulch_fee_minor', '0'], ['mulch_fee_basis_points', 280], ['mulch_gross_minor', '1600']]) {
    assert.equal(matchingCartMetadata({ ...expected, [key]: value }, a), false, key);
  }
  for (const value of [checkoutMetadata(a), null, [], {}, { ...expected, buyer_token: 'private' }, Object.create(expected)]) {
    assert.equal(matchingCartMetadata(value, a), false);
  }
});

test('merchant direct charge POST uses child, inline fee, positive-tax exact gross, card-only methods and the new idempotency key', async () => {
  const a = attempt(); a.buyer_token = 'offline-private-buyer-token'; a.email = 'private@example.test';
  a.return_url = 'https://evil.test/?secret=buyer';
  const { adapter, calls } = mock({ a });
  assert.deepEqual(Object.keys(adapter).sort(), ['create', 'payment', 'recover']); assert.equal(Object.isFrozen(adapter), true);
  assert.deepEqual(await adapter.create(a), { id: a.checkout_configuration_id, variantId: a.variant_id, purchaseUrl: checkout(a).purchase_url });
  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url, `${SANDBOX_WHOP_BASE}/checkout_configurations`);
  assert.equal(options.method, 'POST'); assert.equal(options.redirect, 'error'); assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(options.headers, { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json',
    'Api-Version-Date': '2026-11-25', 'Content-Type': 'application/json', 'Idempotency-Key': `mulch-sandbox-merchant-cart:${a.id}:v1` });
  const body = JSON.parse(options.body);
  assert.deepEqual(body, { account_id: CHILD, mode: 'payment',
    variant: { account_id: CHILD, title: 'Mulch sandbox cart',
      description: 'Fake cart payment only. No real goods, charge or fulfillment. Not a Mulch subscription.',
      billing_type: 'one_time', initial_price: Number(a.quote.total), currency: 'usd', visibility: 'hidden',
      release_method: 'buy_now', force_create_new_plan: true, stock: 1, unlimited_stock: false,
      application_fee_amount: Number(a.fee.fee_minor) / 100 },
    payment_method_configuration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false },
    metadata: cartCheckoutMetadata(a), redirect_url: `${SANDBOX_ORIGIN}/checkout/sandbox/${a.id}` });
  assert.ok(decimalMinor(a.quote.tax) > 0n);
  assert.equal(decimalMinor(String(body.variant.initial_price)).toString(), a.fee.gross_minor);
  assert.equal(decimalMinor(String(body.variant.application_fee_amount)).toString(), a.fee.fee_minor);
  const pretaxFee = feeFor({ lifetimeMinor: '0', grossMinor: (decimalMinor(a.quote.total) - decimalMinor(a.quote.tax)).toString() });
  assert.notEqual(a.fee.fee_minor, pretaxFee.feeMinor, 'Tax must affect the frozen fee');
  for (const forbidden of [a.buyer_token, a.email, 'evil.test', 'gid://shopify', 'shipping', 'billing_period', 'renewal_price', 'trial_period', 'gift_card']) {
    assert.equal(options.body.includes(forbidden), false, forbidden);
  }
});

test('merchant branch is opt-in and exact-root only, while default legacy POST/body/key and payment shape remain unchanged', async () => {
  const a = attempt();
  for (const settings of [{ ...config, merchantFeesEnabled: undefined }, { ...config, merchantFeesEnabled: false },
    { ...config, merchantFeesEnabled: 'true' }, { ...config, accountId: 'biz_otherSandbox' }]) {
    const { adapter, calls } = mock({ settings });
    await assert.rejects(adapter.create(a), { code: 'sandbox_cart_attempt_invalid' });
    await assert.rejects(adapter.payment(a), { code: 'sandbox_cart_attempt_invalid' });
    assert.equal(calls.length, 0);
  }
  for (const settings of [{ ...config, accountId: PRODUCTION }, { ...config, configured: false }]) {
    const { adapter, calls } = mock({ settings });
    await assert.rejects(adapter.create(a), { code: 'sandbox_cart_unconfigured' }); assert.equal(calls.length, 0);
  }
  const old = legacyAttempt();
  const disabled = mock({ a: old, settings: { ...config, merchantFeesEnabled: undefined } });
  const enabled = mock({ a: old });
  await disabled.adapter.create(old); await enabled.adapter.create(old);
  assert.equal(disabled.calls[0].options.body, enabled.calls[0].options.body);
  const body = JSON.parse(disabled.calls[0].options.body);
  assert.deepEqual(body, { account_id: ROOT, mode: 'payment',
    variant: { account_id: ROOT, title: 'Mulch sandbox cart',
      description: 'Fake cart payment only. No real goods, charge or fulfillment. Not a Mulch subscription.',
      billing_type: 'one_time', initial_price: Number(old.quote.total), currency: 'usd', visibility: 'hidden',
      release_method: 'buy_now', force_create_new_plan: true, stock: 1, unlimited_stock: false },
    payment_method_configuration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false },
    metadata: { mulch_flow: SANDBOX_CART_FLOW, mulch_environment: 'sandbox', mulch_checkout_id: old.id,
      mulch_store_id: old.store_id, mulch_quote_hash: old.quote_hash }, redirect_url: `${SANDBOX_ORIGIN}/checkout/sandbox/${old.id}` });
  assert.equal(disabled.calls[0].options.headers['Idempotency-Key'], `mulch-sandbox-cart:${old.id}:v1`);
  assert.deepEqual(await enabled.adapter.payment(old), { id: old.payment_id, amount: old.quote.total, currencyCode: 'USD',
    paidAt: '2026-11-29T21:00:00.000Z', environment: 'sandbox' });
  assert.equal(enabled.calls.length, 2, 'Legacy payment performs one GET, no fee breakdown');
});

test('frozen merchant fee account, parent, checkout, store, quote, policy, tax, gross and arithmetic reject before fetching', async t => {
  const changes = {
    'missing fee': a => { delete a.fee; }, 'root child': a => { a.account_id = ROOT; a.fee.account_id = ROOT; },
    'production child': a => { a.account_id = PRODUCTION; a.fee.account_id = PRODUCTION; },
    'attempt account substitution': a => { a.account_id = 'biz_otherChild'; },
    'fee account substitution': a => { a.fee.account_id = 'biz_otherChild'; },
    'wrong parent': a => { a.fee.parent_account_id = 'biz_otherRoot'; },
    'wrong checkout': a => { a.fee.checkout_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; },
    'wrong store': a => { a.fee.store_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; },
    'wrong hash': a => { a.fee.quote_hash = 'f'.repeat(64); }, 'wrong policy': a => { a.fee.policy_version = 'other'; },
    'wrong tax': a => { a.fee.tax_minor = '0'; }, 'wrong exact gross': a => { a.fee.gross_minor = '1600'; },
    'wrong fee': a => { a.fee.fee_minor = '1'; }, 'wrong tier': a => { a.fee.basis_points = 150; },
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async () => {
    const a = attempt(); change(a); const { adapter, calls } = mock();
    await assert.rejects(adapter.create(a), { code: 'sandbox_cart_fee_binding_invalid' }); assert.equal(calls.length, 0);
  });
});

test('merchant retry preserves byte-identical body and key even after a definitive provider rejection', async () => {
  const a = attempt(); const { adapter, calls } = mock({ responseFor: () => new Response(JSON.stringify({ error: { message: 'Fixture refusal' } }), { status: 400 }) });
  await assert.rejects(adapter.create(a), { code: 'sandbox_cart_provider_rejected' });
  await assert.rejects(adapter.create(structuredClone(a)), { code: 'sandbox_cart_provider_rejected' });
  assert.equal(calls.length, 2); assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls[0].options.headers['Idempotency-Key'], calls[1].options.headers['Idempotency-Key']);
  assert.equal(calls[0].options.headers['Idempotency-Key'], `mulch-sandbox-merchant-cart:${a.id}:v1`);
});

test('valid but changed child, lifetime, earned tier or quote cannot reuse an existing merchant attempt key', async t => {
  for (const [name, change] of Object.entries({
    child: a => { a.account_id = a.fee.account_id = 'biz_otherChild'; },
    lifetime: a => { a.fee.lifetime_before_minor = '1'; },
    tier: a => { const revised = attempt({ basisPoints: 150 }); a.fee = revised.fee; },
    quote: a => { a.quote.shipping = '3.00'; a.quote_hash = a.fee.quote_hash = hash(a.quote); },
  })) await t.test(name, async () => {
    const a = attempt(); const { adapter, calls } = mock({ a }); await adapter.create(a);
    const changed = structuredClone(a); change(changed);
    await assert.rejects(adapter.create(changed), { code: 'sandbox_cart_attempt_changed' }); assert.equal(calls.length, 1);
  });
});

test('creation verifies the captured child fee binding even when caller objects mutate during mocked provider I/O', async () => {
  const a = attempt(); const original = structuredClone(a); const settings = { ...config };
  const { adapter, calls } = mock({ a, settings, responseFor: () => {
    a.fee.account_id = a.account_id = 'biz_otherChild'; a.fee.fee_minor = '1'; a.quote.total = '400.00';
    settings.accountId = PRODUCTION; settings.apiKey = 'mutated'; settings.merchantFeesEnabled = false;
    return checkout(original);
  } });
  assert.equal((await adapter.create(a)).id, original.checkout_configuration_id);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${config.apiKey}`);
  assert.equal(JSON.parse(calls[0].options.body).account_id, CHILD);
});

test('checkout rejects returned root/production/foreign child, cross-flow metadata, pretax price and wrong inline fee', async t => {
  const a = attempt();
  const changes = {
    root: v => { v.account_id = ROOT; }, production: v => { v.account_id = PRODUCTION; },
    'foreign child': v => { v.account_id = 'biz_otherChild'; }, 'variant child': v => { v.variant.account_id = ROOT; },
    'old flow': v => { v.metadata.mulch_flow = SANDBOX_CART_FLOW; }, 'wrong fee metadata': v => { v.metadata.mulch_fee_minor = '1'; },
    'pretax price': v => { v.variant.initial_price = 16; }, 'explicit null inline fee': v => { v.variant.application_fee_amount = null; },
    'wrong inline fee': v => { v.variant.application_fee_amount = 0.01; }, 'rounded inline fee': v => { v.variant.application_fee_amount = 0.49000000000000005; },
    'foreign currency': v => { v.variant.currency = 'eur'; }, 'subscription': v => { v.variant.billing_type = 'renewal'; },
    'trial': v => { v.variant.trial_period_days = 1; }, 'live URL': v => { v.purchase_url = `https://whop.com/checkout/${a.checkout_configuration_id}`; },
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async () => {
    const offer = checkout(a); change(offer); await assert.rejects(mock({ a, offer }).adapter.create(a));
  });
});

test('documented VariantSummary omission is accepted but conflicting supplied fees still fail', async () => {
  const a = attempt(), offer = checkout(a); delete offer.variant.application_fee_amount;
  assert.deepEqual(await mock({ a, offer }).adapter.create(a), { id: a.checkout_configuration_id, variantId: a.variant_id, purchaseUrl: offer.purchase_url });
});

test('started merchant checkout recovery is child-scoped GET only with exact frozen metadata', async () => {
  const a = attempt(), offer = checkout(a); delete offer.variant.application_fee_amount;
  a.pay_started_at = new Date(Date.now() - 1000); a.pay_request_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const { adapter, calls } = mock({ a, responseFor: () => feePage([offer]) });
  assert.deepEqual(await adapter.recover(a), { id: a.checkout_configuration_id, variantId: a.variant_id, purchaseUrl: offer.purchase_url });
  assert.equal(calls.length, 1); const { url, options } = calls[0];
  assert.equal(new URL(url).pathname, '/api/v1/checkout_configurations');
  assert.equal(new URL(url).searchParams.get('account_id'), CHILD); assert.equal(new URL(url).searchParams.get('first'), '100');
  assert.equal(options.method, 'GET'); assert.equal(options.body, undefined); assert.equal(options.headers['Idempotency-Key'], undefined);
  assert.equal(options.headers['Api-Version-Date'], '2026-11-25');
});

test('read-only recovery rejects ambiguity, incomplete listings, conflicting metadata and supplied fees', async () => {
  const a = attempt(); a.pay_started_at = new Date(Date.now() - 1000); a.pay_request_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const good = checkout(a), second = { ...good, id: 'ch_secondOffline' };
  const badFee = checkout(a); badFee.variant.application_fee_amount = 0.01;
  const conflict = checkout(a); conflict.metadata.mulch_fee_minor = '1';
  for (const page of [{ data: [good], page_info: { has_next_page: true } }, { data: [good] },
    feePage([good, second]), feePage([good, good]), feePage([badFee]), feePage([conflict]),
    feePage([{ ...good, account_id: ROOT }]), feePage([{ ...good, metadata: null }])]) {
    const { adapter, calls } = mock({ a, responseFor: () => page });
    await assert.rejects(adapter.recover(a)); assert.equal(calls.length, 1); assert.equal(calls[0].options.method, 'GET');
  }
  const empty = mock({ a, responseFor: () => feePage([]) }); assert.equal(await empty.adapter.recover(a), null);
  assert.equal(empty.calls.length, 1); assert.equal(empty.calls[0].options.method, 'GET');
});

test('merchant payment verifies exact child gross first, then GETs fee evidence under the unchanged version pin', async () => {
  const a = attempt(); const { adapter, calls } = mock({ a });
  assert.deepEqual(await adapter.payment(a, Date.now() + 5000), { id: a.payment_id, amount: a.quote.total, currencyCode: 'USD',
    paidAt: '2026-11-29T21:00:00.000Z', environment: 'sandbox', applicationFee: { amountMinor: a.fee.fee_minor, collectedAt } });
  assert.deepEqual(calls.map(call => call.url), [`${SANDBOX_WHOP_BASE}/payments/${a.payment_id}`, `${SANDBOX_WHOP_BASE}/payments/${a.payment_id}/fees`]);
  for (const { options } of calls) {
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error'); assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(options.headers, { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json', 'Api-Version-Date': SANDBOX_WHOP_VERSION });
    assert.equal(options.headers['Api-Version-Date'], '2026-11-25');
  }
});

test('merchant payment rejects account/metadata/native-ID, malformed gross, buyer fees and extra tax before any fee GET', async t => {
  const changes = {
    'root account': v => { v.account_id = ROOT; }, 'production account': v => { v.account_id = PRODUCTION; },
    'foreign child': v => { v.account_id = 'biz_otherChild'; }, 'wrong checkout': v => { v.checkout_configuration_id = 'ch_other'; },
    'wrong payment': v => { v.id = 'pay_other'; }, 'wrong variant': v => { v.variant_id = 'plan_other'; },
    'old flow': v => { v.metadata.mulch_flow = SANDBOX_CART_FLOW; }, 'wrong fee metadata': v => { v.metadata.mulch_fee_minor = '1'; },
    'wrong hash': v => { v.metadata.mulch_quote_hash = 'f'.repeat(64); }, 'extra buyer metadata': v => { v.metadata.buyer_token = 'private'; },
    'subtotal pretax': v => { v.subtotal = money('16.00'); }, 'gross mismatch': v => { v.total = money('17.48'); },
    'numeric total': v => { v.total.amount = 17.49; }, 'exponent total': v => { v.total.amount = '1.749e1'; },
    'currency': v => { v.total.currency = 'eur'; }, 'buyer fee': v => { v.amount_charged = money('17.50'); },
    'card surcharge': v => { v.surcharge = money('0.01'); }, 'double tax': v => { v.tax_amount = money('1.49'); },
    'refund': v => { v.refunded_amount = money('0.01'); }, 'extra line': v => { v.line_items.push(v.line_items[0]); },
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async () => {
    const a = attempt(); const proof = payment(a); change(proof); const { adapter, calls } = mock({ a, proof });
    await assert.rejects(adapter.payment(a), unverified); assert.equal(calls.length, 1);
  });
});

test('complete fee page with no application fee or any uncollected application fee returns null, never an inferred fee', async t => {
  const a = attempt();
  const cases = { empty: [], 'processing only': [{ origin: 'processing_fee', settlement_amount: money('0.80'), collected_at: collectedAt }],
    'null collection': [applicationLine(a, { collected_at: null })],
    'missing collection': [(() => { const line = applicationLine(a); delete line.collected_at; return line; })()],
    'partially collected': [applicationLine(a), applicationLine(a, { id: 'fee_pending', collected_at: null })] };
  for (const [name, data] of Object.entries(cases)) await t.test(name, async () => {
    const { adapter, calls } = mock({ a, fees: feePage(data) });
    assert.equal((await adapter.payment(a)).applicationFee, null); assert.equal(calls.length, 2);
  });
});

test('actual fee evidence is summed exactly and mismatched collection is reported truthfully for downstream fee-mismatch handling', async () => {
  const a = attempt();
  const mismatched = await mock({ a, fees: feePage([applicationLine(a, { settlement_amount: money('0.48') })]) }).adapter.payment(a);
  assert.deepEqual(mismatched.applicationFee, { amountMinor: '48', collectedAt });
  assert.notEqual(mismatched.applicationFee.amountMinor, a.fee.fee_minor, 'Adapter must not substitute the frozen expected amount');
  const earlier = '2026-11-29T21:00:30.000Z';
  const fees = feePage([applicationLine(a, { id: 'fee_part1', settlement_amount: money('0.20'), collected_at: earlier }),
    { origin: 'processing_fee', collected_at: null, settlement_amount: money('0.80') },
    applicationLine(a, { id: 'fee_part2', settlement_amount: money('0.29') })]);
  assert.deepEqual((await mock({ a, fees }).adapter.payment(a)).applicationFee, { amountMinor: '49', collectedAt });
});

test('fee pagination and malformed page envelopes fail closed rather than returning incomplete totals', async t => {
  const a = attempt(); const data = [applicationLine(a)];
  const pages = { 'next page': { data, page_info: { has_next_page: true } }, 'missing pagination': { data },
    'null pagination': { data, page_info: null }, 'ambiguous pagination': { data, page_info: { has_next_page: 'false' } },
    'missing data': { page_info: { has_next_page: false } }, 'nonarray data': feePage({}),
    'over bounded page': feePage(Array.from({ length: 101 }, (_, index) => ({ ...data[0], id: `fee_${index}` }))) };
  for (const [name, fees] of Object.entries(pages)) await t.test(name, async () => {
    const { adapter, calls } = mock({ a, fees }); await assert.rejects(adapter.payment(a), unverified); assert.equal(calls.length, 2);
  });
});

test('collected fee settlement requires exact USD decimal-string money, never nominal or foreign-currency amounts', async t => {
  const a = attempt();
  const settlements = { missing: undefined, null: null, numeric: money(0.49), exponent: money('4.9e-1'),
    'extra precision': money('0.490'), negative: money('-0.49'), 'leading zero': money('00.49'),
    foreign: { ...money('0.49'), currency: 'eur' }, 'uppercase USD': { ...money('0.49'), currency: 'USD' },
    'wrong decimals': { ...money('0.49'), decimals: 3 }, 'string decimals': { ...money('0.49'), decimals: '2' } };
  for (const [name, settlement_amount] of Object.entries(settlements)) await t.test(name, async () => {
    const line = applicationLine(a, { settlement_amount, amount: money('0.49') });
    await assert.rejects(mock({ a, fees: feePage([line]) }).adapter.payment(a), unverified);
  });
});

test('collected fee rejects invalid and future collection timestamps', async t => {
  const a = attempt();
  for (const [name, collected_at] of Object.entries({ invalid: 'not-a-date', empty: '', future: '2099-01-01T00:00:00Z' })) {
    await t.test(name, async () => {
      await assert.rejects(mock({ a, fees: feePage([applicationLine(a, { collected_at })]) }).adapter.payment(a), unverified);
    });
  }
});

test('malformed collection evidence cannot be normalized from non-ISO or impossible timestamps', async t => {
  const a = attempt();
  for (const [name, collected_at] of Object.entries({ 'numeric timestamp': 1, 'non-ISO timestamp': '1',
    'impossible calendar date': '2026-02-31T12:00:00Z' })) await t.test(name, async () => {
    await assert.rejects(mock({ a, fees: feePage([applicationLine(a, { collected_at })]) }).adapter.payment(a), unverified);
  });
});

test('duplicate fee identifiers and malformed fee entries must not create ambiguous application-fee totals', async t => {
  const a = attempt(); const line = applicationLine(a);
  for (const [name, data] of Object.entries({ 'duplicate fee ID': [line, structuredClone(line)],
    'null fee entry': [null, line], 'nonobject fee entry': ['malformed', line] })) await t.test(name, async () => {
    await assert.rejects(mock({ a, fees: feePage(data) }).adapter.payment(a), unverified);
  });
});

test('fee GET failure remains bounded and read-only without live fallback or automatic retries', async () => {
  const a = attempt();
  for (const status of [401, 429, 500]) {
    const { adapter, calls } = mock({ a, responseFor: url => url.endsWith('/fees')
      ? new Response(JSON.stringify({ error: { message: 'Offline fee-read refusal' } }), { status }) : payment(a) });
    await assert.rejects(adapter.payment(a), { code: 'sandbox_cart_provider_rejected' });
    assert.equal(calls.length, 2); assert.equal(calls.every(call => call.options.method === 'GET'), true);
  }
  const { adapter, calls } = mock({ a, responseFor: url => url.endsWith('/fees') ? new Response('malformed-json') : payment(a) });
  await assert.rejects(adapter.payment(a), { code: 'sandbox_cart_provider_unavailable' }); assert.equal(calls.length, 2);
});

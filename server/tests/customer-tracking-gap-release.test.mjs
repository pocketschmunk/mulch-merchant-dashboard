import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createCustomerTrackingCapi, trackingProviderPayload } from '../src/customer-tracking-capi.js';
import { verifiedTrackingPurchase } from '../src/customer-tracking.js';
import { CustomerTrackingRepository } from '../src/customer-tracking-repository.js';

const STORE = randomUUID(), SESSION = randomUUID(), CHECKOUT = randomUUID();
const env = { MULCH_TRACKING_CAPI_ENABLED: 'yes', MULCH_TRACKING_CAPI_APPROVED: 'yes' };
const secret = target => ({ ...target, approved: true, secret: 'synthetic-only-secret', graphVersion: 'v25.0', region: 'eu' });
const target = provider => ({ provider, storeId: STORE, destinationId: provider === 'meta' ? '123456' : 'G-TESTING' });
const session = () => ({ id: SESSION, store_id: STORE, analytics: true, meta_ads: true, google_analytics: true,
  consent_at: new Date(Date.now() - 10000).toISOString(), expires_at: new Date(Date.now() + 10000).toISOString(),
  ad_user_data: false, ad_personalization: false, origin: 'https://store.tracking.test', user_agent: 'Synthetic browser' });
const event = () => ({ id: randomUUID(), store_id: STORE, session_id: SESSION, kind: 'payment', source: 'verified-fee-ledger',
  payment_id: 'pay_synthetic', checkout_id: CHECKOUT, gross_minor: '1099', fee_minor: '31', currency: 'USD',
  occurred_at: new Date().toISOString(), items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 3 }] });
const proof = () => ({ checkout_id: CHECKOUT, store_id: STORE, status: 'succeeded', payment_id: 'pay_synthetic',
  gross_minor: '1099', checkout_gross_minor: '1099', tax_minor: '90', checkout_tax_minor: '90', fee_minor: '31', actual_fee_minor: '31', refunded_minor: '0',
  summary: { currency: 'usd', goodsMinor: '999', shippingMinor: '10', priceMinor: '1009', grossMinor: '1099', taxMinor: '90', taxMode: 'exclusive',
    addedBuyerFeeMinor: '0', items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 3, unitPriceMinor: '333', title: 'Not sent' }] } });
const adapter = fetchImpl => createCustomerTrackingCapi({ env, secrets: { resolveTrackingDestination: async value => secret(value) }, fetchImpl });

test('tracking gap: exclusive invoice emits exact GA4 net goods, tax, shipping and item price, not gross value or fee', () => {
  const verified = verifiedTrackingPurchase(proof()); assert.equal(verified.net_goods_verified, true);
  const payload = trackingProviderPayload('google', { ...event(), ...verified }, session());
  const params = payload.events[0].params;
  assert.equal(params.value, 9.99); assert.equal(params.tax, 0.9); assert.equal(params.shipping, 0.1);
  assert.equal(params.currency, 'USD'); assert.equal(params.items[0].price, 3.33); assert.equal(params.items[0].quantity, 3);
  assert.equal(params.transaction_id, 'pay_synthetic'); assert.doesNotMatch(JSON.stringify(payload), /Not sent|fee|email|address/);
  assert.equal(trackingProviderPayload('meta', { ...event(), ...verified }, session()).data[0].custom_data.value, 10.99);
});
test('tracking gap: tax-inclusive item prices are never misrepresented as net GA4 revenue', () => {
  const value = proof(); value.summary.taxMode = 'inclusive'; value.summary.grossMinor = value.gross_minor = value.checkout_gross_minor = '1009';
  const verified = verifiedTrackingPurchase(value); assert.equal(verified.net_goods_verified, false);
  const params = trackingProviderPayload('google', { ...event(), ...verified }, session()).events[0].params;
  for (const field of ['value','tax','shipping']) assert.equal(params[field], undefined);
  assert.equal(params.items[0].price, undefined); assert.equal(params.currency, 'USD');
});
test('tracking gap: malformed, currencyless, duplicate and inconsistent immutable invoices fail closed', () => {
  for (const mutate of [p => { delete p.summary.currency; }, p => { p.summary.currency = 'eur'; }, p => { p.summary.goodsMinor = '998'; },
    p => { p.summary.items[0].unitPriceMinor = '1.00'; }, p => { p.summary.items.push({ ...p.summary.items[0] }); },
    p => { p.summary.grossMinor = '999'; }, p => { p.summary.shippingMinor = '11'; }, p => { p.fee_minor = 'bad'; },
    p => { p.summary.addedBuyerFeeMinor = '1'; }]) { const value = proof(); mutate(value); assert.equal(verifiedTrackingPurchase(value), null); }
});
test('tracking gap: per-store resolver binding rejects foreign secrets and no diagnostic exposes them', async () => {
  let calls = 0;
  const capi = createCustomerTrackingCapi({ env, secrets: { resolveTrackingDestination: async value => ({ ...secret(value), storeId: randomUUID() }) },
    fetchImpl: async () => { calls++; throw new Error('Must not send'); } });
  assert.deepEqual(await capi.diagnose(target('meta')), { ready: false, issue: 'credentials_unavailable' });
  assert.equal((await capi.send(target('meta'), event(), session())).issue, 'destination_unavailable'); assert.equal(calls, 0);
  const broken = createCustomerTrackingCapi({ env, secrets: { resolveTrackingDestination: async () => { throw new Error('private-token buyer@example.test'); } } });
  assert.doesNotMatch(JSON.stringify(await broken.diagnose(target('google'))), /private-token|buyer@/);
  assert.deepEqual(await createCustomerTrackingCapi().diagnose(target('meta')), { ready: false, issue: 'delivery_disabled' });
  assert.deepEqual(await createCustomerTrackingCapi({ env: { ...env, MULCH_TRACKING_CAPI_APPROVED: 'no' } }).diagnose(target('meta')), { ready: false, issue: 'approval_missing' });
});
test('tracking gap: wrong buyer/session/store, expired consent and invalid purchase claims make zero transport calls', async () => {
  let calls = 0; const capi = adapter(async () => { calls++; return new Response(null, { status: 204 }); });
  for (const patch of [{ store_id: randomUUID() }, { session_id: randomUUID() }, { source: 'browser' }, { currency: 'EUR' }, { gross_minor: 'bad' }])
    assert.equal((await capi.send(target('google'), { ...event(), ...patch }, session())).state, 'rejected');
  for (const patch of [{ expires_at: new Date(0).toISOString() }, { google_analytics: false }, { revoked_at: new Date().toISOString() }])
    assert.equal((await capi.send(target('google'), event(), { ...session(), ...patch })).state, 'rejected');
  assert.equal(calls, 0);
});
test('tracking gap: network losses for both providers are terminal unknown and sanitized, never retry', async () => {
  const capi = adapter(async () => { throw new Error('api_secret=private buyer@example.test'); });
  for (const provider of ['meta','google']) {
    const outcome = await capi.send(target(provider), event(), session());
    assert.deepEqual(outcome, { state: 'unknown', issue: 'provider_unknown' }); assert.doesNotMatch(JSON.stringify(outcome), /private|buyer@|api_secret/);
  }
});
test('tracking gap: Meta unreadable or oversized successful receipts remain unknown; only explicit 429/5xx retry', async () => {
  for (const response of [() => new Response('not-json', { status: 200 }), () => new Response('x'.repeat(32769), { status: 200 }),
    () => Response.json({ events_received: 0 }), () => Response.json({ events_received: 1, error: { message: 'Private provider detail' } })])
    assert.equal((await adapter(async () => response()).send(target('meta'), event(), session())).state, 'unknown');
  for (const status of [429, 500, 503]) assert.equal((await adapter(async () => new Response('', { status })).send(target('meta'), event(), session())).state, 'retry');
  assert.equal((await adapter(async () => new Response('', { status: 400 })).send(target('meta'), event(), session())).state, 'rejected');
});
test('tracking gap: GA4 EU HTTPS transport keeps secrets server-side and 2xx is transport-only; no validation/test events sent', async () => {
  let call;
  const outcome = await adapter(async (url, options) => { call = { url, options }; return new Response(null, { status: 204 }); }).send(target('google'), event(), session());
  assert.equal(outcome.state, 'received'); assert.match(call.url, /^https:\/\/region1\.google-analytics\.com\/mp\/collect\?/);
  assert.equal(call.options.redirect, 'error'); assert.equal(call.options.credentials, 'omit'); assert.equal(call.options.referrerPolicy, 'no-referrer');
  assert.ok(call.options.signal); assert.doesNotMatch(call.options.body, /synthetic-only-secret|test_event_code|debug_mode/);
});
test('tracking gap: repository SQL freezes terminal receipts and refuses invalid retry transitions', async () => {
  const statements = []; const repository = new CustomerTrackingRepository({ query: async (sql, params) => { statements.push({ sql, params }); return { rows: [] }; } });
  assert.equal(await repository.finishJob(randomUUID(), 'received'), false);
  assert.match(statements[0].sql, /WHERE id=\$1 AND state='sending'/); assert.match(statements[0].sql, /provider='meta' AND attempts<5/);
  await assert.rejects(() => repository.finishJob(randomUUID(), 'pending', 'provider_unknown'), /Invalid tracking receipt/);
  await assert.rejects(() => repository.finishJob(randomUUID(), 'unknown', 'private-token'), /Invalid tracking receipt/);
});
test('tracking destinations: enqueue reports conflict honestly and legacy drafts never activate without destination schema', async () => {
  const statements = []; const repository = new CustomerTrackingRepository({ query: async (sql, params) => { statements.push({ sql, params }); return { rows: sql.includes('count(*)::int AS count') ? [{ count: 0 }] : [] }; } });
  assert.equal(await repository.enqueue(event(), target('google')), false);
  assert.match(statements.at(-1).sql, /ON CONFLICT\(event_id,provider\) DO NOTHING RETURNING id/);
  assert.deepEqual(await repository.targets(STORE), []); assert.match(statements.at(-1).sql, /version=28/); assert.doesNotMatch(statements.at(-1).sql, /mulch_app_resources/);
});
test('tracking gap: claim crash recovery never replays unknown Meta or Google and bounds pending retries to deduplication window', async () => {
  const statements = []; const client = { query: async sql => { statements.push(sql); return { rows: [] }; }, release() {} };
  const repository = new CustomerTrackingRepository({ connect: async () => client }); assert.equal(await repository.claim(), null);
  const recovery = statements.find(sql => sql.includes('WITH expired'));
  assert.match(recovery, /SET state='unknown'/); assert.doesNotMatch(recovery, /THEN 'pending'/);
  const claim = statements.find(sql => sql.includes("SELECT * FROM mulch_tracking_outbox WHERE state='pending'"));
  assert.match(claim, /provider='meta' OR attempts=0/); assert.match(claim, /interval '47 hours'/);
});

test('tracking gap: parent order-discount receipts preserve exact gross conversion but are count-only without net unit allocation', () => {
  const value = proof(); Object.assign(value.summary, { goodsMinor: '899', originalGoodsMinor: '999', discountMinor: '100', priceMinor: '909', grossMinor: '999' });
  value.gross_minor = value.checkout_gross_minor = '999';
  const purchase = verifiedTrackingPurchase(value); assert.equal(purchase.net_goods_verified, false); assert.equal(purchase.gross_minor, '999');
  assert.equal(trackingProviderPayload('google', { ...event(), ...purchase }, session()).events[0].params.value, undefined);
  assert.equal(trackingProviderPayload('meta', { ...event(), ...purchase }, session()).data[0].custom_data.value, 9.99);
  value.summary.discountMinor = '99'; assert.equal(verifiedTrackingPurchase(value), null);
});
test('tracking gap: immutable checkout columns override inconsistent summary price or tax mode', () => {
  assert.equal(verifiedTrackingPurchase({ ...proof(), checkout_price_minor: 'wrong' }), null);
  assert.equal(verifiedTrackingPurchase({ ...proof(), checkout_tax_mode: 'inclusive' }), null);
  assert.equal(verifiedTrackingPurchase({ ...proof(), checkout_price_minor: '1009', checkout_tax_mode: 'exclusive' }).net_goods_verified, true);
});
test('tracking gap: legacy uncertain Meta pending jobs are quarantined and excluded from claiming', async () => {
  const statements = []; const client = { query: async sql => { statements.push(sql); return { rows: [] }; }, release() {} };
  await new CustomerTrackingRepository({ connect: async () => client }).claim();
  assert.match(statements.find(sql => sql.includes('WITH invalid')), /last_issue='provider_unknown'/);
  assert.match(statements.find(sql => sql.includes("SELECT * FROM mulch_tracking_outbox WHERE state='pending'")), /last_issue IS NULL OR last_issue='provider_retry'/);
});

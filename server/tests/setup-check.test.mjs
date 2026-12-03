import test from 'node:test';
import assert from 'node:assert/strict';
import { setupChecks } from '../src/readiness.js';

const STORE = Object.freeze({
  id: 'SECRET_STORE_ID', shopDomain: 'mulch-integration-test.myshopify.com', plan: 'premium',
  readiness: Object.freeze({ shopify: 'verified', consent: true }),
  paymentConnection: Object.freeze({ environment: 'sandbox', state: 'verified' }),
});
const FEES = Object.freeze({ reviewRequired: false, unresolvedAttemptId: null });
const EXISTING_IDS = ['plan', 'shopify', 'country', 'consent', 'payments', 'review', 'ledger', 'runtime', 'ai-mcp'];
const SANDBOX_IDS = ['sandbox-capture', 'sandbox-fees', 'sandbox-order'];
const EMPTY = Object.freeze({ capturedCount: 0, testOrderCount: 0, pendingCount: 0, reviewCount: 0,
  capturedGrossMinor: '0', expectedFeeMinor: '0', collectedFeeMinor: '0' });
const SUCCESS = Object.freeze({ ...EMPTY, capturedCount: 1, testOrderCount: 1,
  capturedGrossMinor: '3295', expectedFeeMinor: '92', collectedFeeMinor: '92' });
function report(summary = SUCCESS, envelope = {}) {
  return { environment: 'sandbox', currencyCode: 'USD', period: '30d', summary,
    items: [{ id: 'SECRET_CART_ID', paymentId: 'SECRET_PAYMENT_ID', shopifyOrderId: 'SECRET_ORDER_ID',
      native: { customer: { email: 'SECRET_EMAIL' } } }], ...envelope };
}
function checks(sales = report(), store = STORE, fees = FEES) {
  const result = setupChecks(store, fees, sales);
  assert.deepEqual(result.slice(0, EXISTING_IDS.length).map(item => item.id), EXISTING_IDS);
  for (const id of ['payments', 'review', 'runtime', 'ai-mcp']) assert.equal(result.find(item => item.id === id).status, 'blocked');
  for (const item of result) {
    assert.deepEqual(Object.keys(item).sort(), ['detail', 'id', 'label', 'status']);
    assert.ok(['missing', 'configured', 'verified', 'blocked'].includes(item.status));
  }
  assert.doesNotMatch(JSON.stringify(result), /SECRET_|"items"|"native"|https?:\/\//);
  return result;
}
function proof(sales, store = STORE) {
  const result = checks(sales, store).filter(item => SANDBOX_IDS.includes(item.id));
  assert.deepEqual(result.map(item => item.id), SANDBOX_IDS);
  for (const item of result) {
    assert.match(item.detail, /Historical last-30-days sandbox USD fake-money proof only/);
    assert.match(item.detail, /not KYC, live activation, fulfillment, payouts, tax or discount verification/);
    assert.match(item.detail, /Refunds remain deferred/);
  }
  return result;
}
const statuses = result => result.map(item => item.status);

test('successful stored sandbox proof verifies only the three sandbox ids, not production readiness', () => {
  assert.deepEqual(statuses(proof(report(Object.freeze({ ...SUCCESS })))), ['verified', 'verified', 'verified']);
  const result = checks();
  assert.match(result.find(item => item.id === 'plan').detail, /server enforces its current verification lease on each request/);
  assert.match(result.find(item => item.id === 'plan').detail, /not a fresh provider call/);
  assert.match(result.find(item => item.id === 'shopify').detail, /does not verify payment processing or live order write-back/);
  assert.equal(result.find(item => item.id === 'ledger').status, 'configured');
  assert.equal(checks(report(), STORE, { reviewRequired: true }).find(item => item.id === 'ledger').status, 'blocked');
});

test('empty sandbox history explicitly lacks capture, fee and TEST-order proof', () => {
  assert.deepEqual(statuses(proof(report(EMPTY))), ['missing', 'missing', 'missing']);
});

test('pending preparations and requested fees alone are not capture or collection proof', () => {
  const result = proof(report({ ...EMPTY, pendingCount: 1 }));
  assert.deepEqual(statuses(result), ['configured', 'configured', 'configured']);
  assert.match(result[0].detail, /pending; no owned payment capture/);
  assert.match(result[1].detail, /requested fee alone is not collected proof/);
  assert.match(result[2].detail, /pending or missing/);
});

test('capture before actual fee collection and TEST order remains explicitly incomplete', () => {
  const result = proof(report({ ...SUCCESS, testOrderCount: 0, collectedFeeMinor: '0' }));
  assert.deepEqual(statuses(result), ['verified', 'configured', 'configured']);
  assert.match(result[1].detail, /actual fee collection is pending or missing/);
});

test('partial history does not claim every preparation or captured payment completed', () => {
  const result = proof(report({ ...SUCCESS, capturedCount: 2, pendingCount: 1,
    capturedGrossMinor: '6590', expectedFeeMinor: '184', collectedFeeMinor: '184' }));
  assert.deepEqual(statuses(result), ['verified', 'verified', 'verified']);
  for (const item of result) assert.match(item.detail, /Additional preparations remain pending/);
  assert.match(result[2].detail, /TEST-order proof is partial/);
});

test('any review-required history blocks all sandbox proof, including previously successful evidence', () => {
  assert.deepEqual(statuses(proof(report({ ...SUCCESS, reviewCount: 1 }))), ['blocked', 'blocked', 'blocked']);
  assert.deepEqual(statuses(proof(report({ ...EMPTY, pendingCount: 1, reviewCount: 1 }))), ['blocked', 'blocked', 'blocked']);
});

test('zero, uncollected and mismatched fees never become verified collection', async t => {
  for (const [name, expected, actual, status, detail] of [
    ['zero expected and actual', '0', '0', 'configured', /zero fees do not prove collection/],
    ['expected but not collected', '92', '0', 'configured', /requested fees alone are not collected proof/],
    ['less collected than expected', '92', '91', 'blocked', /do not exactly match/],
    ['more collected than expected', '92', '93', 'blocked', /do not exactly match/],
    ['unexpected collected fee', '0', '92', 'blocked', /do not exactly match/],
  ]) await t.test(name, () => {
    const result = proof(report({ ...SUCCESS, testOrderCount: 0, expectedFeeMinor: expected, collectedFeeMinor: actual }));
    assert.equal(result[0].status, 'verified'); assert.equal(result[1].status, status); assert.match(result[1].detail, detail);
    assert.equal(result[2].status, 'configured');
  });
});

test('positive exact integer cents retain equality and differences beyond JavaScript safe integers', () => {
  const amount = '18446744073709551614';
  const summary = { ...SUCCESS, capturedGrossMinor: '999999999999999999999', expectedFeeMinor: amount, collectedFeeMinor: amount };
  assert.equal(proof(report(summary))[1].status, 'verified');
  assert.equal(proof(report({ ...summary, collectedFeeMinor: '18446744073709551615' }))[1].status, 'blocked');
});

test('missing, disabled, foreign and wrong-scope reports add no sandbox proof', async t => {
  const cases = [
    ['missing', undefined], ['disabled', null], ['false', false],
    ['live environment', report(SUCCESS, { environment: 'live' })],
    ['foreign currency', report(SUCCESS, { currencyCode: 'EUR' })],
    ['different period', report(SUCCESS, { period: '7d' })],
    ['missing environment', report(SUCCESS, { environment: undefined })],
    ['foreign shop', report(), { ...STORE, shopDomain: 'foreign.myshopify.com' }],
    ['missing shop', report(), { ...STORE, shopDomain: undefined }],
  ];
  for (const [name, sales, store = STORE] of cases) await t.test(name, () => {
    const result = checks(sales === undefined ? null : sales, store);
    assert.deepEqual(result.map(item => item.id), EXISTING_IDS);
  });
  assert.deepEqual(setupChecks(STORE, FEES).map(item => item.id), EXISTING_IDS);
});

test('malformed or inconsistent summaries never manufacture green sandbox proof', async t => {
  const cases = [
    ['missing summary', undefined], ['null summary', null], ['array summary', []], ['string summary', 'verified'],
    ['missing count', { ...SUCCESS, reviewCount: undefined }],
    ['string count', { ...SUCCESS, capturedCount: '1' }],
    ['fractional count', { ...SUCCESS, pendingCount: 0.5 }],
    ['negative count', { ...SUCCESS, reviewCount: -1 }],
    ['NaN count', { ...SUCCESS, pendingCount: NaN }],
    ['infinite count', { ...SUCCESS, pendingCount: Infinity }],
    ['unsafe count', { ...SUCCESS, capturedCount: Number.MAX_SAFE_INTEGER + 1 }],
    ['unsafe total count', { ...SUCCESS, capturedCount: Number.MAX_SAFE_INTEGER, pendingCount: 1 }],
    ['more TEST orders than captures', { ...SUCCESS, testOrderCount: 2 }],
    ['too many reviews', { ...SUCCESS, reviewCount: 2 }],
    ['amounts without captures', { ...SUCCESS, capturedCount: 0, testOrderCount: 0 }],
    ['numeric cents', { ...SUCCESS, expectedFeeMinor: 92 }],
    ['decimal cents', { ...SUCCESS, expectedFeeMinor: '92.0' }],
    ['negative cents', { ...SUCCESS, collectedFeeMinor: '-92' }],
    ['padded cents', { ...SUCCESS, expectedFeeMinor: '092', collectedFeeMinor: '092' }],
    ['whitespace cents', { ...SUCCESS, collectedFeeMinor: '92 ' }],
    ['exponent cents', { ...SUCCESS, capturedGrossMinor: '3.295e3' }],
    ['missing gross cents', { ...SUCCESS, capturedGrossMinor: undefined }],
  ];
  for (const [name, summary] of cases) await t.test(name, () => {
    assert.deepEqual(checks(report(summary, { summary })).map(item => item.id), EXISTING_IDS);
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { reconcileSandboxCartFee } from '../src/sandbox-cart-fee-engine.js';

const ROOT = 'biz_ErfFBxmtTYn871';
const policy = 'mulch-2026-11-24-280-150-50';
const iso = () => new Date(Date.now() - 1000).toISOString();
function fixture() {
  const attempt = { id: randomUUID(), store_id: randomUUID(), owner_id: randomUUID(), account_id: 'biz_childFixture',
    quote_id: randomUUID(), payment_id: `pay_${randomUUID().replaceAll('-', '')}`, payment_flow: 'merchant-v1' };
  const durablePaymentId = attempt.payment_id;
  const quote = { version: 1, currencyCode: 'USD', ready: true, taxesIncluded: false, total: '10.00', tax: '1.00',
    lines: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }] };
  attempt.quote_hash = createHash('sha256').update(JSON.stringify(quote)).digest('hex');
  const fee = { checkout_id: attempt.id, store_id: attempt.store_id, owner_id: attempt.owner_id, account_id: attempt.account_id,
    parent_account_id: ROOT, quote_id: attempt.quote_id, quote_hash: attempt.quote_hash, policy_version: policy,
    gross_minor: '1000', tax_minor: '100', fee_minor: '28', basis_points: 280, lifetime_before_minor: '0',
    payment_id: null, actual_fee_minor: null, paid_at: null, collected_at: null, issue_code: null, counted_at: null, ready: false };
  const state = { row: { ...fee }, capturedCount: 0, lifetimeGrossMinor: '0', settlementCount: 0, proofs: [] };
  const calls = [];
  const fees = {
    async get() { return { ...state.row }; },
    async capture(bound, proof, actual) {
      const row = state.row;
      assert.equal(bound.payment_id, durablePaymentId, 'durable cart payment ID reaches the native ledger');
      assert.equal(proof.id, bound.payment_id);
      assert.equal(proof.amount, '10.00');
      calls.push(actual === null ? 'capture' : 'settle');
      state.proofs.push({ bound: { ...bound }, payment: { ...proof }, actual: actual && { ...actual } });
      if (!row.counted_at) {
        state.capturedCount += 1;
        state.lifetimeGrossMinor = (BigInt(state.lifetimeGrossMinor) + BigInt(row.gross_minor)).toString();
        row.payment_id = proof.id; row.paid_at = proof.paidAt; row.counted_at = new Date().toISOString();
      } else {
        assert.equal(row.payment_id, proof.id);
        assert.equal(row.paid_at, proof.paidAt);
      }
      if (actual) {
        assert.deepEqual(Object.keys(actual).sort(), ['amountMinor', 'collectedAt']);
        const settled = row.actual_fee_minor === row.fee_minor && row.collected_at != null;
        if (settled) {
          assert.equal(actual.amountMinor, row.actual_fee_minor);
          assert.equal(actual.collectedAt, row.collected_at);
        } else {
          state.settlementCount += 1;
          row.actual_fee_minor = actual.amountMinor; row.collected_at = actual.collectedAt;
          row.issue_code = actual.amountMinor === row.fee_minor ? null : 'fee_mismatch';
        }
      }
      row.ready = row.payment_id != null && row.counted_at != null && row.actual_fee_minor === row.fee_minor
        && row.collected_at != null && row.issue_code === null;
      return { ...row };
    },
    async review(_attempt, code) {
      calls.push(`review:${code}`);
      state.row.issue_code = code; state.row.ready = false;
      return { ...state.row };
    },
  };
  const payment = { id: attempt.payment_id, amount: quote.total, currencyCode: 'USD', paidAt: iso(),
    applicationFee: { amountMinor: '28', collectedAt: iso() } };
  return { attempt, quote, fee, payment, fees, calls, state };
}

for (const [name, mutate] of [
  ['account tamper', f => { f.attempt.account_id = 'biz_other'; }],
  ['gross tamper', f => { f.payment.amount = '11.00'; }],
  ['tax tamper', f => { f.fee.tax_minor = '0'; }],
  ['quote identity tamper', f => { f.quote.total = '11.00'; }],
  ['payment identity tamper', f => { f.payment.id = 'pay_other'; }],
  ['conflicting fee payment identity', f => { f.fee.payment_id = 'pay_other'; }],
  ['fee policy tamper', f => { f.fee.policy_version = 'other'; }],
  ['attempt policy tamper', f => { f.attempt.policy_version = 'other'; }],
  ['fee parent tamper', f => { f.fee.parent_account_id = 'biz_other'; }],
  ['fee flow tamper', f => { f.fee.payment_flow = 'root'; }],
  ['declined payment', f => { f.payment.status = 'failed'; }],
  ['invalid paid date', f => { f.payment.paidAt = 'not-a-date'; }],
  ['rolled-over paid calendar date', f => { f.payment.paidAt = '2026-02-30T00:00:00.000Z'; }],
  ['non-ISO paid date', f => { f.payment.paidAt = '2026-01-01'; }],
  ['future paid date', f => { f.payment.paidAt = new Date(Date.now() + 60000).toISOString(); }],
  ['invalid fee date', f => { f.payment.applicationFee.collectedAt = 'not-a-date'; }],
  ['rolled-over fee calendar date', f => { f.payment.applicationFee.collectedAt = '2026-02-30T00:00:00.000Z'; }],
  ['invalid fee time', f => { f.payment.applicationFee.collectedAt = '2026-01-01T24:00:00.000Z'; }],
  ['future fee date', f => { f.payment.applicationFee.collectedAt = new Date(Date.now() + 60000).toISOString(); }],
  ['fee predating payment', f => { f.payment.applicationFee.collectedAt = new Date(Date.parse(f.payment.paidAt) - 1).toISOString(); }],
  ['negative fee amount', f => { f.payment.applicationFee.amountMinor = '-1'; }],
  ['fractional fee amount', f => { f.payment.applicationFee.amountMinor = '28.0'; }],
  ['numeric fee amount', f => { f.payment.applicationFee.amountMinor = 28; }],
  ['noncanonical fee amount', f => { f.payment.applicationFee.amountMinor = '028'; }],
  ['out-of-range fee amount', f => { f.payment.applicationFee.amountMinor = '9223372036854775808'; }],
  ['extraneous fee provider identity', f => { f.payment.applicationFee.paymentId = 'pay_other'; }],
  ['extraneous matching fee identity', f => { f.payment.applicationFee.paymentId = f.attempt.payment_id; }],
  ['optional native account mismatch', f => { f.payment.account_id = 'biz_other'; }],
  ['optional normalized account mismatch', f => { f.payment.accountId = 'biz_other'; }],
  ['optional native quote mismatch', f => { f.payment.quote_id = randomUUID(); }],
  ['optional native attempt mismatch', f => { f.payment.attempt_id = randomUUID(); }],
  ['optional native store mismatch', f => { f.payment.store_id = randomUUID(); }],
  ['optional native parent mismatch', f => { f.payment.parent_account_id = 'biz_other'; }],
  ['optional native checkout mismatch', f => { f.attempt.checkout_configuration_id = 'ch_expected'; f.payment.checkout_configuration_id = 'ch_other'; }],
  ['optional native variant mismatch', f => { f.attempt.variant_id = 'plan_expected'; f.payment.variant_id = 'plan_other'; }],
  ['production payment evidence', f => { f.payment.environment = 'production'; }],
  ['foreign provider evidence', f => { f.payment.provider = 'stripe'; }],
]) test(`rejects ${name} before ledger writes`, async () => {
  const f = fixture(); mutate(f);
  await assert.rejects(reconcileSandboxCartFee(f), error => {
    assert.match(error.code, /^sandbox_cart_/);
    return true;
  });
  assert.deepEqual(f.calls, []);
  assert.equal(f.state.capturedCount, 0);
});

for (const method of ['get', 'capture', 'review']) test(`requires callable fees.${method}`, async () => {
  const f = fixture(); f.fees[method] = null;
  await assert.rejects(reconcileSandboxCartFee(f), { code: 'sandbox_cart_fees_unconfigured', status: 503 });
  assert.deepEqual(f.calls, []);
});

test('first native capture settles a null-payment reservation with absent capture timestamps through the shared engine', async () => {
  const f = fixture();
  for (const key of ['paid_at', 'counted_at', 'collected_at']) { delete f.fee[key]; delete f.state.row[key]; }
  assert.equal(f.fee.payment_id, null);
  const result = await reconcileSandboxCartFee(f);
  assert.equal(result.ready, true);
  assert.equal(result.paymentId, f.attempt.payment_id);
  assert.equal(result.expectedFeeMinor, '28');
  assert.equal(result.actualFeeMinor, '28');
  assert.equal(result.issue, null);
  assert.equal(result.engine.status, 'succeeded');
  assert.equal(result.engine.payment_id, f.attempt.payment_id);
  assert.equal(result.engine.fee_minor, '28');
  assert.equal(result.engine.actual_fee_minor, '28');
  assert.equal(result.normalizedQuote.id, f.attempt.quote_id);
  assert.equal(result.normalizedQuote.taxMinor, '100');
  assert.equal(result.normalizedQuote.taxTreatment, 'exclusive');
  assert.equal(f.state.row.paid_at, f.payment.paidAt);
  assert.equal(f.state.row.collected_at, f.payment.applicationFee.collectedAt);
  assert.equal(f.state.capturedCount, 1);
  assert.equal(f.state.lifetimeGrossMinor, '1000');
  assert.deepEqual(f.calls, ['capture', 'settle']);
});

test('duplicate reconciliation counts one actual customer capture and one unique settled receipt', async () => {
  const f = fixture();
  const first = await reconcileSandboxCartFee(f);
  const countedAt = f.state.row.counted_at;
  const second = await reconcileSandboxCartFee(f);
  assert.equal(first.ready, true);
  assert.equal(second.ready, true);
  assert.equal(second.actualFeeMinor, '28');
  assert.equal(f.state.capturedCount, 1);
  assert.equal(f.state.lifetimeGrossMinor, '1000');
  assert.equal(f.state.settlementCount, 1);
  assert.equal(f.state.row.counted_at, countedAt);
  assert.equal(f.state.row.collected_at, f.payment.applicationFee.collectedAt);
  assert.deepEqual(f.calls, ['capture', 'settle', 'capture', 'settle']);
});

test('pending application-fee evidence never passes readiness', async () => {
  const f = fixture(); f.payment.applicationFee = null;
  const result = await reconcileSandboxCartFee(f);
  assert.equal(result.ready, false);
  assert.equal(result.expectedFeeMinor, '28');
  assert.equal(result.actualFeeMinor, null);
  assert.equal(result.engine.status, 'pending');
  assert.equal(f.state.capturedCount, 1);
  assert.deepEqual(f.calls, ['capture']);
});

test('mismatched application fee persists actual receipt before shared-engine review and stays blocked on replay', async () => {
  const f = fixture(); f.payment.applicationFee = { amountMinor: '14', collectedAt: iso() };
  const result = await reconcileSandboxCartFee(f);
  assert.equal(result.ready, false);
  assert.equal(result.expectedFeeMinor, '28');
  assert.equal(result.actualFeeMinor, '14');
  assert.equal(result.issue, 'application_fee_collection_mismatch');
  assert.equal(result.engine.status, 'review');
  assert.equal(result.engine.actual_fee_minor, '14');
  assert.equal(f.state.row.actual_fee_minor, '14');
  assert.equal(f.state.row.collected_at, f.payment.applicationFee.collectedAt);
  assert.equal(f.state.row.issue_code, 'application_fee_collection_mismatch');
  assert.deepEqual(f.calls, ['capture', 'settle', 'review:application_fee_collection_mismatch']);
  const replay = await reconcileSandboxCartFee(f);
  assert.equal(replay.ready, false);
  assert.equal(replay.actualFeeMinor, '14');
  assert.equal(replay.issue, 'application_fee_collection_mismatch');
  assert.equal(f.state.capturedCount, 1);
  assert.equal(f.state.lifetimeGrossMinor, '1000');
});

test('matching optional native identities remain accepted without requiring raw native evidence', async () => {
  const f = fixture(); f.attempt.checkout_configuration_id = 'ch_expected'; f.attempt.variant_id = 'plan_expected';
  Object.assign(f.payment, { account_id: f.attempt.account_id, quote_id: f.attempt.quote_id, attempt_id: f.attempt.id,
    store_id: f.attempt.store_id, parent_account_id: ROOT, checkout_configuration_id: 'ch_expected',
    variant_id: 'plan_expected', environment: 'sandbox', provider: 'whop', status: 'paid', substatus: 'succeeded' });
  assert.equal((await reconcileSandboxCartFee(f)).ready, true);
});

test('public readiness remains false when the final ledger read reports an issue despite engine success', async () => {
  const f = fixture(), get = f.fees.get;
  let reads = 0;
  f.fees.get = async (...args) => {
    const row = await get(...args);
    return ++reads === 2 ? { ...row, issue_code: 'manual_review', ready: true } : row;
  };
  const result = await reconcileSandboxCartFee(f);
  assert.equal(result.engine.status, 'succeeded');
  assert.equal(result.expectedFeeMinor, '28');
  assert.equal(result.actualFeeMinor, '28');
  assert.equal(result.issue, 'manual_review');
  assert.equal(result.ready, false);
});

test('snapshots payment fee amount and timestamp plus binding and amounts before the first await', async () => {
  const f = fixture(), get = f.fees.get;
  const expectedPaymentId = f.attempt.payment_id, expectedCollectedAt = f.payment.applicationFee.collectedAt;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let reads = 0;
  f.fees.get = async (...args) => { if (++reads === 1) await gate; return get(...args); };
  const pending = reconcileSandboxCartFee(f);
  f.payment.applicationFee.amountMinor = '14';
  f.payment.applicationFee.collectedAt = 'invalid';
  f.payment.applicationFee = null;
  f.payment.amount = '99.00'; f.payment.id = 'pay_other';
  f.fee.fee_minor = '99'; f.fee.gross_minor = '9900';
  f.quote.total = '99.00'; f.attempt.account_id = 'biz_other';
  f.attempt.payment_id = 'pay_other';
  release();
  const result = await pending;
  assert.equal(result.ready, true);
  assert.equal(result.paymentId, expectedPaymentId);
  assert.equal(result.expectedFeeMinor, '28');
  assert.equal(result.actualFeeMinor, '28');
  assert.equal(f.state.row.collected_at, expectedCollectedAt);
  assert.equal(f.state.proofs[1].bound.account_id, 'biz_childFixture');
  assert.deepEqual(f.state.proofs[1].actual, { amountMinor: '28', collectedAt: expectedCollectedAt });
});

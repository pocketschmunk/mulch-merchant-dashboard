import test from 'node:test';
import assert from 'node:assert/strict';
import { provisionApprovedSandboxMerchant } from '../src/sandbox-merchant-provision.js';

const STORE = '4d34a430-95c6-4ca2-9612-bbc841597cb4';
const env = { MULCH_SANDBOX_MERCHANT_PROVISION_ONCE: 'yes', MULCH_SANDBOX: 'yes',
  APP_ORIGIN: 'https://mulch-merchant-dashboard-sandbox.onrender.com', WHOP_ENVIRONMENT: 'disabled',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false' };
function fixture({ existing = false, acquired = true, saved = true, paid = true, failure = false, raced = false } = {}) {
  const calls = []; let released = false;
  const client = { async query(sql, args) {
    calls.push({ sql, args });
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{}] };
    if (sql.includes('FROM mulch_sandbox_merchant_accounts')) return { rows: existing ? [{}] : [] };
    if (sql.includes('FROM mulch_app_stores')) return { rows: saved ? [{ id: STORE,
      owner_id: '11111111-1111-4111-8111-111111111111', shop_domain: 'mulch-integration-test.myshopify.com',
      email: 'main@mulchcheckout.com', name: 'Synthetic Owner', email_verified_at: new Date() }] : [] };
    throw new Error('Unexpected SQL');
  }, release() { released = true; } };
  const pool = { async connect() { calls.push({ connect: true }); return client; } };
  const entitlements = { async refresh(user) { calls.push({ refresh: user }); return { hasAccess: paid }; } };
  const onboarding = { configured: true, async provisionOnce(row) {
    calls.push({ provisionOnce: row }); if (failure) throw new Error('PRIVATE raw-provider-secret');
    if (raced) return { skipped: true, reason: 'durable_intent_exists' };
    return { accountCreated: true, state: 'verification_pending', cardPaymentsStatus: 'active', verificationApproved: false,
      url: 'https://sandbox.whop.com/private?token=PRIVATE', email: 'PRIVATE', accountId: 'PRIVATE' };
  } };
  return { pool, entitlements, onboarding, calls, get released() { return released; } };
}
test('default-off and all live/missing sandbox guards perform no database, billing or account work', async () => {
  for (const changed of [{ MULCH_SANDBOX_MERCHANT_PROVISION_ONCE: undefined }, { MULCH_SANDBOX: 'no' },
    { APP_ORIGIN: 'https://production.example' }, { WHOP_ENVIRONMENT: 'production' },
    { LIVE_PAYMENT_ACTIVATION_APPROVED: 'true' }, { TAX_INCLUSIVE_SANDBOX_VERIFIED: 'true' },
    { ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'true' }, { BUYER_FEES_DISABLED_VERIFIED: 'true' }]) {
    const f = fixture(); assert.equal((await provisionApprovedSandboxMerchant({ ...f, env: { ...env, ...changed } })).skipped, true);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture(); f.onboarding.configured = false;
  assert.equal((await provisionApprovedSandboxMerchant({ ...f, env })).reason, 'sandbox_guard'); assert.deepEqual(f.calls, []);
});
test('any existing immutable intent, including an unknown account-create outcome, prevents startup replay', async () => {
  const f = fixture({ existing: true });
  assert.equal((await provisionApprovedSandboxMerchant({ ...f, env })).reason, 'durable_intent_exists');
  assert.equal(f.calls.some(call => call.provisionOnce || call.refresh), false); assert.equal(f.released, true);
});
test('overlap, missing exact verified owner and genuinely unpaid membership cannot provision', async () => {
  for (const [options, reason] of [[{ acquired: false }, 'already_running'], [{ saved: false }, 'exact_verified_owner_required'],
    [{ paid: false }, 'current_paid_membership_required']]) {
    const f = fixture(options); assert.equal((await provisionApprovedSandboxMerchant({ ...f, env })).reason, reason);
    assert.equal(f.calls.some(call => call.provisionOnce), false); assert.equal(f.released, true);
  }
});
test('fresh paid owner invokes native-guarded one-time onboarding and discards hosted URL and PII', async () => {
  const f = fixture(); const outcome = await provisionApprovedSandboxMerchant({ ...f, env });
  assert.deepEqual(outcome, { skipped: false, accountCreated: true, state: 'verification_pending', cardPaymentsStatus: 'active',
    verificationApproved: false, payoutStatus: 'unavailable_in_sandbox', readyForPayments: false, realChargePerformed: false });
  assert.equal(f.calls.filter(call => call.provisionOnce).length, 1);
  assert.equal(f.calls.find(call => call.provisionOnce).provisionOnce.id, STORE);
  const sql = f.calls.find(call => call.sql?.includes('FROM mulch_app_stores'));
  assert.deepEqual(sql.args, [STORE, 'mulch-integration-test.myshopify.com', 'main@mulchcheckout.com']);
  assert.equal(JSON.stringify(outcome).includes('PRIVATE'), false); assert.equal(f.released, true);
});
test('a public Connect intent created during billing refresh is skipped by the authoritative service-lock path', async () => {
  const f = fixture({ raced: true });
  assert.deepEqual(await provisionApprovedSandboxMerchant({ ...f, env }), { skipped: true, reason: 'durable_intent_exists' });
  assert.equal(f.calls.filter(call => call.provisionOnce).length, 1); assert.equal(f.released, true);
});
test('uncertain provider failure is propagated without retry and always releases the lock', async () => {
  const f = fixture({ failure: true }); await assert.rejects(provisionApprovedSandboxMerchant({ ...f, env }));
  assert.equal(f.calls.filter(call => call.provisionOnce).length, 1); assert.equal(f.released, true);
  assert.equal(f.calls.some(call => call.sql?.includes('pg_advisory_unlock')), true);
});

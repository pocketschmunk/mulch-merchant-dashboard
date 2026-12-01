import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxCustomerCheckout } from '../src/sandbox-customer-checkout.js';
import { SANDBOX_ORIGIN, SANDBOX_TITLE_V2_CREATING } from '../src/sandbox-whop.js';
import { fail } from '../src/security.js';

const env = { MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',
  APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false',
  MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: 'biz_fixture', MULCH_BILLING_ACCOUNT_ID: 'biz_fixture',
  MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_SANDBOX_CUSTOMER_API_KEY: 'fixture-customer-key-only',
  MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fixture-signature-key-only' };
const store = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', owner_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', shop_domain: 'mulch-integration-test.myshopify.com' };

function fixture(options = {}) {
  let attempt = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', store_id: store.id, owner_id: store.owner_id,
    request_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', account_id: 'biz_fixture', state: 'creating', payment_id: null };
  const original = { ...attempt };const queries = [];const created = [];
  const query = async (sql, params = []) => {
    queries.push({ sql, params });
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [] };
    if (sql.startsWith('SELECT id,email')) return { rows: [{ id: store.owner_id, email: 'main@mulchcheckout.com' }] };
    if (sql.startsWith('SELECT * FROM mulch_sandbox_customer_checkouts')) {
      assert.equal(sql.includes('request_id=$2') ? params[1] : params[0], sql.includes('request_id=$2') ? original.request_id : original.id);
      return { rows: [attempt] };
    }
    if (sql.startsWith('UPDATE mulch_sandbox_customer_checkouts SET safe_message=')) {
      assert.match(sql, /state='creating' AND payment_id IS NULL AND checkout_configuration_id IS NULL/);
      assert.equal(params[0], original.id);assert.equal(params[1], SANDBOX_TITLE_V2_CREATING);
      attempt = { ...attempt, safe_message: params[1] };return { rows: [attempt] };
    }
    if (sql.startsWith('UPDATE mulch_sandbox_customer_checkouts SET state=\'checkout_ready\'')) {
      attempt = { ...attempt, state: 'checkout_ready', checkout_configuration_id: params[1], variant_id: params[2], purchase_url: params[3], safe_message: params[4] };
      return { rows: [attempt] };
    }
    throw new Error('Unexpected SQL; fixture forbids inserts and order/payment changes.');
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const flow = createSandboxCustomerCheckout({ pool, env, models: { storeRow: async (owner, id) => {
    assert.equal(owner, store.owner_id);assert.equal(id, store.id);return store;
  } }, shopify: {}, orders: { create() { throw new Error('No order may be written'); } }, whop: {
    create: async (value, revision) => {
      created.push({ attempt: { ...value }, revision });
      if (revision === 1 && options.legacyError) fail(options.legacyError, 'Fixture provider refusal', 502);
      if (revision === 2) {
        assert.equal(attempt.safe_message, SANDBOX_TITLE_V2_CREATING, 'Persist version before provider I/O');
        if (options.v2Error) fail(options.v2Error, 'Fixture uncertain outcome', 503);
      }
      return { id: 'ch_fixture', variantId: 'plan_fixture', purchaseUrl: 'https://sandbox.whop.com/checkout/ch_fixture/' };
    },
    payment() { throw new Error('No payment may be asserted'); },
  } });
  return { flow, original, created, queries, get attempt() { return attempt; } };
}

test('process recovers legacy success without replacement, request revision or order mutation', async () => {
  const f = fixture();const result = await f.flow.process(store, f.original.id);
  assert.equal(result.id, f.original.id);assert.equal(result.state, 'checkout_ready');assert.equal(f.created.length, 1);
  assert.deepEqual(f.created[0], { attempt: f.original, revision: 1 });assert.equal(f.attempt.request_id, f.original.request_id);
  assert.equal(f.queries.some(({ sql }) => sql.startsWith('INSERT') || sql.startsWith('UPDATE mulch_sandbox_customer_checkouts SET safe_message=')), false);
  assert.equal(f.queries.filter(({ sql }) => sql.includes('pg_try_advisory_lock')).length, 2);
  await f.flow.process(store, f.original.id);assert.equal(f.created.length, 1, 'Ready attempt is not recreated');
});

test('only definitive title failure permits durable corrected request on the same attempt', async () => {
  const f = fixture({ legacyError: 'sandbox_checkout_title_rejected' });
  const result = await f.flow.process(store, f.original.id);
  assert.equal(result.id, f.original.id);assert.equal(result.state, 'checkout_ready');
  assert.deepEqual(f.created.map(call => call.revision), [1, 2]);
  assert.equal(f.created[1].attempt.id, f.original.id);assert.equal(f.created[1].attempt.request_id, f.original.request_id);
  assert.equal(f.created[1].attempt.safe_message, SANDBOX_TITLE_V2_CREATING);
  assert.equal(f.queries.some(({ sql }) => sql.startsWith('INSERT')), false);
});

test('other legacy errors never revise the request or fabricate checkout/payment outcome', async () => {
  for (const legacyError of ['sandbox_provider_rejected', 'sandbox_provider_unavailable']) {
    const f = fixture({ legacyError });await assert.rejects(f.flow.process(store, f.original.id), { code: legacyError });
    assert.deepEqual(f.attempt, f.original);assert.deepEqual(f.created.map(call => call.revision), [1]);
    assert.equal(f.queries.some(({ sql }) => sql.startsWith('UPDATE') || sql.startsWith('INSERT')), false);
  }
});

test('uncertain corrected request keeps version2 durably and subsequent explicit retry never returns to legacy', async () => {
  const options = { legacyError: 'sandbox_checkout_title_rejected', v2Error: 'sandbox_provider_unavailable' };
  const f = fixture(options);await assert.rejects(f.flow.process(store, f.original.id), { code: 'sandbox_provider_unavailable' });
  assert.equal(f.attempt.state, 'creating');assert.equal(f.attempt.safe_message, SANDBOX_TITLE_V2_CREATING);
  options.v2Error = null;const result = await f.flow.process(store, f.original.id);
  assert.equal(result.state, 'checkout_ready');assert.deepEqual(f.created.map(call => call.revision), [1, 2, 2]);
  assert.deepEqual(f.created[1].attempt, f.created[2].attempt);
});

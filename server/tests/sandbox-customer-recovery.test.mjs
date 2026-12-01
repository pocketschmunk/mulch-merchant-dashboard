import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxCustomerCheckout } from '../src/sandbox-customer-checkout.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';

const env = { MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',
  APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false',
  MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: 'biz_fixture', MULCH_BILLING_ACCOUNT_ID: 'biz_fixture',
  MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_SANDBOX_CUSTOMER_API_KEY: 'fixture-customer-key-only',
  MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fixture-signature-key-only' };
const store = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', owner_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', shop_domain: 'mulch-integration-test.myshopify.com' };

test('process resumes only the original creating attempt, with stored request identity and no replacement/order mutation', async () => {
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
    create: async value => { created.push({ ...value });return { id: 'ch_fixture', variantId: 'plan_fixture', purchaseUrl: 'https://sandbox.whop.com/checkout/ch_fixture/' }; },
    payment() { throw new Error('No payment may be asserted'); },
  } });
  const result = await flow.process(store, original.id);
  assert.equal(result.id, original.id);assert.equal(result.state, 'checkout_ready');assert.equal(created.length, 1);
  assert.deepEqual(created[0], original);assert.equal(attempt.request_id, original.request_id);
  assert.equal(queries.some(({ sql }) => sql.startsWith('INSERT')), false);
  assert.equal(queries.filter(({ sql }) => sql.includes('pg_try_advisory_lock')).length, 2, 'Attempt and original store-create locks both apply');
  await flow.process(store, original.id);assert.equal(created.length, 1, 'Ready attempt is not recreated');
});

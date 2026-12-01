import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxCustomerCheckout } from '../src/sandbox-customer-checkout.js';
import { AppError } from '../src/security.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';

const PRIVATE = 'synthetic-private-provider-token@example.invalid';
const fixture = { MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false', MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_BILLING_ACCOUNT_ID: 'biz_sandboxFixture', MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: 'biz_sandboxFixture', MULCH_SANDBOX_CUSTOMER_API_KEY: 'fake-offline-api-key-0000', MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fakeOfflineSigningSecret0000' };
const store = { id: '4d34a430-95c6-4ca2-9612-bbc841597cb4', owner_id: 'fce2454b-8ea6-46a1-aaf1-8ed6895d61bb', shop_domain: 'mulch-integration-test.myshopify.com' };
const MARKER = '2026-12-01T21:00:00Z';
function harness(reconcile, accessError) {
  let attempt = { id: '21e35542-3137-4b1f-87f5-3ad1240f06d8', store_id: store.id, owner_id: store.owner_id, state: 'order_uncertain', payment_id: 'pay_fixture', order_write_started_at: MARKER };
  const calls = { write: 0, reconcile: 0, payment: 0, sql: [] };
  const client = { release() {}, async query(sql, params) {
    calls.sql.push(sql);
    if (sql.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
    if (sql.startsWith('SELECT pg_advisory_unlock')) return { rows: [{}] };
    if (sql.startsWith('SELECT id,email FROM mulch_users')) return { rows: [{ id: store.owner_id, email: 'main@mulchcheckout.com' }] };
    if (sql.startsWith('SELECT * FROM mulch_sandbox_customer_checkouts')) return { rows: [{ ...attempt }] };
    if (sql.startsWith("UPDATE mulch_sandbox_customer_checkouts SET state=CASE WHEN order_write_started_at")) { attempt = { ...attempt, safe_message: null };return { rows: [] }; }
    if (sql.startsWith('UPDATE mulch_sandbox_customer_checkouts SET state=$2')) { attempt = { ...attempt, state: params[1], safe_message: params[2] };return { rows: [] }; }
    throw new Error('Unexpected fixture query: ' + sql);
  } };
  const service = createSandboxCustomerCheckout({ pool: { connect: async () => client, query: client.query.bind(client) }, env: fixture,
    models: { storeRow: async () => store },
    shopify: { withSandboxOrderAccess: async (_, work) => {
      if (accessError) throw accessError;
      return work({ shop: store.shop_domain, shopId: 'gid://shopify/Shop/84411351291', token: PRIVATE, deadline: Date.now() + 20000 });
    } },
    whop: { create: async () => assert.fail('Must not recreate a paid checkout'), payment: async a => { calls.payment++;assert.equal(a.payment_id, 'pay_fixture');return { id: a.payment_id }; } },
    orders: { create: async () => { calls.write++;assert.fail('Must never replay an uncertain order'); }, reconcile: async options => { calls.reconcile++;assert.equal(options.checkoutId, attempt.id);return reconcile(); } },
  });
  return { calls, get attempt() { return attempt; }, process: () => service.process(store, attempt.id) };
}

test('native empty reconciliation remains uncertain and explicitly reports no match with no write', async () => {
  const h = harness(() => null);
  const result = await h.process();
  assert.equal(result.state, 'order_uncertain');
  assert.match(result.message, /no matching order currently returned/);
  assert.match(result.message, /read-only; no order was resubmitted/);
  assert.equal(h.attempt.order_write_started_at, MARKER);
  assert.equal(h.calls.reconcile, 1);assert.equal(h.calls.write, 0);assert.equal(h.calls.payment, 1);
  assert.equal(h.calls.sql.some(sql => sql.startsWith('INSERT') || sql.includes("state='order_creating'")), false);
});

test('native lookup error retains only safe stage/code/field and preserves the original marker', async () => {
  const h = harness(() => { throw new AppError('sandbox_shopify_unavailable', PRIVATE, 503, { stage: 'lookup', reason: 'graphql_rejected', providerCode: 'ACCESS_DENIED', field: 'orders', token: PRIVATE }); });
  const result = await h.process();
  assert.equal(result.state, 'order_uncertain');
  assert.match(result.message, /order lookup.*ACCESS_DENIED.*field orders/);
  assert.equal(JSON.stringify(result).includes(PRIVATE), false);
  assert.equal(h.attempt.order_write_started_at, MARKER);assert.equal(h.calls.write, 0);
});

test('unknown errors and access-boundary failure never expose raw text or enter order creation', async t => {
  for (const [name, lookupError, accessError] of [
    ['unknown', new Error(PRIVATE), undefined],
    ['access', undefined, new AppError('shopify_reauthorization_required', PRIVATE, 409)],
  ]) await t.test(name, async () => {
    const h = harness(() => { throw lookupError; }, accessError);
    const result = await h.process();
    assert.equal(result.state, 'order_uncertain');
    assert.match(result.message, /read-only; no order was resubmitted/);
    assert.equal(JSON.stringify(result).includes(PRIVATE), false);
    assert.equal(h.attempt.order_write_started_at, MARKER);assert.equal(h.calls.write, 0);
    if (accessError) { assert.match(result.message, /shopify_reauthorization_required/);assert.equal(h.calls.reconcile, 0); }
  });
});

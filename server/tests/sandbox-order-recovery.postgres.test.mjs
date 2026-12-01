import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createSandboxCustomerCheckout, customerAttemptView, APPROVED_ORDER_RECOVERY as A } from '../src/sandbox-customer-checkout.js';
import { createSandboxShopifyOrders, sandboxCheckoutReference, sandboxCheckoutOrderTag, SANDBOX_ORDER_CONTRACT as C, SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY, SANDBOX_ORDER_CREATE_MUTATION } from '../src/sandbox-shopify-orders.js';
import { Models } from '../src/models.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';

const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const OWNER = 'fce2454b-8ea6-46a1-aaf1-8ed6895d61bb';
const ENTITLEMENT = 'fce2454b-8ea6-46a1-aaf1-8ed6895d61bc';
const PRIVATE = 'synthetic-private-provider-token@example.invalid';
const START = '2026-12-01T21:00:00.000Z';
const fixture = { MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false', MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_BILLING_ACCOUNT_ID: A.accountId, MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: A.accountId, MULCH_SANDBOX_CUSTOMER_API_KEY: 'fake-offline-api-key-0000', MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fakeOfflineSigningSecret0000' };
const row = { id: A.storeId, owner_id: OWNER, shop_domain: C.shop };
const money = amount => ({ shopMoney: { amount, currencyCode: 'USD' }, presentmentMoney: { amount, currencyCode: 'USD' } });
function proof() {
  const reference = sandboxCheckoutReference(A.attemptId);
  return { id: 'gid://shopify/Order/123456', test: true, currencyCode: 'USD', presentmentCurrencyCode: 'USD', sourceIdentifier: reference,
    tags: ['mulch-whop-sandbox', sandboxCheckoutOrderTag(A.attemptId)], displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', requiresShipping: false,
    taxesIncluded: false, cancelledAt: null, fulfillments: [], totalPriceSet: money('10.00'), subtotalPriceSet: money('10.00'), totalTaxSet: money('0'),
    currentTotalPriceSet: money('10.00'), currentSubtotalPriceSet: money('10.00'), currentTotalTaxSet: money('0'),
    lineItems: { nodes: [{ title: C.title, quantity: 1, currentQuantity: 1, requiresShipping: false, taxable: false, isGiftCard: false, variant: null, originalUnitPriceSet: money('10.00') }], pageInfo: { hasNextPage: false } },
    transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money('10.00') }] };
}

test('exact owner-approved recovery is durable and single-use in isolated PostgreSQL', { skip: !enabled }, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: url.href, max: 6 });
  let nativeMutations = 0, paymentReads = 0, mode = 'success', mutationBarrier, enteredMutation;
  try {
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql', '../migrations/003_shopify.sql', '../migrations/004_sandbox_customer_checkout.sql']) await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Offline recovery fixture','email',now())", [OWNER]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline recovery fixture',$3,'US')", [A.storeId, OWNER, C.shop]);
    await pool.query("INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at) VALUES($1,$2,'mem_recovery','mbr_recovery','usr_recovery',$3,'plan_recovery','pay_recovery_subscription','premium','active',true,$4,now()+interval '30 days',now(),now()+interval '1 hour')", [ENTITLEMENT, OWNER, A.accountId, A.storeId]);
    const models = new Models(pool, {});
    const readAttempt = async () => (await pool.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1', [A.attemptId])).rows[0];
    const reset = async () => {
      await pool.query('DELETE FROM mulch_sandbox_customer_checkouts WHERE id=$1', [A.attemptId]);
      await pool.query("INSERT INTO mulch_sandbox_customer_checkouts(id,store_id,owner_id,request_id,account_id,state,checkout_configuration_id,variant_id,payment_id,payment_verified_at,order_write_started_at) VALUES($1,$2,$3,'fce2454b-8ea6-46a1-aaf1-8ed6895d61bd',$4,'order_uncertain','ch_recovery','plan_recovery',$5,now(),$6)", [A.attemptId, A.storeId, OWNER, A.accountId, A.paymentId, START]);
      nativeMutations = 0;paymentReads = 0;mode = 'success';mutationBarrier = undefined;enteredMutation = undefined;
    };
    const orders = createSandboxShopifyOrders({ transportFactory: async () => ({ request: async (operation, options) => {
      const saved = await readAttempt();
      assert.ok(saved.order_data?.operatorRecovery, 'Reserve durable recovery before any provider work');
      assert.equal(saved.order_write_started_at.toISOString(), START);
      if (operation === SANDBOX_IDENTITY_QUERY) {
        if (mode === 'read_error') return { errors: [{ message: PRIVATE, path: ['shop'], extensions: { code: 'ACCESS_DENIED' } }] };
        return { data: { shop: { id: C.shopId, myshopifyDomain: C.shop, currencyCode: 'USD' }, currentAppInstallation: { accessScopes: [{ handle: 'write_orders' }, { handle: 'read_products' }] } } };
      }
      if (operation === SANDBOX_ORDER_RECONCILE_QUERY) return { data: { orders: { nodes: mode === 'existing' ? [proof()] : mode === 'duplicate' ? [proof(), proof()] : [], pageInfo: { hasNextPage: false } } } };
      assert.equal(operation, SANDBOX_ORDER_CREATE_MUTATION);
      nativeMutations++;
      assert.equal(options.retries, 0);
      assert.equal(options.variables.order.test, true);
      assert.equal(options.variables.order.sourceIdentifier, sandboxCheckoutReference(A.attemptId));
      assert.deepEqual(options.variables.order.tags, ['mulch-whop-sandbox', sandboxCheckoutOrderTag(A.attemptId)]);
      assert.equal(options.variables.order.transactions[0].test, true);
      assert.equal(options.variables.order.transactions[0].gateway, C.gateway);
      assert.equal(options.variables.order.lineItems[0].requiresShipping, false);
      assert.equal(options.variables.order.lineItems[0].taxable, false);
      assert.equal(options.variables.options.inventoryBehaviour, 'BYPASS');
      enteredMutation?.();
      if (mutationBarrier) await mutationBarrier;
      if (mode === 'unknown') throw new Error(PRIVATE);
      if (mode === 'rejected') return { data: { orderCreate: { order: null, userErrors: [{ code: 'INVALID', field: ['order', 'transactions', '0', 'gateway'], message: PRIVATE }] } } };
      return { data: { orderCreate: { order: proof(), userErrors: [] } } };
    } }) });
    const createService = () => createSandboxCustomerCheckout({ pool, env: fixture, models, entitlements: { refresh: async () => ({ hasAccess: false }) },
      shopify: { withSandboxOrderAccess: async (_, work) => work({ shop: C.shop, shopId: C.shopId, token: 'offline-fake-token', deadline: Date.now() + 20000 }) },
      whop: { create: async () => assert.fail('Never create another Whop checkout'), payment: async attempt => {
        paymentReads++;
        assert.equal(attempt.payment_id, A.paymentId);
        assert.ok((await readAttempt()).order_data?.operatorRecovery, 'Consume approval before current payment verification');
        if (mode === 'payment_error') throw new Error(PRIVATE);
        return { id: A.paymentId, amount: '10.00', currencyCode: 'USD' };
      } }, orders });

    await t.test('availability is exact-target only; internal recovery marker is not an order proof', async () => {
      await reset();const a = await readAttempt();
      assert.equal(customerAttemptView(a).recovery.available, true);
      assert.equal(customerAttemptView({ ...a, payment_verified_at: null }).recovery.available, false);
      assert.equal(customerAttemptView({ ...a, id: 'fce2454b-8ea6-46a1-aaf1-8ed6895d61be' }).recovery, undefined);
      const view = customerAttemptView({ ...a, order_data: { test: true, operatorRecovery: { outcome: 'started' } } });
      assert.equal(view.order, undefined);assert.equal(view.recovery.available, false);assert.equal(view.recovery.used, true);
      await assert.rejects(createService().recoverOnce(row, 'fce2454b-8ea6-46a1-aaf1-8ed6895d61be'), { code: 'sandbox_recovery_not_approved' });
      assert.equal(nativeMutations, 0);assert.equal(paymentReads, 0);
    });
    await t.test('concurrent and repeated recovery requests produce at most one native mutation and preserve original marker', async () => {
      await reset();let release, entered;
      mutationBarrier = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { entered = resolve; });enteredMutation = entered;
      const service = createService();const first = service.recoverOnce(row, A.attemptId);await started;
      await assert.rejects(service.recoverOnce(row, A.attemptId), { code: 'sandbox_checkout_busy' });release();
      const result = await first;
      assert.equal(result.state, 'order_created');assert.equal(result.order.test, true);assert.equal(result.order.total, '10.00');
      assert.equal(result.recovery.used, true);assert.equal(result.recovery.available, false);
      await createService().recoverOnce(row, A.attemptId);
      assert.equal(nativeMutations, 1);assert.equal(paymentReads, 1);
      assert.equal((await readAttempt()).order_write_started_at.toISOString(), START);
    });
    await t.test('fresh preflight reuses a verified existing match without another mutation', async () => {
      await reset();mode = 'existing';
      const result = await createService().recoverOnce(row, A.attemptId);
      assert.equal(result.state, 'order_created');assert.equal(result.order.test, true);assert.equal(nativeMutations, 0);
    });
    await t.test('failed payment, native read denial, and duplicate lookup consume recovery but never write', async () => {
      for (const nextMode of ['payment_error', 'read_error', 'duplicate']) {
        await reset();mode = nextMode;const service = createService();
        const result = await service.recoverOnce(row, A.attemptId);
        assert.equal(result.state, 'order_uncertain');assert.equal(result.order, undefined);assert.equal(result.recovery.used, true);
        assert.equal(result.recovery.outcome, 'stopped_before_write');assert.equal(JSON.stringify(result).includes(PRIVATE), false);
        await service.recoverOnce(row, A.attemptId);assert.equal(nativeMutations, 0);assert.equal(paymentReads, 1);
        assert.equal((await readAttempt()).order_write_started_at.toISOString(), START);
      }
    });
    await t.test('known native null-order rejection retains safe code/field and never permits another recovery', async () => {
      await reset();mode = 'rejected';const service = createService();
      const result = await service.recoverOnce(row, A.attemptId);
      assert.equal(result.recovery.outcome, 'known_rejection');assert.equal(result.state, 'order_uncertain');
      assert.match(result.message, /INVALID.*field gateway/);assert.equal(JSON.stringify(result).includes(PRIVATE), false);
      await createService().recoverOnce(row, A.attemptId);assert.equal(nativeMutations, 1);assert.equal(paymentReads, 1);
    });
    await t.test('uncertain recovery survives a service restart and ordinary processing remains read-only', async () => {
      await reset();mode = 'unknown';const result = await createService().recoverOnce(row, A.attemptId);
      assert.equal(result.state, 'order_uncertain');assert.equal(result.recovery.outcome, 'uncertain');assert.equal(result.order, undefined);
      assert.equal(JSON.stringify(result).includes(PRIVATE), false);
      const restarted = createService();await restarted.recoverOnce(row, A.attemptId);
      assert.equal(nativeMutations, 1);assert.equal(paymentReads, 1);
      mode = 'success';const reconciled = await restarted.process(row, A.attemptId);
      assert.equal(reconciled.state, 'order_uncertain');assert.equal(reconciled.recovery.used, true);assert.equal(nativeMutations, 1);
      mode = 'existing';const found = await restarted.process(row, A.attemptId);
      assert.equal(found.state, 'order_created');assert.equal(found.recovery.used, true);assert.equal(nativeMutations, 1);
      assert.equal((await readAttempt()).order_write_started_at.toISOString(), START);
    });
    await t.test('expired paid store binding blocks recovery before any provider work', async () => {
      await reset();await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [ENTITLEMENT]);
      await assert.rejects(createService().recoverOnce(row, A.attemptId), { code: 'not_found' });
      assert.equal(nativeMutations, 0);assert.equal(paymentReads, 0);assert.equal((await readAttempt()).order_data, null);
    });
  } finally { await pool.end(); }
});

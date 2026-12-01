import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createSandboxCustomerCheckout, customerAttemptView, APPROVED_ORDER_RECOVERY as A, APPROVED_DIAGNOSTIC_RECOVERY as D } from '../src/sandbox-customer-checkout.js';
import { createSandboxShopifyOrders, sandboxCheckoutReference, sandboxCheckoutOrderTag, SANDBOX_ORDER_CONTRACT as C, SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY, SANDBOX_ORDER_CREATE_MUTATION } from '../src/sandbox-shopify-orders.js';
import { Models } from '../src/models.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';

const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const OWNER = 'fce2454b-8ea6-46a1-aaf1-8ed6895d62bb';
const ENTITLEMENT = 'fce2454b-8ea6-46a1-aaf1-8ed6895d62bc';
const OTHER = 'fce2454b-8ea6-46a1-aaf1-8ed6895d62be';
const PRIVATE = 'synthetic-private-provider-token@example.invalid';
const TOKEN = 'offline-fake-shopify-token';
const URL_SECRET = 'https://private.example.invalid/order?token=hidden';
const SHOPIFY_SECRET = 'shpat_syntheticCredential0000';
const WHOP_SECRET = 'sk_test_syntheticCredential0000';
const PHONE = '+15555551234';
const VALIDATION = 'Gateway is not a valid payment gateway for this order.';
const START = '2026-12-01T21:00:00.000Z';
const oldMarker = { test: true, operatorRecovery: { version: 1, approval: A.approval,
  startedAt: '2026-12-01T21:40:00.000Z', finishedAt: '2026-12-01T21:40:01.000Z',
  originalWriteStartedAt: START, outcome: 'known_rejection',
  diagnostic: 'Shopify diagnostic: sandbox_shopify_rejected; order mutation; order-create validation rejected; INVALID; field order.' } };
const fixture = { MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false', MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_BILLING_ACCOUNT_ID: D.accountId, MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: D.accountId, MULCH_SANDBOX_CUSTOMER_API_KEY: 'fake-offline-api-key-0000', MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fakeOfflineSigningSecret0000' };
const row = { id: D.storeId, owner_id: OWNER, shop_domain: C.shop };
const money = amount => ({ shopMoney: { amount, currencyCode: 'USD' }, presentmentMoney: { amount, currencyCode: 'USD' } });
function proof() {
  const reference = sandboxCheckoutReference(D.attemptId);
  return { id: 'gid://shopify/Order/123456', test: true, currencyCode: 'USD', presentmentCurrencyCode: 'USD', sourceIdentifier: reference,
    tags: ['mulch-whop-sandbox', sandboxCheckoutOrderTag(D.attemptId)], displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', requiresShipping: false,
    taxesIncluded: false, cancelledAt: null, fulfillments: [], totalPriceSet: money('10.00'), subtotalPriceSet: money('10.00'), totalTaxSet: money('0'),
    currentTotalPriceSet: money('10.00'), currentSubtotalPriceSet: money('10.00'), currentTotalTaxSet: money('0'),
    lineItems: { nodes: [{ title: C.title, quantity: 1, currentQuantity: 1, requiresShipping: false, taxable: false, isGiftCard: false, variant: null, originalUnitPriceSet: money('10.00') }], pageInfo: { hasNextPage: false } },
    transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money('10.00') }] };
}
function assertScrubbed(value) {
  const serialized = JSON.stringify(value);
  for (const secret of [PRIVATE, TOKEN, URL_SECRET, SHOPIFY_SECRET, WHOP_SECRET, PHONE]) assert.equal(serialized.includes(secret), false, `Do not serialize ${secret}`);
}

// Deliberately follows the existing isolated local fixture. This suite must never
// use DATABASE_URL, a deployed database, or real payment/Shopify transports.
test('exact owner-approved diagnostic recovery is durable and single-use in isolated PostgreSQL', { skip: !enabled }, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: url.href, max: 6 });
  let nativeMutations = 0, paymentReads = 0, accessReads = 0, mode = 'success', operations = [];
  let mutationBarrier, enteredMutation, originalHistoryBytes;
  try {
    assert.deepEqual(D, { ...A, approval: 'owner-2026-12-01T22:40:24Z' });
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql', '../migrations/003_shopify.sql', '../migrations/004_sandbox_customer_checkout.sql']) await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Offline diagnostic recovery fixture','email',now())", [OWNER]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline diagnostic recovery fixture',$3,'US')", [D.storeId, OWNER, C.shop]);
    await pool.query("INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at) VALUES($1,$2,'mem_diagnostic_recovery','mbr_diagnostic_recovery','usr_diagnostic_recovery',$3,'plan_diagnostic_recovery','pay_diagnostic_recovery_subscription','premium','active',true,$4,now()+interval '30 days',now(),now()+interval '1 hour')", [ENTITLEMENT, OWNER, D.accountId, D.storeId]);
    const models = new Models(pool, {});
    const readAttempt = async () => (await pool.query("SELECT *, (order_data->'operatorRecovery')::text AS operator_recovery_bytes FROM mulch_sandbox_customer_checkouts WHERE id=$1", [D.attemptId])).rows[0];
    const reset = async (overrides = {}) => {
      const data = { account_id: D.accountId, payment_id: D.paymentId, state: 'order_uncertain', payment_verified_at: START,
        order_write_started_at: START, order_data: oldMarker, order_id: null, ...overrides };
      await pool.query('DELETE FROM mulch_sandbox_customer_checkouts WHERE id=$1', [D.attemptId]);
      await pool.query("INSERT INTO mulch_sandbox_customer_checkouts(id,store_id,owner_id,request_id,account_id,state,checkout_configuration_id,variant_id,payment_id,payment_verified_at,order_write_started_at,order_data,order_id,safe_message) VALUES($1,$2,$3,'fce2454b-8ea6-46a1-aaf1-8ed6895d62bd',$4,$5,'ch_diagnosticRecovery','plan_diagnosticRecovery',$6,$7,$8,$9::jsonb,$10,$11)",
        [D.attemptId, D.storeId, OWNER, data.account_id, data.state, data.payment_id, data.payment_verified_at, data.order_write_started_at,
          data.order_data == null ? null : JSON.stringify(data.order_data), data.order_id, oldMarker.operatorRecovery.diagnostic]);
      nativeMutations = 0; paymentReads = 0; accessReads = 0; mode = 'success'; operations = []; mutationBarrier = undefined; enteredMutation = undefined;
      originalHistoryBytes = (await readAttempt()).operator_recovery_bytes;
    };
    const assertHistory = saved => {
      assert.equal(saved.operator_recovery_bytes, originalHistoryBytes, 'Original operatorRecovery JSONB bytes must not change');
      assert.deepEqual(saved.order_data.operatorRecovery, oldMarker.operatorRecovery);
      assert.equal(saved.order_write_started_at.toISOString(), START);
    };
    const assertReserved = async () => {
      const saved = await readAttempt();
      assertHistory(saved);
      assert.equal(saved.order_data.test, true);
      assert.equal(saved.order_data.operatorDiagnosticRecovery.version, 1);
      assert.equal(saved.order_data.operatorDiagnosticRecovery.approval, D.approval);
      assert.equal(customerAttemptView(saved).diagnosticRecovery.used, true);
      assert.equal(customerAttemptView(saved).diagnosticRecovery.available, false);
      return saved;
    };
    const orders = createSandboxShopifyOrders({ transportFactory: async () => ({ request: async (operation, options) => {
      await assertReserved();
      operations.push(operation);
      if (operation === SANDBOX_IDENTITY_QUERY) {
        if (mode === 'identity_error') return { errors: [{ message: PRIVATE, path: ['shop'], extensions: { code: 'ACCESS_DENIED' } }] };
        return { data: { shop: { id: mode === 'identity_mismatch' ? 'gid://shopify/Shop/1' : C.shopId, myshopifyDomain: C.shop, currencyCode: 'USD' }, currentAppInstallation: { accessScopes: [{ handle: 'write_orders' }, { handle: 'read_products' }] } } };
      }
      if (operation === SANDBOX_ORDER_RECONCILE_QUERY) {
        assert.equal(options.variables.query, `tag:${sandboxCheckoutOrderTag(D.attemptId)} OR tag:${sandboxCheckoutReference(D.attemptId)} OR source_identifier:${sandboxCheckoutReference(D.attemptId)}`);
        if (mode === 'lookup_error') return { errors: [{ message: PRIVATE, path: ['orders'], extensions: { code: 'ACCESS_DENIED' } }] };
        return { data: { orders: { nodes: mode === 'existing' ? [proof()] : mode === 'duplicate' ? [proof(), proof()] : [], pageInfo: { hasNextPage: mode === 'more_matches' } } } };
      }
      assert.equal(operation, SANDBOX_ORDER_CREATE_MUTATION);
      assert.deepEqual(operations, [SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY, SANDBOX_ORDER_CREATE_MUTATION], 'Fixed writer verifies identity and reference before mutation');
      nativeMutations++;
      assert.equal(options.retries, 0);
      assert.equal(options.variables.order.test, true);
      assert.equal(options.variables.order.sourceIdentifier, sandboxCheckoutReference(D.attemptId));
      assert.deepEqual(options.variables.order.tags, ['mulch-whop-sandbox', sandboxCheckoutOrderTag(D.attemptId)]);
      assert.equal(options.variables.order.transactions[0].test, true);
      assert.equal(options.variables.order.transactions[0].gateway, C.gateway);
      assert.equal(options.variables.order.lineItems[0].requiresShipping, false);
      assert.equal(options.variables.order.lineItems[0].taxable, false);
      assert.equal(options.variables.options.inventoryBehaviour, 'BYPASS');
      assert.equal(options.variables.options.sendReceipt, false);
      assert.equal(options.variables.options.sendFulfillmentReceipt, false);
      enteredMutation?.();
      if (mutationBarrier) await mutationBarrier;
      if (mode === 'unknown') throw new Error(PRIVATE);
      if (mode === 'rejected') return { data: { orderCreate: { order: null, userErrors: [{ code: 'INVALID', field: ['order'],
        message: `${VALIDATION} ${TOKEN}; ${PRIVATE}; ${URL_SECRET}; ${SHOPIFY_SECRET}; ${WHOP_SECRET}; phone ${PHONE}` }] } } };
      return { data: { orderCreate: { order: proof(), userErrors: [] } } };
    } }) });
    const createService = () => createSandboxCustomerCheckout({ pool, env: fixture, models, entitlements: { refresh: async () => ({ hasAccess: false }) },
      shopify: { withSandboxOrderAccess: async (_, work) => {
        accessReads++; await assertReserved();
        if (mode === 'access_error') throw new Error(PRIVATE);
        return work({ shop: C.shop, shopId: C.shopId, token: TOKEN, deadline: Date.now() + 20000 });
      } },
      whop: { create: async () => assert.fail('Never create another Whop checkout or charge'), payment: async attempt => {
        paymentReads++; const saved = await assertReserved();
        if (paymentReads === 1) assert.equal(saved.order_data.operatorDiagnosticRecovery.outcome, 'started', 'Reserve diagnostic approval before payment/provider I/O');
        assert.equal(attempt.payment_id, D.paymentId);
        if (mode === 'payment_error') throw new Error(PRIVATE);
        return { id: mode === 'payment_mismatch' ? 'pay_otherOfflinePayment' : D.paymentId, amount: '10.00', currencyCode: 'USD' };
      } }, orders });

    await t.test('availability requires the exact target, verified uncertain payment and original known-rejection approval', async () => {
      await reset(); const attempt = await readAttempt();
      assert.deepEqual(customerAttemptView(attempt).diagnosticRecovery, { available: true, used: false });
      assert.equal(customerAttemptView(attempt).order, undefined, 'Recovery histories alone are not native order proof');
      assert.equal(customerAttemptView(attempt).recovery.used, true);
      for (const override of [{ id: OTHER }, { store_id: OTHER }, { payment_id: 'pay_otherOfflinePayment' }, { account_id: 'biz_otherOfflineAccount' }]) {
        const view = customerAttemptView({ ...attempt, ...override });
        assert.notEqual(view.diagnosticRecovery?.available, true);
      }
      // test:false is also prevented by the database CHECK, so exercise that
      // malformed legacy row through the view rather than disabling a guard.
      assert.equal(customerAttemptView({ ...attempt, order_data: { ...oldMarker, test: false } }).diagnosticRecovery.available, false);
      const invalidData = [null, {}, { test: true }, { ...oldMarker, test: 'true' },
        { operatorRecovery: oldMarker.operatorRecovery },
        { ...oldMarker, operatorRecovery: { ...oldMarker.operatorRecovery, version: 2 } },
        { ...oldMarker, operatorRecovery: { ...oldMarker.operatorRecovery, approval: D.approval } },
        { ...oldMarker, operatorRecovery: { ...oldMarker.operatorRecovery, approval: undefined } },
        ...['started', 'order_verified', 'stopped_before_write', 'uncertain'].map(outcome => ({ ...oldMarker, operatorRecovery: { ...oldMarker.operatorRecovery, outcome } }))];
      for (const overrides of [
        { payment_verified_at: null }, { order_write_started_at: null }, { payment_id: null },
        { payment_id: 'pay_otherOfflinePayment' }, { account_id: 'biz_otherOfflineAccount' },
        { state: 'payment_verified' }, { order_id: 'gid://shopify/Order/123456' },
        ...invalidData.map(order_data => ({ order_data })),
      ]) {
        await reset(overrides);
        assert.notEqual(customerAttemptView(await readAttempt()).diagnosticRecovery?.available, true);
        const before = await readAttempt();
        await assert.rejects(createService().diagnoseOnce(row, D.attemptId), error => error.status === 409);
        assert.deepEqual((await readAttempt()).order_data, before.order_data, 'Ineligibility does not consume or rewrite history');
        assert.equal(nativeMutations, 0); assert.equal(paymentReads, 0); assert.equal(accessReads, 0);
      }
      await reset();
      await assert.rejects(createService().diagnoseOnce(row, OTHER), error => error.status === 409);
      assert.equal(nativeMutations, 0); assert.equal(paymentReads, 0);
      assert.equal((await readAttempt()).order_data.operatorDiagnosticRecovery, undefined);
    });
    await t.test('concurrent instances, repeats and restart use only one mutation and preserve both approvals', async () => {
      await reset(); let release, entered;
      mutationBarrier = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { entered = resolve; }); enteredMutation = entered;
      const first = createService().diagnoseOnce(row, D.attemptId);
      await Promise.race([started, first.then(() => assert.fail('Expected the mutation barrier to be entered'))]);
      try {
        await assert.rejects(createService().diagnoseOnce(row, D.attemptId), { code: 'sandbox_checkout_busy' });
        await assert.rejects(createService().process(row, D.attemptId), { code: 'sandbox_checkout_busy' });
      } finally { release(); }
      const result = await first;
      assert.equal(result.state, 'order_created'); assert.equal(result.order.test, true); assert.equal(result.order.total, '10.00');
      assert.deepEqual(result.diagnosticRecovery, { available: false, used: true, outcome: 'order_verified' });
      assert.equal(result.recovery.outcome, 'known_rejection');
      assert.deepEqual(result.order.operatorRecovery, oldMarker.operatorRecovery);
      assert.equal(result.order.operatorDiagnosticRecovery.approval, D.approval);
      assert.equal(result.order.operatorDiagnosticRecovery.version, 1);
      await createService().diagnoseOnce(row, D.attemptId);
      await createService().recoverOnce(row, D.attemptId);
      await createService().process(row, D.attemptId);
      assert.equal(nativeMutations, 1); assert.equal(paymentReads, 1); assert.equal(accessReads, 1);
      assertHistory(await readAttempt());
    });
    await t.test('a reserved interrupted marker cannot be resumed after restart, even without a mutation', async () => {
      await reset({ order_data: { ...oldMarker, operatorDiagnosticRecovery: { version: 1, approval: D.approval,
        startedAt: '2026-12-01T22:41:00.000Z', outcome: 'started', originalWriteStartedAt: START } } });
      const before = await readAttempt();
      for (let index = 0; index < 2; index++) {
        const result = await createService().diagnoseOnce(row, D.attemptId);
        assert.deepEqual(result.diagnosticRecovery, { available: false, used: true, outcome: 'started' });
      }
      assert.deepEqual((await readAttempt()).order_data, before.order_data);
      assert.equal(nativeMutations, 0); assert.equal(paymentReads, 0); assert.equal(accessReads, 0);
      assertHistory(await readAttempt());
    });
    await t.test('the fixed writer reuses a verified existing reference without mutation', async () => {
      await reset(); mode = 'existing';
      const result = await createService().diagnoseOnce(row, D.attemptId);
      assert.equal(result.state, 'order_created'); assert.equal(result.order.id, proof().id);
      assert.equal(result.order.test, true); assert.equal(result.diagnosticRecovery.outcome, 'order_verified');
      assert.deepEqual(operations, [SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY]);
      assert.equal(nativeMutations, 0); assert.equal(paymentReads, 1);
      assertHistory(await readAttempt());
    });
    await t.test('payment, access, identity/read and duplicate stops consume approval but never submit an order', async () => {
      for (const nextMode of ['payment_error', 'payment_mismatch', 'access_error', 'identity_error', 'identity_mismatch', 'lookup_error', 'duplicate', 'more_matches']) {
        await reset(); mode = nextMode;
        const result = await createService().diagnoseOnce(row, D.attemptId);
        assert.equal(result.state, 'order_uncertain'); assert.equal(result.order, undefined);
        assert.deepEqual(result.diagnosticRecovery, { available: false, used: true, outcome: 'stopped_before_write' });
        assert.equal(result.recovery.outcome, 'known_rejection'); assertScrubbed(result);
        const saved = await readAttempt(); assertHistory(saved); assertScrubbed(saved.order_data); assertScrubbed(saved.safe_message);
        const before = { paymentReads, accessReads, operations: [...operations] };
        await createService().diagnoseOnce(row, D.attemptId);
        await createService().recoverOnce(row, D.attemptId);
        assert.equal(nativeMutations, 0); assert.equal(paymentReads, 1);
        assert.deepEqual({ paymentReads, accessReads, operations }, before);
      }
    });
    await t.test('known null-order INVALID/field order rejection retains scrubbed native validation text durably', async () => {
      await reset(); mode = 'rejected';
      const result = await createService().diagnoseOnce(row, D.attemptId);
      assert.equal(result.state, 'order_uncertain'); assert.equal(result.order, undefined);
      assert.equal(result.diagnosticRecovery.outcome, 'known_rejection');
      assert.match(result.message, /INVALID.*field order/); assert.ok(result.message.includes(VALIDATION));
      assert.match(result.message, /\[redacted/); assertScrubbed(result);
      const saved = await readAttempt(); assertHistory(saved);
      assert.equal(saved.safe_message, result.message);
      assert.ok(saved.order_data.operatorDiagnosticRecovery.diagnostic.includes(VALIDATION));
      assert.match(saved.order_data.operatorDiagnosticRecovery.diagnostic, /INVALID.*field order/);
      assertScrubbed(saved.order_data); assertScrubbed(saved.safe_message);
      await createService().diagnoseOnce(row, D.attemptId);
      await createService().recoverOnce(row, D.attemptId);
      assert.equal(nativeMutations, 1); assert.equal(paymentReads, 1);
    });
    await t.test('unknown outcome survives restart; normal process is read-only and preserves both histories when found', async () => {
      await reset(); mode = 'unknown';
      const result = await createService().diagnoseOnce(row, D.attemptId);
      assert.equal(result.state, 'order_uncertain'); assert.equal(result.order, undefined);
      assert.equal(result.diagnosticRecovery.outcome, 'uncertain'); assert.equal(result.recovery.outcome, 'known_rejection'); assertScrubbed(result);
      const saved = await readAttempt(); assertHistory(saved); const histories = saved.order_data;
      const restarted = createService(); await restarted.diagnoseOnce(row, D.attemptId);
      assert.equal(nativeMutations, 1); assert.equal(paymentReads, 1);
      mode = 'success'; const absent = await restarted.process(row, D.attemptId);
      assert.equal(absent.state, 'order_uncertain'); assert.match(absent.message, /read-only/);
      assert.deepEqual((await readAttempt()).order_data, histories); assert.equal(nativeMutations, 1);
      mode = 'existing'; const found = await restarted.process(row, D.attemptId);
      assert.equal(found.state, 'order_created'); assert.equal(found.order.test, true);
      assert.equal(found.diagnosticRecovery.outcome, 'uncertain'); assert.equal(found.recovery.outcome, 'known_rejection');
      assert.deepEqual(found.order.operatorRecovery, histories.operatorRecovery);
      assert.deepEqual(found.order.operatorDiagnosticRecovery, histories.operatorDiagnosticRecovery);
      assertHistory(await readAttempt()); assert.equal(nativeMutations, 1);
      const before = paymentReads; await createService().diagnoseOnce(row, D.attemptId);
      assert.equal(paymentReads, before); assert.equal(nativeMutations, 1);
    });
    await t.test('ordinary processing after only the original recovery marker is read-only', async () => {
      await reset();
      // Ordinary processing has not reserved diagnostic approval and must never
      // enter the diagnostic-only provider seam or create a replacement order.
      let existing = false, reconciliations = 0;
      const service = createSandboxCustomerCheckout({ pool, env: fixture, models, entitlements: { refresh: async () => ({ hasAccess: false }) },
        whop: { create: async () => assert.fail('Never create another Whop checkout or charge'), payment: async () => ({ id: D.paymentId }) },
        shopify: { withSandboxOrderAccess: async (_, work) => work({}) },
        orders: { create: async () => assert.fail('Original recovery makes ordinary processing read-only'), reconcile: async () => {
          reconciliations++;
          return existing ? { id: proof().id, test: true, total: C.amount, currencyCode: C.currencyCode, reference: sandboxCheckoutReference(D.attemptId) } : null;
        } } });
      const absent = await service.process(row, D.attemptId);
      assert.equal(absent.state, 'order_uncertain'); assert.equal(absent.diagnosticRecovery.available, true);
      assert.equal(absent.diagnosticRecovery.used, false);
      assert.deepEqual((await readAttempt()).order_data, oldMarker); assertHistory(await readAttempt());
      existing = true; const found = await service.process(row, D.attemptId);
      assert.equal(found.state, 'order_created'); assert.equal(found.order.test, true); assert.equal(reconciliations, 2);
      assert.deepEqual(found.order.operatorRecovery, oldMarker.operatorRecovery);
      assert.equal(found.order.operatorDiagnosticRecovery, undefined);
      assert.equal(found.diagnosticRecovery.available, false); assert.equal(found.diagnosticRecovery.used, false);
      assertHistory(await readAttempt());
    });
    await t.test('expired paid-store binding blocks diagnostic approval before provider work', async () => {
      await reset(); await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [ENTITLEMENT]);
      await assert.rejects(createService().diagnoseOnce(row, D.attemptId), { code: 'not_found' });
      assert.equal(nativeMutations, 0); assert.equal(paymentReads, 0); assert.equal(accessReads, 0);
      assert.equal((await readAttempt()).order_data.operatorDiagnosticRecovery, undefined); assertHistory(await readAttempt());
    });
  } finally { await pool.end(); }
});

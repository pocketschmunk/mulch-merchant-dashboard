import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createSandboxCustomerCheckout, customerAttemptView,
  APPROVED_ORDER_RECOVERY as A, APPROVED_DIAGNOSTIC_RECOVERY as D,
  APPROVED_TAG_CORRECTION as T,
} from '../src/sandbox-customer-checkout.js';
import {
  createSandboxShopifyOrders, sandboxCheckoutReference, sandboxCheckoutOrderTag,
  SANDBOX_ORDER_CONTRACT as C, SANDBOX_IDENTITY_QUERY,
  SANDBOX_ORDER_RECONCILE_QUERY, SANDBOX_ORDER_CREATE_MUTATION,
} from '../src/sandbox-shopify-orders.js';
import { Models } from '../src/models.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';

const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const OWNER = 'fce2454b-8ea6-46a1-aaf1-8ed6895d63bb';
const ENTITLEMENT = 'fce2454b-8ea6-46a1-aaf1-8ed6895d63bc';
const REQUEST = 'fce2454b-8ea6-46a1-aaf1-8ed6895d63bd';
const OTHER = 'fce2454b-8ea6-46a1-aaf1-8ed6895d63be';
const OTHER_STORE = 'fce2454b-8ea6-46a1-aaf1-8ed6895d63bf';
const START = '2026-12-01T21:00:00.000Z';
const TAG_REJECTION = 'Order Order tags is invalid.';
const PRIVATE = 'synthetic-private-provider-token@example.invalid';
const TOKEN = 'offline-fake-shopify-token';
const URL_SECRET = 'https://private.example.invalid/order?token=hidden';
const SHOPIFY_SECRET = 'shpat_syntheticCredential0000';
const WHOP_SECRET = 'sk_test_syntheticCredential0000';
const PHONE = '+15555551234';
const oldData = {
  test: true,
  operatorRecovery: {
    version: 1, approval: A.approval, startedAt: '2026-12-01T21:40:00.000Z',
    finishedAt: '2026-12-01T21:40:01.000Z', originalWriteStartedAt: START,
    outcome: 'known_rejection',
    diagnostic: 'Shopify diagnostic: sandbox_shopify_rejected; order mutation; order-create validation rejected; INVALID; field order.',
  },
  operatorDiagnosticRecovery: {
    version: 1, approval: D.approval, startedAt: '2026-12-01T22:41:00.000Z',
    finishedAt: '2026-12-01T22:41:01.000Z', originalWriteStartedAt: START,
    outcome: 'known_rejection',
    diagnostic: `Shopify diagnostic: sandbox_shopify_rejected; order mutation; order-create validation rejected; INVALID; field order; ${TAG_REJECTION}`,
  },
};
const fixture = {
  MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',
  APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN,
  WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false',
  TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false',
  BUYER_FEES_DISABLED_VERIFIED: 'false', MULCH_BILLING_ENVIRONMENT: 'sandbox',
  MULCH_BILLING_ACCOUNT_ID: A.accountId, MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: A.accountId,
  MULCH_SANDBOX_CUSTOMER_API_KEY: 'fake-offline-api-key-0000',
  MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fakeOfflineSigningSecret0000',
};
const row = { id: A.storeId, owner_id: OWNER, shop_domain: C.shop };
const money = amount => ({ shopMoney: { amount, currencyCode: 'USD' }, presentmentMoney: { amount, currencyCode: 'USD' } });
function proof() {
  return {
    id: 'gid://shopify/Order/123456', test: true, currencyCode: 'USD', presentmentCurrencyCode: 'USD',
    sourceIdentifier: sandboxCheckoutReference(A.attemptId), tags: ['mulch-whop-sandbox', sandboxCheckoutOrderTag(A.attemptId)],
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', requiresShipping: false,
    taxesIncluded: false, cancelledAt: null, fulfillments: [],
    totalPriceSet: money('10.00'), subtotalPriceSet: money('10.00'), totalTaxSet: money('0'),
    currentTotalPriceSet: money('10.00'), currentSubtotalPriceSet: money('10.00'), currentTotalTaxSet: money('0'),
    lineItems: {
      nodes: [{ title: C.title, quantity: 1, currentQuantity: 1, requiresShipping: false, taxable: false,
        isGiftCard: false, variant: null, originalUnitPriceSet: money('10.00') }], pageInfo: { hasNextPage: false },
    },
    transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money('10.00') }],
  };
}
function assertScrubbed(value) {
  const serialized = JSON.stringify(value) || '';
  for (const secret of [PRIVATE, TOKEN, URL_SECRET, SHOPIFY_SECRET, WHOP_SECRET, PHONE]) {
    assert.equal(serialized.includes(secret), false, `Do not serialize ${secret}`);
  }
}
function assertCorrectionView(attempt, outcome) {
  const view = customerAttemptView(attempt);
  // The display-only view is optional; it must not expose a new recovery button.
  if (view.tagCorrection !== undefined) {
    assert.deepEqual(view.tagCorrection, { used: true, outcome });
  }
  assert.equal(view.recovery.used, true);
  assert.equal(view.recovery.available, false);
  assert.equal(view.recovery.outcome, 'known_rejection');
  assert.equal(view.diagnosticRecovery.used, true);
  assert.equal(view.diagnosticRecovery.available, false);
  assert.equal(view.diagnosticRecovery.outcome, 'known_rejection');
  return view;
}

// Only the explicitly opted-in, fresh local PostgreSQL fixture may be used.
// Never read DATABASE_URL or instantiate real Whop/Shopify transports here.
test('server-owned approved tag correction is durable and single-use in isolated PostgreSQL', { skip: !enabled }, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1', 'Only the isolated loopback fixture is permitted');
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: url.href, max: 8 });
  let nativeMutations = 0, paymentReads = 0, accessReads = 0, paidAccessReads = 0;
  let mode = 'success', hasAccess = true, operations = [], storeReads = [];
  let mutationBarrier, enteredMutation, originalRecoveryBytes, originalDiagnosticBytes;
  let fixtureAttemptId = A.attemptId;
  try {
    assert.deepEqual(A, {
      attemptId: '21e35542-3137-4b1f-87f5-3ad1240f06d8', storeId: '4d34a430-95c6-4ca2-9612-bbc841597cb4',
      paymentId: 'pay_AY5Ux7Vs3ZCXNx', accountId: 'biz_ErfFBxmtTYn871', approval: 'owner-2026-12-01T21:39:24Z',
    });
    assert.deepEqual(D, { ...A, approval: 'owner-2026-12-01T22:40:24Z' });
    assert.deepEqual(T, { ...A, approval: 'owner-2026-12-01T23:11:28Z', orderTag: 'mulch-sbx-81e180a1ba299614696e63a4' });
    assert.equal(sandboxCheckoutOrderTag(A.attemptId), T.orderTag);
    assert.equal(T.orderTag.length, 34);
    assert.equal(sandboxCheckoutReference(A.attemptId).length, 87);
    for (const relative of [
      '../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql',
      '../migrations/002_app.sql', '../migrations/003_shopify.sql', '../migrations/004_sandbox_customer_checkout.sql',
    ]) await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Offline tag correction fixture','email',now()),($2,'other@example.invalid','Other offline fixture','email',now())", [OWNER, OTHER]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline tag correction fixture',$3,'US'),($4,$2,'Other offline store','other-fixture.myshopify.com','US')", [A.storeId, OWNER, C.shop, OTHER_STORE]);
    await pool.query("INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at) VALUES($1,$2,'mem_tagCorrection','mbr_tagCorrection','usr_tagCorrection',$3,'plan_tagCorrectionSubscription','pay_tagCorrectionSubscription','premium','active',true,$4,now()+interval '30 days',now(),now()+interval '1 hour')", [ENTITLEMENT, OWNER, A.accountId, A.storeId]);
    const realModels = new Models(pool, {});
    const models = { storeRow: async (userId, storeId, ...args) => {
      storeReads.push({ userId, storeId });
      return realModels.storeRow(userId, storeId, ...args);
    } };
    const readAttempt = async () => (await pool.query(`SELECT *,
      (order_data->'operatorRecovery')::text AS operator_recovery_bytes,
      (order_data->'operatorDiagnosticRecovery')::text AS operator_diagnostic_bytes
      FROM mulch_sandbox_customer_checkouts WHERE id=$1`, [fixtureAttemptId])).rows[0];
    const reset = async (overrides = {}) => {
      const data = {
        id: A.attemptId, store_id: A.storeId, owner_id: OWNER, account_id: A.accountId, payment_id: A.paymentId,
        state: 'order_uncertain', payment_verified_at: START, order_write_started_at: START,
        order_data: oldData, order_id: null, ...overrides,
      };
      await pool.query('DELETE FROM mulch_sandbox_customer_checkouts WHERE id=ANY($1::uuid[])', [[A.attemptId, OTHER]]);
      await pool.query("UPDATE mulch_users SET email='main@mulchcheckout.com' WHERE id=$1", [OWNER]);
      await pool.query("UPDATE mulch_entitlements SET active=true,status='active',paid_until=now()+interval '30 days',verification_expires_at=now()+interval '1 hour' WHERE id=$1", [ENTITLEMENT]);
      await pool.query(`INSERT INTO mulch_sandbox_customer_checkouts
        (id,store_id,owner_id,request_id,account_id,state,checkout_configuration_id,variant_id,payment_id,
         payment_verified_at,order_write_started_at,order_data,order_id,safe_message)
        VALUES($1,$2,$3,$4,$5,$6,'ch_tagCorrection','plan_tagCorrection',$7,$8,$9,$10::jsonb,$11,$12)`,
      [data.id, data.store_id, data.owner_id, REQUEST, data.account_id, data.state, data.payment_id,
        data.payment_verified_at, data.order_write_started_at, data.order_data == null ? null : JSON.stringify(data.order_data),
        data.order_id, oldData.operatorDiagnosticRecovery.diagnostic]);
      fixtureAttemptId = data.id;
      nativeMutations = 0; paymentReads = 0; accessReads = 0; paidAccessReads = 0;
      mode = 'success'; hasAccess = true; operations = []; storeReads = [];
      mutationBarrier = undefined; enteredMutation = undefined;
      const saved = await readAttempt();
      originalRecoveryBytes = saved.operator_recovery_bytes;
      originalDiagnosticBytes = saved.operator_diagnostic_bytes;
    };
    const assertHistory = saved => {
      assert.equal(saved.operator_recovery_bytes, originalRecoveryBytes, 'Original operatorRecovery JSONB bytes must not change');
      assert.equal(saved.operator_diagnostic_bytes, originalDiagnosticBytes, 'Original operatorDiagnosticRecovery JSONB bytes must not change');
      assert.deepEqual(saved.order_data.operatorRecovery, oldData.operatorRecovery);
      assert.deepEqual(saved.order_data.operatorDiagnosticRecovery, oldData.operatorDiagnosticRecovery);
      assert.equal(saved.order_write_started_at.toISOString(), START, 'Never reset the original native write timestamp');
    };
    const assertReserved = async () => {
      const saved = await readAttempt();
      assertHistory(saved);
      assert.equal(saved.order_data.test, true);
      const marker = saved.order_data.operatorTagCorrection;
      assert.equal(marker.version, 1);
      assert.equal(marker.approval, T.approval);
      assert.equal(marker.orderTag, T.orderTag);
      assert.equal(marker.originalWriteStartedAt, START);
      assert.ok(Number.isFinite(Date.parse(marker.startedAt)));
      assertCorrectionView(saved, marker.outcome);
      return saved;
    };
    const assertNoProviderWork = () => {
      assert.equal(nativeMutations, 0); assert.equal(paymentReads, 0); assert.equal(accessReads, 0);
      assert.deepEqual(operations, []);
    };
    const orders = createSandboxShopifyOrders({ transportFactory: async () => ({ request: async (operation, options) => {
      await assertReserved();
      operations.push(operation);
      if (operation === SANDBOX_IDENTITY_QUERY) {
        if (mode === 'identity_error') return { errors: [{ message: PRIVATE, path: ['shop'], extensions: { code: 'ACCESS_DENIED' } }] };
        return { data: {
          shop: { id: mode === 'identity_mismatch' ? 'gid://shopify/Shop/1' : C.shopId, myshopifyDomain: C.shop, currencyCode: 'USD' },
          currentAppInstallation: { accessScopes: (mode === 'scope_missing' ? ['read_orders'] : ['write_orders', 'read_products']).map(handle => ({ handle })) },
        } };
      }
      if (operation === SANDBOX_ORDER_RECONCILE_QUERY) {
        const reference = sandboxCheckoutReference(A.attemptId);
        assert.equal(options.variables.query, `tag:${T.orderTag} OR tag:${reference} OR source_identifier:${reference}`);
        if (mode === 'lookup_error') return { errors: [{ message: PRIVATE, path: ['orders'], extensions: { code: 'ACCESS_DENIED' } }] };
        return { data: { orders: { nodes: mode === 'existing' ? [proof()] : mode === 'duplicate' ? [proof(), proof()] : [], pageInfo: { hasNextPage: mode === 'more_matches' } } } };
      }
      assert.equal(operation, SANDBOX_ORDER_CREATE_MUTATION);
      assert.deepEqual(operations, [SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY, SANDBOX_ORDER_CREATE_MUTATION], 'The guarded writer rechecks native identity, scopes and reference before mutation');
      nativeMutations++;
      assert.equal(options.retries, 0);
      assert.deepEqual(options.variables, {
        order: {
          test: true, currency: 'USD', presentmentCurrency: 'USD', financialStatus: 'PAID', taxesIncluded: false,
          sourceIdentifier: sandboxCheckoutReference(A.attemptId), tags: ['mulch-whop-sandbox', T.orderTag],
          lineItems: [{ title: C.title, quantity: 1, priceSet: money('10.00'), requiresShipping: false, taxable: false, giftCard: false }],
          transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money('10.00') }],
        },
        options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: 'BYPASS' },
      }, 'Only the shorter tag changes; full reference, monetary/gateway contract and no-fulfillment options remain fixed');
      enteredMutation?.();
      if (mutationBarrier) await mutationBarrier;
      if (mode === 'unknown') throw new Error(PRIVATE);
      if (mode === 'rejected') return { data: { orderCreate: { order: null, userErrors: [{ code: 'INVALID', field: ['order'],
        message: `${TAG_REJECTION} ${TOKEN}; ${PRIVATE}; ${URL_SECRET}; ${SHOPIFY_SECRET}; ${WHOP_SECRET}; phone ${PHONE}` }] } } };
      return { data: { orderCreate: { order: proof(), userErrors: [] } } };
    } }) });
    const createService = (env = fixture) => createSandboxCustomerCheckout({ pool, env, models, orders,
      entitlements: {
        access: async user => {
          paidAccessReads++; await assertReserved();
          assert.equal(user.id, OWNER); assert.equal(user.email.toLowerCase(), 'main@mulchcheckout.com');
          return { hasAccess };
        },
        refresh: async () => assert.fail('The server-owned correction must mirror the paid access gate, not refresh via a provider'),
      },
      shopify: { withSandboxOrderAccess: async (store, work) => {
        accessReads++; await assertReserved();
        assert.equal(store.id, A.storeId); assert.equal(store.owner_id, OWNER);
        if (mode === 'access_error') throw new Error(PRIVATE);
        return work({ shop: C.shop, shopId: C.shopId, token: TOKEN, deadline: Date.now() + 20000 });
      } },
      whop: {
        create: async () => assert.fail('Never create another Whop checkout or charge'),
        payment: async attempt => {
          paymentReads++;
          const saved = await assertReserved();
          if (paymentReads === 1) assert.equal(saved.order_data.operatorTagCorrection.outcome, 'started', 'Durably reserve the new approval before current customer-payment/provider I/O');
          assert.equal(attempt.id, A.attemptId); assert.equal(attempt.payment_id, A.paymentId);
          assert.equal(attempt.account_id, A.accountId);
          if (mode === 'payment_error') throw new Error(PRIVATE);
          return { id: mode === 'payment_mismatch' ? 'pay_otherOfflinePayment' : A.paymentId, amount: '10.00', currencyCode: 'USD' };
        },
      },
    });
    const assertStoppedWithoutReservation = async service => {
      const before = await readAttempt();
      // An internal startup runner may report a safe skip or throw a guarded
      // AppError; neither form may reserve approval or reach provider work.
      try { assertScrubbed(await service.runCorrectedVerification()); }
      catch (error) {
        assert.ok(Number.isInteger(error.status) && error.status >= 400 && error.status < 600, 'Only a guarded application error may escape');
        assertScrubbed({ code: error.code, message: error.message });
      }
      assert.deepEqual((await readAttempt()).order_data, before.order_data);
      assert.equal(Object.hasOwn((await readAttempt()).order_data || {}, 'operatorTagCorrection'), false);
      assertNoProviderWork();
    };
    const assertConsumedNoReplay = async () => {
      const before = { nativeMutations, paymentReads, accessReads, operations: [...operations] };
      const history = (await readAttempt()).order_data;
      await createService().runCorrectedVerification();
      await createService().recoverOnce(row, A.attemptId);
      await createService().diagnoseOnce(row, A.attemptId);
      assert.deepEqual({ nativeMutations, paymentReads, accessReads, operations }, before);
      assert.deepEqual((await readAttempt()).order_data, history);
    };

    await t.test('disabled/unconfigured startup and non-owner gates cannot consume correction approval', async () => {
      for (const env of [
        { ...fixture, MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'no' },
        { ...fixture, MULCH_SANDBOX_CUSTOMER_API_KEY: '' },
      ]) { await reset(); await assertStoppedWithoutReservation(createService(env)); }
      await reset(); await pool.query("UPDATE mulch_users SET email='other-owner@example.invalid' WHERE id=$1", [OWNER]);
      await assertStoppedWithoutReservation(createService()); assert.equal(paidAccessReads, 0);
      await reset({ owner_id: OTHER });
      await assertStoppedWithoutReservation(createService()); assert.equal(paidAccessReads, 0);
    });
    await t.test('paid-provider and bound-store failures consume the intent and cannot later auto-write after restart', async () => {
      for (const nextAccess of [false, 'true']) {
        await reset(); hasAccess = nextAccess;
        assertScrubbed(await createService().runCorrectedVerification());
        const saved = await assertReserved();
        assert.equal(saved.order_data.operatorTagCorrection.outcome, 'stopped_before_write');
        assert.equal(paidAccessReads, 1); assertNoProviderWork();
        hasAccess = true; await createService().runCorrectedVerification();
        assert.equal(paidAccessReads, 1); assertNoProviderWork(); assertHistory(await readAttempt());
      }
      await reset(); await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [ENTITLEMENT]);
      assertScrubbed(await createService().runCorrectedVerification());
      assert.equal((await assertReserved()).order_data.operatorTagCorrection.outcome, 'stopped_before_write');
      assert.ok(storeReads.some(read => read.userId === OWNER && read.storeId === A.storeId), 'Use the existing paid-store binding gate even when access() returns true');
      assertNoProviderWork(); await createService().runCorrectedVerification(); assert.equal(paidAccessReads, 1);
    });
    await t.test('eligibility is limited to the exact paid uncertain target and both consumed known-rejection approvals', async () => {
      const invalidData = [
        null, {}, { test: true }, { ...oldData, test: 'true' },
        { test: true, operatorRecovery: oldData.operatorRecovery },
        { test: true, operatorDiagnosticRecovery: oldData.operatorDiagnosticRecovery },
        ...['operatorRecovery', 'operatorDiagnosticRecovery'].flatMap(key => [
          { ...oldData, [key]: { ...oldData[key], version: 2 } },
          { ...oldData, [key]: { ...oldData[key], version: '1' } },
          { ...oldData, [key]: { ...oldData[key], approval: T.approval } },
          { ...oldData, [key]: { ...oldData[key], approval: undefined } },
          ...['started', 'order_verified', 'stopped_before_write', 'uncertain'].map(outcome => ({ ...oldData, [key]: { ...oldData[key], outcome } })),
        ]),
        ...[undefined, '', 'Gateway is not a valid payment gateway for this order.'].map(diagnostic => ({
          ...oldData, operatorDiagnosticRecovery: { ...oldData.operatorDiagnosticRecovery, diagnostic },
        })),
      ];
      for (const overrides of [
        { id: OTHER }, { store_id: OTHER_STORE }, { payment_id: null }, { payment_id: 'pay_otherOfflinePayment' },
        { account_id: 'biz_otherOfflineAccount' }, { payment_verified_at: null }, { order_write_started_at: null },
        { state: 'payment_verified' }, { order_id: proof().id },
        ...invalidData.map(order_data => ({ order_data })),
      ]) { await reset(overrides); await assertStoppedWithoutReservation(createService()); }
      // The database disallows test:false; do not weaken its CHECK constraint.
      await reset(); const attempt = await readAttempt();
      const malformedView = customerAttemptView({ ...attempt, order_data: { ...oldData, test: false } });
      assert.equal(malformedView.order, undefined);
      assert.notEqual(malformedView.tagCorrection?.available, true);
      assert.equal(customerAttemptView(attempt).order, undefined, 'Consumed histories are not native order proof');
      for (const change of [{ id: OTHER }, { store_id: OTHER_STORE }, { payment_id: 'pay_otherOfflinePayment' }, { account_id: 'biz_otherOfflineAccount' }]) {
        assert.equal(customerAttemptView({ ...attempt, ...change }).tagCorrection, undefined, 'Optional correction display is exact-target only');
      }
    });
    await t.test('concurrent calls, duplicates and restart produce at most one native mutation and retain all histories', async () => {
      await reset(); let release, entered;
      mutationBarrier = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { entered = resolve; }); enteredMutation = entered;
      const first = createService().runCorrectedVerification();
      await Promise.race([started, first.then(() => assert.fail('Expected the native mutation barrier to be entered'))]);
      try {
        const before = { nativeMutations, paymentReads, accessReads, operations: [...operations] };
        // The runner may observe the durable marker before entering the common
        // lock, or report that lock as busy. Both must be strictly read-only.
        try { assertScrubbed(await createService().runCorrectedVerification()); }
        catch (error) { assert.equal(error.code, 'sandbox_checkout_busy'); }
        assert.deepEqual({ nativeMutations, paymentReads, accessReads, operations }, before);
        await assert.rejects(createService().process(row, A.attemptId), { code: 'sandbox_checkout_busy' });
      } finally { release(); }
      assertScrubbed(await first);
      const saved = await assertReserved();
      assert.equal(saved.state, 'order_created'); assert.equal(saved.order_id, proof().id);
      assert.equal(saved.order_data.id, proof().id); assert.equal(saved.order_data.test, true);
      assert.equal(saved.order_data.total, '10.00'); assert.equal(saved.order_data.sourceIdentifier, sandboxCheckoutReference(A.attemptId));
      assert.equal(saved.order_data.operatorTagCorrection.outcome, 'order_verified');
      assert.ok(Number.isFinite(Date.parse(saved.order_data.operatorTagCorrection.finishedAt)));
      assertCorrectionView(saved, 'order_verified');
      assert.ok(paidAccessReads >= 1);
      assert.ok(storeReads.some(read => read.userId === OWNER && read.storeId === A.storeId));
      await assertConsumedNoReplay(); await createService().process(row, A.attemptId);
      assert.equal(nativeMutations, 1); assert.equal(paymentReads, 1); assert.equal(accessReads, 1);
      assertHistory(await readAttempt());
    });
    await t.test('an interrupted durable marker or any already-present correction key prevents resumption after restart', async () => {
      for (const marker of [
        { version: 1, approval: T.approval, orderTag: T.orderTag, startedAt: '2026-12-01T23:12:00.000Z', originalWriteStartedAt: START, outcome: 'started' },
        null,
      ]) {
        await reset({ order_data: { ...oldData, operatorTagCorrection: marker } });
        const before = await readAttempt();
        for (let index = 0; index < 2; index++) assertScrubbed(await createService().runCorrectedVerification());
        assert.deepEqual((await readAttempt()).order_data, before.order_data);
        assertNoProviderWork(); assertHistory(await readAttempt());
      }
    });
    await t.test('a previously confirmed order is returned read-only without adding a correction marker', async () => {
      await reset({ state: 'order_created', order_id: proof().id, order_data: { ...oldData, id: proof().id, total: '10.00' } });
      const before = await readAttempt();
      assertScrubbed(await createService().runCorrectedVerification());
      assert.deepEqual((await readAttempt()).order_data, before.order_data);
      assertNoProviderWork(); assertHistory(await readAttempt());
    });
    await t.test('the guarded writer reuses a verified existing match without an order mutation', async () => {
      await reset(); mode = 'existing'; assertScrubbed(await createService().runCorrectedVerification());
      const saved = await assertReserved();
      assert.equal(saved.state, 'order_created'); assert.equal(saved.order_id, proof().id);
      assert.equal(saved.order_data.operatorTagCorrection.outcome, 'order_verified');
      assert.deepEqual(operations, [SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY]);
      assert.equal(nativeMutations, 0); assert.equal(paymentReads, 1);
      await assertConsumedNoReplay();
    });
    await t.test('customer-payment failures and native access, identity, scopes or ambiguous lookup consume only the new approval', async () => {
      for (const nextMode of ['payment_error', 'payment_mismatch', 'access_error', 'identity_error', 'identity_mismatch', 'scope_missing', 'lookup_error', 'duplicate', 'more_matches']) {
        await reset(); mode = nextMode; assertScrubbed(await createService().runCorrectedVerification());
        const saved = await assertReserved();
        assert.equal(saved.state, 'order_uncertain'); assert.equal(saved.order_id, null);
        assert.equal(customerAttemptView(saved).order, undefined);
        assert.equal(saved.order_data.operatorTagCorrection.outcome, 'stopped_before_write');
        assertScrubbed(saved.order_data); assertScrubbed(saved.safe_message);
        assert.equal(nativeMutations, 0); assert.equal(paymentReads, 1);
        await assertConsumedNoReplay();
      }
    });
    await t.test('native known rejection stores the safe actual validation message, keeps both old histories and cannot replay', async () => {
      await reset(); mode = 'rejected'; assertScrubbed(await createService().runCorrectedVerification());
      const saved = await assertReserved();
      assert.equal(saved.state, 'order_uncertain'); assert.equal(saved.order_id, null);
      assert.equal(saved.order_data.operatorTagCorrection.outcome, 'known_rejection');
      assert.ok(saved.safe_message.includes(TAG_REJECTION)); assert.match(saved.safe_message, /INVALID.*field order/);
      assert.ok(saved.order_data.operatorTagCorrection.diagnostic.includes(TAG_REJECTION));
      assert.match(saved.order_data.operatorTagCorrection.diagnostic, /INVALID.*field order/);
      assertScrubbed(saved.order_data); assertScrubbed(saved.safe_message);
      assert.equal(nativeMutations, 1); assert.equal(paymentReads, 1);
      await assertConsumedNoReplay();
    });
    await t.test('unknown outcome survives restart and ordinary processing remains read-only while preserving all three histories', async () => {
      await reset(); mode = 'unknown'; assertScrubbed(await createService().runCorrectedVerification());
      const saved = await assertReserved();
      assert.equal(saved.state, 'order_uncertain'); assert.equal(saved.order_id, null);
      assert.equal(saved.order_data.operatorTagCorrection.outcome, 'uncertain');
      assertScrubbed(saved.order_data); assertScrubbed(saved.safe_message);
      const histories = saved.order_data;
      await assertConsumedNoReplay();
      mode = 'success'; const absent = await createService().process(row, A.attemptId);
      assert.equal(absent.state, 'order_uncertain'); assert.match(absent.message, /read-only/);
      assert.deepEqual((await readAttempt()).order_data, histories); assert.equal(nativeMutations, 1);
      mode = 'existing'; const found = await createService().process(row, A.attemptId);
      assert.equal(found.state, 'order_created'); assert.equal(found.order.test, true);
      for (const key of ['operatorRecovery', 'operatorDiagnosticRecovery', 'operatorTagCorrection']) {
        assert.deepEqual(found.order[key], histories[key]);
      }
      assertCorrectionView(await readAttempt(), 'uncertain'); assertHistory(await readAttempt());
      assert.equal(nativeMutations, 1);
      await assertConsumedNoReplay();
    });
  } finally { await pool.end(); }
});

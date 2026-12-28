import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createCustomerSubscriptionPortalAdapter } from '../src/customer-subscription-portal-adapter.js';
import { createCustomerPortal, CUSTOMER_PORTAL_POLICY } from '../src/customer-portal.js';
import { fail } from '../src/security.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { Vault } from '../../fee-service/src/vault.js';
import { snapshotMac, openOrderSnapshot, buildShopperOrderPayload } from '../src/shopper-order-contract.js';

// All records are isolated fixtures. No pg client, credentials, migration runner,
// native provider, real database, browser or external network is used here.
const clone = value => structuredClone(value);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const future = () => new Date(Date.now() + 86400000).toISOString();
const code = expected => error => error.code === expected;
const postgresTimestamp = value => typeof value === 'string' ? value.replace(/Z$/, '+00:00') : value;

function fixture() {
  const storeId = randomUUID(), ownerId = randomUUID(), subscriptionId = randomUUID();
  const customerId = 'user_IsolatedPortalBuyer', accountId = 'biz_IsolatedPortalChild';
  const row = { id: storeId, owner_id: ownerId, shop_domain: 'isolated-portal.myshopify.com', plan: 'premium', consent: true };
  const account = { store_id: storeId, owner_id: ownerId, account_id: accountId, parent_account_id: MERCHANT_WHOP_PARENT,
    external_id: `mulch-store:${storeId}`, shop_domain: row.shop_domain, shop_id: 'gid://shopify/Shop/71', state: 'bound' };
  const initialCheckoutId = randomUUID();
  const terms = { version: 1, storeId, initialCheckoutId, title: 'Isolated controlled subscription',
    collectionMode: 'mulch-controlled-saved-method', billingPeriodDays: 30, cancelFutureRenewals: true, pauseFutureRenewals: true,
    cadence: 'monthly', maximumCycles: 120, noCatchupCharges: true,
    variantId:'gid://shopify/ProductVariant/11',quantity:1,catalogUnitMinor:'9500',goodsMinor:'9500',shippingMinor:'500',discountMinor:'0',
    discountBasisPoints:0,taxMode:'exclusive',shopifyProductId:'gid://shopify/Product/1',
    priceMinor: '10000', grossMinor: '10800', taxMinor: '800', failedPaymentRetries: false };
  const subscription = { id: subscriptionId, store_id: storeId, owner_id: ownerId, customer_subject: customerId,
    account_id: accountId, parent_account_id: MERCHANT_WHOP_PARENT, shop_domain: row.shop_domain, shop_id: account.shop_id,
    offer_id:randomUUID(),offer_version:1,
    product_id: 'prod_IsolatedPhysicalProduct', member_id: 'mber_IsolatedBuyer', setup_intent_id: 'sint_IsolatedSetup',
    payment_method_id: 'payt_IsolatedCard', provider: 'whop', environment: 'production', api_date: API_VERSION_DATE,
    initial_checkout_id: initialCheckoutId, terms, terms_hash: digest(terms), accepted_at: new Date().toISOString(),
    state: 'active', current_cycle: 0, next_renewal_at: future(), canceled_at: null, issue: null,
    snapshot_ciphertext: 'ISOLATED_IMMUTABLE_SNAPSHOT', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const subscriptions = new Map([[subscriptionId, subscription]]);
  const captured = new Date(Date.now() - 86400000).toISOString();
  const cycles = [{ id: randomUUID(), subscription_id: subscriptionId, cycle_number: 0, due_at: new Date(Date.now() - 2 * 86400000).toISOString(),
    checkout_id: initialCheckoutId, submission_started_at: captured, state: 'paid', payment_id: 'pay_IsolatedPaid', attempt_id: randomUUID(),
    captured_at: captured, capture_status: 'succeeded', captured_gross_minor: '10800', captured_tax_minor: '800',
    expected_fee_minor: '302', captured_fee_minor: '302', reconcile_count: 0 }];
  const vault = new Vault('81'.repeat(32)), key = vault.key.toString('hex');
  const binding = {storeId,ownerId,accountId,shopId:account.shop_id,shopDomain:row.shop_domain,parentAccountId:MERCHANT_WHOP_PARENT};
  const address = {country:'US',state:'CA',postal_code:'94105',city:'Test City',line1:'ISOLATED SHIPPING ADDRESS'};
  const originalInput = {requestId:randomUUID(),items:[{variantId:terms.variantId,quantity:1}],
    billing:{email:'isolated@example.test',name:'Isolated Test Buyer',address:clone(address)},shippingAddress:clone(address)};
  subscription.snapshot_ciphertext = vault.seal({input:originalInput,binding}, `mulch-customer-subscription:${subscriptionId}`);
  const checkouts = new Map(), attempts = new Map(), orders = new Map(), snapshots = new Map();
  const retention = new Map(), deliveries = new Map(), deliveryConsents = new Map();
  const feeStore = {id:storeId,merchant_id:ownerId,account_id:accountId,product_id:subscription.product_id,shop_domain:row.shop_domain};
  function prove(cycle, {prices=terms,shippingAddress=originalInput.shippingAddress,offerPricing,delivery,shipping}={}) {
    const id = cycle.checkout_id, reviewId = randomUUID(), shippingId = shipping?.id ?? randomUUID();
    const input = {...clone(originalInput),requestId:cycle.cycle_number ? cycle.id : originalInput.requestId,shippingAddress:clone(shippingAddress)};
    const review = {id:reviewId,store_id:storeId,owner_id:ownerId,account_id:accountId,shop_id:account.shop_id,shop_domain:row.shop_domain,
      product_id:subscription.product_id,tax_mode:terms.taxMode,allowed_variants:[terms.variantId],shipping_resource_id:shippingId,shipping_version:1};
    const config = {shipping:shipping ?? {id:shippingId,version:1,status:'configured',config:{currency:'usd',zones:[{country:'US',rateMinor:prices.shippingMinor,freeOverMinor:'0'}]}},
      ...(offerPricing ? {offerPricing}:{}),...(delivery ? {delivery}:{})};
    const catalog = {shop:{id:account.shop_id,domain:row.shop_domain,currency:'USD',taxesIncluded:terms.taxMode==='inclusive',taxShipping:true},
      items:clone(input.items),variants:[{id:terms.variantId,productId:terms.shopifyProductId,priceMinor:terms.catalogUnitMinor}]};
    const cart = {id,storeId,ownerId,accountId,shopId:account.shop_id,shopDomain:row.shop_domain,parentAccountId:MERCHANT_WHOP_PARENT,
      productId:subscription.product_id,reviewId,currency:'usd',priceMinor:prices.priceMinor,grossMinor:prices.grossMinor,taxMinor:prices.taxMinor,
      overrideTaxType:terms.taxMode,expiresAt:future(),billingAddress:input.billing.address,shippingAddress:input.shippingAddress};
    const snapshot = {input,binding:clone(binding),catalog,review,config,cart};
    const checkout = {id,store_id:storeId,owner_id:ownerId,account_id:accountId,shop_id:account.shop_id,product_id:subscription.product_id,
      provider:'whop',environment:'production',parent_account_id:MERCHANT_WHOP_PARENT,api_date:API_VERSION_DATE,payload_version:1,
      request_id:input.requestId,review_id:reviewId,tax_mode:terms.taxMode,price_minor:cart.priceMinor,gross_minor:cart.grossMinor,tax_minor:cart.taxMinor,
      command_hash:'3'.repeat(64),expires_at:cart.expiresAt};
    for (const domain of ['binding','review','catalog','config']) checkout[domain==='catalog' ? 'cart_hash':`${domain}_hash`] = snapshotMac(key,domain,snapshot[domain]);
    checkout.snapshot_ciphertext = vault.seal(snapshot,`mulch-shopper-snapshot:${id}`);
    const attempt = {id:cycle.attempt_id,store_id:storeId,command_key:`mulch-checkout-${id}`,order_reference:`mulch-checkout:${id}`,
      request_hash:checkout.command_hash,quote_id:`pq_Isolated${cycle.cycle_number}`,payment_id:cycle.payment_id,status:'succeeded',issue:null,
      counted_at:cycle.captured_at,gross_minor:prices.grossMinor,tax_minor:prices.taxMinor,
      fee_minor:cycle.expected_fee_minor,actual_fee_minor:cycle.captured_fee_minor,refunded_minor:'0'};
    const payload = buildShopperOrderPayload(checkout,attempt,openOrderSnapshot(checkout,key));
    const order = {checkout_id:id,attempt_id:attempt.id,payment_id:attempt.payment_id,store_id:storeId,owner_id:ownerId,account_id:accountId,
      shop_id:account.shop_id,shop_domain:row.shop_domain,state:'recorded',issue:null,recorded_at:cycle.captured_at,
      shopify_order_id:`gid://shopify/Order/${cycle.cycle_number+2001}`,checkout_tag:`mulch-checkout-${id}`,
      payload_hash:createHmac('sha256',vault.key).update('mulch-shopper-order-v1\0').update(JSON.stringify(payload)).digest('hex')};
    checkouts.set(id,checkout); attempts.set(attempt.id,attempt); orders.set(id,order); snapshots.set(id,snapshot);
    return {checkout,attempt,order,snapshot};
  }
  prove(cycles[0]);
  const log = [], held = new Set(), receipts = new Map();
  let paid = true, accounts = [account], ignoreUpdate = false, afterCommit = null, beforeCommit = null,
    modelHook = null, connectionId = 0, schemaInstalled = true, ignoreReceipt = false, observedAt = null;
  const models = { async storeRow(owner, id, client, lock) {
    log.push({ model: true, owner, id, client: client?.id || 'pool', lock });
    if (modelHook) await modelHook({ owner, id, client, lock });
    if (!paid || owner !== row.owner_id || id !== row.id) fail('not_found', 'Isolated paid entitlement denied.', 404);
    return clone(row);
  } };
  async function query(sql, params = [], client) {
    const q = sql.replace(/\s+/g, ' ').trim();
    log.push({ sql: q, params: clone(params), client: client?.id || 'pool' });
    let rows = [];
    if (q === 'BEGIN') { assert.ok(client); client.snapshot = clone([...subscriptions]); client.receiptSnapshot = clone([...receipts]); }
    else if (q.startsWith('SET LOCAL')) assert.ok(client?.snapshot);
    else if (q.includes('pg_try_advisory_xact_lock')) {
      assert.ok(client?.snapshot); const locked = !held.has(params[0]);
      if (locked) { held.add(params[0]); client.lockKey = params[0]; }
      rows = [{ locked }];
    } else if (q === 'COMMIT') {
      assert.ok(client?.snapshot); if (beforeCommit) await beforeCommit();
      client.snapshot = null; client.receiptSnapshot = null;
      if (client.lockKey) held.delete(client.lockKey);
      if (afterCommit) await afterCommit();
    } else if (q === 'ROLLBACK') {
      if (client.snapshot) { subscriptions.clear(); for (const [id, saved] of client.snapshot) subscriptions.set(id, saved); }
      if (client.receiptSnapshot) { receipts.clear(); for (const [id, saved] of client.receiptSnapshot) receipts.set(id, saved); }
      client.snapshot = null; if (client.lockKey) held.delete(client.lockKey);
    } else if (q.startsWith("SELECT to_regclass('mulch_customer_subscription_portal_changes')")) {
      rows = [{ changes: schemaInstalled ? 'mulch_customer_subscription_portal_changes' : null, installed: schemaInstalled }];
    } else if (q === 'SELECT clock_timestamp() AS observed_at') {
      rows = [{ observed_at: observedAt ?? new Date().toISOString() }];
    } else if (q.startsWith('SELECT * FROM mulch_customer_subscription_portal_changes')) {
      assert.match(q, /WHERE action_id=\$1$/); rows = receipts.has(params[0]) ? [receipts.get(params[0])] : [];
    } else if (q.startsWith('INSERT INTO mulch_customer_subscription_portal_changes')) {
      assert.ok(client?.snapshot && client.lockKey, 'Receipt must be atomic with the worker-locked mutation');
      assert.match(q, /ON CONFLICT\(action_id\) DO NOTHING RETURNING \*/);
      if (!ignoreReceipt && !receipts.has(params[0])) {
        const [action_id, subscription_id, store_id, owner_id, account_id, customer_subject, type, input_hash, result, result_hash] = params;
        const receipt = { action_id, subscription_id, store_id, owner_id, account_id, customer_subject, type, input_hash,
          result: JSON.parse(result), result_hash, committed_at: new Date().toISOString() };
        receipts.set(action_id, receipt); rows = [receipt];
      }
    } else if (q.startsWith('SELECT * FROM mulch_merchant_whop_accounts')) {
      rows = accounts.filter(a => a.store_id === params[0] && a.owner_id === params[1]);
    } else if (q.startsWith('SELECT * FROM mulch_customer_subscriptions')) {
      assert.match(q, /store_id=\$1 AND customer_subject=\$2 AND owner_id=\$3 AND account_id=\$4/);
      rows = [...subscriptions.values()].filter(s => s.store_id === params[0] && s.customer_subject === params[1]
        && s.owner_id === params[2] && s.account_id === params[3] && (!q.includes('AND id=$5') || s.id === params[4]));
    } else if (q.startsWith('SELECT * FROM mulch_shopper_checkouts WHERE id=$1')) {
      rows = checkouts.has(params[0]) ? [checkouts.get(params[0])] : [];
    } else if (q.startsWith("SELECT to_regclass('mulch_customer_retention_consumptions')")) {
      rows = [{retention:'mulch_customer_retention_consumptions',delivery:'mulch_customer_delivery_consumptions'}];
    } else if (q.includes('FROM mulch_customer_retention_agreements a')) {
      assert.match(q, /LEFT JOIN mulch_customer_retention_consumptions x ON x.agreement_id=a.id/);
      rows = retention.has(params[1]) ? [retention.get(params[1])] : [];
    } else if (q.includes('FROM mulch_customer_delivery_consumptions x')) {
      rows = deliveries.has(params[1]) ? [deliveries.get(params[1])] : [];
    } else if (q.includes('FROM mulch_customer_delivery_proposals p')) {
      rows = deliveryConsents.has(params[0]) ? [deliveryConsents.get(params[0])] : [];
    } else if (q.startsWith('SELECT c.id AS cycle_id,')) {
      assert.match(q, /a.store_id=\$2::text AND a.payment_id=c.payment_id/);
      assert.match(q, /a.command_key='mulch-checkout-' \|\| c.checkout_id::text/);
      assert.match(q, /a.order_reference='mulch-checkout:' \|\| c.checkout_id::text/);
      assert.match(q, /'gross_minor',a.gross_minor::text/);
      assert.match(q, /LEFT JOIN mulch_shopper_orders o ON o.checkout_id=c.checkout_id/);
      rows=cycles.filter(c=>c.subscription_id===params[0] && c.state==='paid').map(c=>({cycle_id:c.id,
        checkout_proof:checkouts.has(c.checkout_id) ? {...checkouts.get(c.checkout_id),expires_at:postgresTimestamp(checkouts.get(c.checkout_id).expires_at)} : undefined,
        attempt_proof:attempts.has(c.attempt_id) ? {...attempts.get(c.attempt_id),counted_at:postgresTimestamp(attempts.get(c.attempt_id).counted_at)} : undefined,
        order_proof:orders.get(c.checkout_id),fee_store_proof:feeStore}));
    } else if (q.startsWith('SELECT c.*,a.counted_at AS captured_at')) {
      assert.match(q, /a.store_id=\$2::text AND a.payment_id=c.payment_id/);
      assert.match(q, /a.command_key='mulch-checkout-' \|\| c.checkout_id::text/);
      if (q.includes('a.status AS capture_status')) {
        assert.match(q, /a.order_reference='mulch-checkout:' \|\| c.checkout_id::text/);
        rows = cycles.filter(c => c.subscription_id === params[0]).sort((a, b) => a.cycle_number - b.cycle_number).slice(0, 122);
      } else rows = cycles.filter(c => c.subscription_id === params[0] && c.cycle_number <= params[2]).sort((a, b) => b.cycle_number - a.cycle_number);
    } else if (q.startsWith('SELECT id FROM mulch_customer_subscription_cycles')) {
      rows = cycles.filter(c => c.subscription_id === params[0] && c.submission_started_at && ['submitting', 'pending', 'unknown'].includes(c.state)).slice(0, 1);
    } else if (q.startsWith('UPDATE mulch_customer_subscriptions')) {
      assert.ok(client?.snapshot && client.lockKey, 'Every write needs the transaction and shared worker lock');
      assert.match(q, /store_id=\$\d AND customer_subject=\$\d AND owner_id=\$\d AND account_id=\$\d/);
      assert.match(q, /AND canceled_at IS NULL/);
      assert.doesNotMatch(q.split(' WHERE ')[0].replace("CASE WHEN current_cycle=0 AND trial_ends_at IS NOT NULL THEN 'trialing' ELSE 'active' END", "'active'"), /current_cycle|issue=|terms|snapshot|payment|amount|price|tax/);
      const s = subscriptions.get(params[0]);
      if (!ignoreUpdate && s) {
        const cancel = q.includes('state=$2'), resume = q.includes('SET state=CASE');
        const scope = cancel || resume ? params.slice(2) : params.slice(1);
        if (s.store_id === scope[0] && s.customer_subject === scope[1] && s.owner_id === scope[2] && s.account_id === scope[3]
          && (cancel ? ['enrolled', 'trialing', 'active', 'paused'] : resume ? ['paused'] : ['enrolled', 'trialing', 'active']).includes(s.state) && !s.canceled_at
          && (!resume || (s.next_renewal_at == null && Date.parse(params[1]) > Date.parse(observedAt ?? new Date().toISOString())))) {
          s.state = cancel ? params[1] : resume ? s.current_cycle === 0 && s.trial_ends_at != null ? 'trialing' : 'active' : 'paused';
          s.next_renewal_at = resume ? params[1] : null; s.updated_at = new Date().toISOString();
          if (cancel) s.canceled_at ??= new Date().toISOString(); rows = [s];
        }
      }
    } else assert.fail(`Unmocked SQL: ${q}`);
    return { rows: clone(rows), rowCount: rows.length };
  }
  const pool = { async query(sql, params) {
    assert.match(sql.trim(), /^SELECT/, 'Pool operations outside transactions are read-only'); return query(sql, params);
  }, async connect() {
    const client = { id: ++connectionId, release() { log.push({ release: true, client: client.id }); },
      query(sql, params) { return query(sql, params, client); } };
    return client;
  } };
  const scope = { row: clone(row), storeId, customerId, accountId, subscriptionId };
  const adapter = createCustomerSubscriptionPortalAdapter({ pool, models, env: {}, deliveryVault:vault });
  const action = (type = 'cancel') => { const actionId = randomUUID(); return { ...scope, actionId, idempotencyKey: actionId,
    ...(type === 'cancel' ? { cancelAtPeriodEnd: true } : {}) }; };
  return { adapter, pool, models, scope, row, account, subscription, subscriptions, cycles, log, held, receipts, action,
    vault,key,originalInput,binding,checkouts,attempts,orders,snapshots,feeStore,prove,retention,deliveries,deliveryConsents,
    setPaid(value) { paid = value; }, setAccounts(value) { accounts = value; }, ignoreUpdate(value = true) { ignoreUpdate = value; },
    onCommit(hook) { afterCommit = hook; }, beforeCommit(hook) { beforeCommit = hook; }, onModel(hook) { modelHook = hook; },
    setNow(value) { observedAt = value; }, setSchema(value) { schemaInstalled = value; }, ignoreReceipt(value = true) { ignoreReceipt = value; } };
}
const writes = f => f.log.filter(entry => entry.sql?.startsWith('UPDATE'));
const immutable = s => Object.fromEntries(Object.entries(s).filter(([key]) => !['state', 'next_renewal_at', 'canceled_at', 'updated_at'].includes(key)));

 test('construction is side-effect free and configured is a boolean independent of every charge gate', async () => {
  let calls = 0;
  const pool = { query() { calls++; throw Error('Forbidden database work'); }, connect() { calls++; throw Error('Forbidden database work'); } };
  const models = { storeRow() { calls++; throw Error('Forbidden model work'); } };
  const env = new Proxy({}, { get() { assert.fail('The adapter must not read any provider credential or charge gate'); } });
  const adapter = createCustomerSubscriptionPortalAdapter({ pool, models, env });
  assert.equal(adapter.configured, true); assert.equal(adapter.nativeVerified, false); assert.equal(calls, 0);
  assert.equal(createCustomerSubscriptionPortalAdapter().configured, false);
  assert.equal(createCustomerSubscriptionPortalAdapter({ pool: { query() {} }, models }).configured, false);
  await assert.rejects(() => createCustomerSubscriptionPortalAdapter().resolveCustomer({}), code('portal_unavailable'));
});

test('resolveCustomer binds only an existing enrolled subject to the permanent child/store/owner', async () => {
  const f = fixture();
  assert.deepEqual(await f.adapter.resolveCustomer(f.scope), { verified: true, storeId: f.scope.storeId, customerId: f.scope.customerId, accountId: f.scope.accountId });
  assert.equal(f.log[0].model, true); assert.equal(writes(f).length, 0);
  f.subscriptions.clear(); await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('not_found'));
});
test('authenticated empty resolution verifies permanent store binding but never creates enrollment or owner-link authority', async () => {
  const f = fixture(); f.subscriptions.clear();
  assert.deepEqual(await f.adapter.resolveAuthenticatedCustomer(f.scope), { verified: true, storeId: f.scope.storeId, customerId: f.scope.customerId, accountId: f.scope.accountId });
  assert.deepEqual(await f.adapter.listSubscriptions(f.scope), []);
  assert.equal(await f.adapter.getSubscription(f.scope), null);
  await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('not_found'));
  assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
  f.account.account_id = MERCHANT_WHOP_PARENT;
  await assert.rejects(() => f.adapter.resolveAuthenticatedCustomer(f.scope), code('portal_unavailable'));
});
test('arbitrary emails, native IDs, unbound user_ IDs and foreign scoped subscriptions are not bindings', async () => {
  const f = fixture();
  for (const customerId of ['buyer@example.test', 'mber_IsolatedBuyer', 'mem_IsolatedBuyer', randomUUID(), 'user_NoEnrollment']) {
    await assert.rejects(() => f.adapter.resolveCustomer({ ...f.scope, customerId }), code('not_found'));
  }
  assert.equal(await f.adapter.getSubscription({ ...f.scope, customerId: 'user_OtherBuyer' }), null);
  assert.equal(await f.adapter.getSubscription({ ...f.scope, subscriptionId: randomUUID() }), null);
  await assert.rejects(() => f.adapter.getSubscription({ ...f.scope, subscriptionId: undefined }), code('not_found'));
  await assert.rejects(() => f.adapter.getSubscription({ ...f.scope, subscriptionId: 'mem_Native' }), code('not_found'));
  await assert.rejects(() => f.adapter.listSubscriptions({ ...f.scope, accountId: undefined }), code('portal_unavailable'));
  assert.equal(writes(f).length, 0);
});
test('paid Premium is re-read, not trusted from the supplied row', async () => {
  const f = fixture(); f.setPaid(false);
  await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('not_found'));
  f.setPaid(true); f.row.plan = 'standard';
  await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('premium_required'));
  f.row.plan = 'premium'; f.row.owner_id = randomUUID();
  await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('not_found'));
});
test('permanent account parent, child, owner, store, shop and state mismatches fail closed', async () => {
  for (const change of [{ parent_account_id: 'biz_OtherParent' }, { account_id: MERCHANT_WHOP_PARENT }, { account_id: 'biz_OtherChild' },
    { owner_id: randomUUID() }, { store_id: randomUUID() }, { shop_id: 'gid://shopify/Shop/99' }, { shop_domain: 'foreign.myshopify.com' },
    { external_id: 'mulch-store:foreign' }, { state: 'blocked' }, { state: 'provisioning' }]) {
    const f = fixture(); Object.assign(f.account, change);
    await assert.rejects(() => f.adapter.resolveCustomer(f.scope)); assert.equal(writes(f).length, 0);
  }
  const f = fixture(); f.setAccounts([f.account, clone(f.account)]);
  await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('portal_unavailable'));
});
test('production routing, consented controlled terms and existing identity fields are independently verified', async () => {
  for (const change of [{ parent_account_id: 'biz_Foreign' }, { provider: 'shopify' }, { environment: 'sandbox' }, { api_date: 'unverified' },
    { shop_id: 'gid://shopify/Shop/99' }, { shop_domain: 'foreign.myshopify.com' }, { product_id: 'wrong' }, { setup_intent_id: 'wrong' },
    { payment_method_id: 'wrong' }, { member_id: 'wrong' }, { accepted_at: null }, { current_cycle: -1 }, { state: 'invented' }, { terms_hash: '0'.repeat(64) }]) {
    const f = fixture(); Object.assign(f.subscription, change);
    await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('portal_unavailable'));
  }
  for (const change of [{ collectionMode: 'whop-automatic' }, { storeId: randomUUID() }, { initialCheckoutId: randomUUID() }]) {
    const f = fixture(); Object.assign(f.subscription.terms, change); f.subscription.terms_hash = digest(f.subscription.terms);
    await assert.rejects(() => f.adapter.resolveCustomer(f.scope), code('portal_unavailable'));
  }
});
test('list/get normalize local UUID records without native secrets and keep unsupported features precise', async () => {
  const f = fixture(); const [s] = await f.adapter.listSubscriptions(f.scope);
  assert.equal(s.id, f.subscription.id); assert.equal(s.status, 'active'); assert.equal(s.verified, true);
  assert.equal(s.currentPeriodEnd, f.subscription.next_renewal_at); assert.equal(s.cancelAtPeriodEnd, false); assert.equal(s.paused, false);
  assert.deepEqual(s.capabilities, { cancelAtPeriodEnd: true, pause: true, resume: false, delivery: false });
  assert.equal(s.capabilityReasons.resume, 'subscription_not_paused'); assert.match(s.capabilityReasons.delivery, /engine.*unavailable.*billed_orders_immutable/);
  assert.doesNotMatch(JSON.stringify(s), /ISOLATED_IMMUTABLE_SNAPSHOT|payt_IsolatedCard|sint_IsolatedSetup|mber_IsolatedBuyer|prod_IsolatedPhysicalProduct/);
  assert.deepEqual(await f.adapter.getSubscription(f.scope), s); assert.deepEqual(await f.adapter.listDeliveries(f.scope), []);
  assert.equal(typeof f.adapter.resume, 'function'); assert.equal(typeof f.adapter.updateFutureDelivery, 'function');
});
test('all durable lifecycle states map to portal statuses without inventing a native membership', async () => {
  const mappings = { enrolled: 'scheduled', active: 'active', paused: 'active', canceling: 'unresolved', canceled: 'canceled', failed: 'past_due', review: 'unresolved' };
  for (const [state, status] of Object.entries(mappings)) {
    const f = fixture(); f.subscription.state = state;
    const s = await f.adapter.getSubscription(f.scope); assert.equal(s.status, status); assert.equal(s.paused, state === 'paused');
    if (['canceled', 'failed', 'review'].includes(state)) assert.equal(s.capabilities.cancelAtPeriodEnd || s.capabilities.pause, false);
  }
});
test('pause/cancel cleared scheduling dates recover only an exact already-paid period', async () => {
  const f = fixture(); f.subscription.next_renewal_at = null;
  let s = await f.adapter.getSubscription(f.scope);
  assert.equal(s.currentPeriodEnd, new Date(Date.parse(f.cycles[0].captured_at) + 30 * 86400000).toISOString());
  f.cycles[0].captured_at = null; assert.equal((await f.adapter.getSubscription(f.scope)).currentPeriodEnd, null);
  f.subscription.current_cycle = 1;
  f.cycles.push({ ...clone(f.cycles[0]), id: randomUUID(), cycle_number: 1, due_at: future(), captured_at: future() });
  s = await f.adapter.getSubscription(f.scope);
  assert.equal(s.currentPeriodEnd, new Date(Date.parse(f.cycles[1].due_at) + 30 * 86400000).toISOString());
  f.cycles[1].state = 'pending'; assert.equal((await f.adapter.getSubscription(f.scope)).currentPeriodEnd, null);
});
test('cancel uses the worker advisory key, locks current authority and re-reads its committed receipt', async () => {
  const f = fixture(); const before = immutable(f.subscription), cycles = clone(f.cycles), input = f.action();
  const result = await f.adapter.cancelAtPeriodEnd(input);
  assert.equal(result.actionId, input.actionId); assert.equal(result.verified, true); assert.equal(result.accountId, f.scope.accountId);
  assert.equal(result.subscription.cancelAtPeriodEnd, true); assert.equal(result.subscription.status, 'canceled');
  assert.deepEqual(immutable(f.subscription), before); assert.deepEqual(f.cycles, cycles); assert.equal(f.subscription.next_renewal_at, null);
  assert.deepEqual(f.log.find(entry => entry.sql?.includes('pg_try_advisory_xact_lock')).params, [`mulch-customer-subscription:${f.scope.subscriptionId}`]);
  assert.ok(f.log.some(entry => entry.model && entry.lock === true));
  assert.ok(f.log.some(entry => entry.sql?.includes('mulch_merchant_whop_accounts') && entry.sql.endsWith('FOR SHARE')));
  assert.ok(f.log.some(entry => entry.sql?.includes('mulch_customer_subscriptions') && entry.sql.endsWith('FOR UPDATE')));
  const commit = f.log.findIndex(entry => entry.sql === 'COMMIT');
  assert.ok(f.log.slice(commit + 1).some(entry => entry.sql?.startsWith('SELECT * FROM mulch_customer_subscriptions') && entry.client === 'pool'));
  assert.ok(f.log.slice(commit + 1).some(entry => entry.sql?.startsWith('SELECT * FROM mulch_customer_subscription_portal_changes') && entry.client === 'pool'));
  assert.deepEqual(f.receipts.get(input.actionId).result, result);
  assert.equal(f.held.size, 0); assert.equal(writes(f).length, 1);
});
test('pause updates only the local schedule and leaves paid/current-cycle and cancellation markers immutable', async () => {
  const f = fixture(); const before = immutable(f.subscription), cycles = clone(f.cycles);
  const result = await f.adapter.pause(f.action('pause')); assert.equal(result.subscription.paused, true); assert.equal(result.subscription.status, 'active');
  assert.equal(result.subscription.cancelAtPeriodEnd, false); assert.equal(f.subscription.canceled_at, null);
  assert.deepEqual(immutable(f.subscription), before); assert.deepEqual(f.cycles, cycles);
  assert.doesNotMatch(writes(f)[0].sql, /canceled_at=/);
  const count = writes(f).length; await f.adapter.pause(f.action('pause')); assert.equal(writes(f).length, count);
});
test('every in-flight submitted cycle makes cancellation canceling without modifying paid or pending cycles', async () => {
  for (const state of ['submitting', 'pending', 'unknown']) {
    const f = fixture(); f.cycles.push({ ...clone(f.cycles[0]), id: randomUUID(), cycle_number: 1, state });
    const before = clone(f.cycles); const result = await f.adapter.cancelAtPeriodEnd(f.action());
    assert.equal(f.subscription.state, 'canceling'); assert.equal(result.subscription.status, 'unresolved');
    assert.equal(result.subscription.cancelAtPeriodEnd, true); assert.deepEqual(f.cycles, before);
  }
});
test('a merely planned unsubmitted future cycle does not fabricate an in-flight charge', async () => {
  const f = fixture(); f.cycles.push({ ...clone(f.cycles[0]), id: randomUUID(), cycle_number: 1, state: 'planned', submission_started_at: null });
  await f.adapter.cancelAtPeriodEnd(f.action()); assert.equal(f.subscription.state, 'canceled');
});
test('canceling never reverts via pause or another cancel, even after pending rows change', async () => {
  const f = fixture(); f.subscription.state = 'canceling'; f.subscription.canceled_at = new Date().toISOString(); f.subscription.next_renewal_at = null;
  const before = clone(f.subscription);
  await assert.rejects(() => f.adapter.pause(f.action('pause')), code('portal_action_unsupported'));
  assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before);
  await f.adapter.cancelAtPeriodEnd(f.action()); assert.equal(writes(f).length, 0);
  assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before);
});
test('a cancellation marker prevents pause even if an inconsistent row still looks active', async () => {
  const f = fixture(); f.subscription.canceled_at = new Date().toISOString();
  const s = await f.adapter.getSubscription(f.scope); assert.equal(s.capabilities.pause, false); assert.equal(s.capabilityReasons.pause, 'cancellation_already_requested');
  await assert.rejects(() => f.adapter.pause(f.action('pause')), code('portal_action_unsupported')); assert.equal(writes(f).length, 0);
});
test('terminal canceled/failed/review subscriptions are never updated, including timestamps', async () => {
  for (const state of ['canceled', 'failed', 'review']) for (const method of ['cancelAtPeriodEnd', 'pause', 'resume']) {
    const f = fixture(); f.subscription.state = state; const before = clone(f.subscription);
    await assert.rejects(() => f.adapter[method](f.action(method === 'cancelAtPeriodEnd' ? 'cancel' : method)), code('portal_action_unsupported'));
    assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before); assert.equal(writes(f).length, 0); assert.equal(f.held.size, 0);
  }
});
test('worker lock contention rejects before binding writes and never submits replacement work', async () => {
  const f = fixture(); const key = `mulch-customer-subscription:${f.scope.subscriptionId}`; f.held.add(key);
  await assert.rejects(() => f.adapter.cancelAtPeriodEnd(f.action()), code('customer_subscription_busy'));
  assert.equal(writes(f).length, 0); assert.equal(f.subscription.state, 'active'); assert.ok(f.held.has(key));
  assert.ok(f.log.some(entry => entry.sql === 'ROLLBACK')); assert.ok(f.log.some(entry => entry.release));
});
test('paid or permanent child authority lost inside the mutation transaction cannot change the schedule', async () => {
  for (const scenario of ['paid', 'child']) {
    const f = fixture(); f.onModel(({ lock }) => { if (lock) scenario === 'paid' ? f.setPaid(false) : f.account.state = 'blocked'; });
    await assert.rejects(() => f.adapter.pause(f.action('pause'))); assert.equal(writes(f).length, 0); assert.equal(f.held.size, 0);
  }
});
test('explicit cancel flag and portal action identity are mandatory before receipt or schedule writes', async () => {
  const f = fixture();
  for (const change of [{ cancelAtPeriodEnd: false }, { cancelAtPeriodEnd: undefined }, { idempotencyKey: randomUUID() }]) {
    await assert.rejects(() => f.adapter.cancelAtPeriodEnd({ ...f.action(), ...change }), code('portal_action_unsupported'));
  }
  assert.equal(writes(f).length, 0); assert.ok(!f.log.some(entry => entry.sql?.includes('mulch_portal_actions')));
});
test('accepted terms can disable cancellation or pause without inventing capability support', async () => {
  for (const [term, method, capability] of [['cancelFutureRenewals', 'cancelAtPeriodEnd', 'cancelAtPeriodEnd'], ['pauseFutureRenewals', 'pause', 'pause']]) {
    const f = fixture(); f.subscription.terms[term] = false; f.subscription.terms_hash = digest(f.subscription.terms);
    assert.equal((await f.adapter.getSubscription(f.scope)).capabilities[capability], false);
    await assert.rejects(() => f.adapter[method](f.action(method === 'pause' ? 'pause' : 'cancel')), code('portal_action_unsupported')); assert.equal(writes(f).length, 0);
  }
});
test('a zero-row write rolls back without a receipt; lost post-commit binding cannot claim verified success', async () => {
  for (const scenario of ['zero', 'missing', 'paid']) {
    const f = fixture();
    if (scenario === 'zero') f.ignoreUpdate();
    else f.onCommit(() => scenario === 'missing' ? f.subscriptions.clear() : f.setPaid(false));
    await assert.rejects(() => f.adapter.pause(f.action('pause'))); assert.equal(f.held.size, 0);
    assert.equal(f.log.some(entry => entry.sql === 'COMMIT'), scenario !== 'zero');
    assert.equal(f.receipts.size, scenario === 'zero' ? 0 : 1);
  }
});
test('lost commit response reconciles only the exact durable action receipt across adapter restart', async () => {
  const f = fixture(); f.onCommit(() => { throw Error('Isolated lost commit response'); });
  const input = f.action('pause'); await assert.rejects(() => f.adapter.pause(input));
  assert.equal(f.subscriptions.get(f.scope.subscriptionId).state, 'paused');
  const before = f.log.length;
  const result = await f.adapter.reconcileAction({ ...input, type: 'pause' });
  assert.equal(result.subscription.paused, true);
  for (const type of ['cancel', 'resume', 'delivery']) assert.equal(await f.adapter.reconcileAction({ ...input, type }), null);
  const restarted = createCustomerSubscriptionPortalAdapter({ pool: f.pool, models: f.models, deliveryVault:f.vault });
  assert.deepEqual(await restarted.reconcileAction({ ...input, type: 'pause' }), result);
  assert.ok(f.log.slice(before).every(entry => !entry.sql || entry.sql.startsWith('SELECT')));
  assert.equal(writes(f).length, 1);
});
test('bounded listing refuses more than the portal maximum rather than silently truncating authority', async () => {
  const f = fixture();
  for (let i = 0; i < 1000; i++) { const s = clone(f.subscription); s.id = randomUUID(); f.subscriptions.set(s.id, s); }
  await assert.rejects(() => f.adapter.listSubscriptions(f.scope), code('portal_unavailable'));
});

// Portal possession/CSRF remain the real authorization boundary. This tiny
// repository exists only in tests; the adapter always uses the injected SQL pool.
function portalRepository() {
  const links = new Map(), sessions = new Map(), actions = new Map();
  return { links, sessions, actions, async schemaReady() { return true; }, async rateLimit() {},
    async createLink(value) { links.set(value.id, clone(value)); },
    async createSession(value) { sessions.set(value.id, clone(value)); },
    async consumeLink(value) {
      const link = links.get(value.linkId);
      if (!link || link.storeId !== value.storeId || link.tokenHash !== value.linkHash || link.consumed) fail('portal_unauthorized', 'Capability required.', 401);
      link.consumed = true; sessions.set(value.id, { ...value, customerId: link.customerId, accountId: link.accountId });
      return { customerId: link.customerId, accountId: link.accountId };
    },
    async authorize(storeId, tokenHash) { return [...sessions.values()].find(s => s.storeId === storeId && s.tokenHash === tokenHash) || null; },
    async logout(id) { sessions.delete(id); },
    async reserve(value) {
      const old = [...actions.values()].find(a => a.request_id === value.requestId);
      if (old) return { action: clone(old), created: false };
      const action = { id: value.id, store_id: value.storeId, customer_key: value.customerId, account_id: value.accountId,
        subscription_id: value.subscriptionId, request_id: value.requestId, request_hash: value.requestHash, type: value.type, state: 'submitting', result: null };
      actions.set(action.id, action); return { action: clone(action), created: true };
    },
    async finish(id, state, result) { Object.assign(actions.get(id), { state, result }); return clone(actions.get(id)); },
    async getAction(storeId, customerId, id) { const a = actions.get(id); return a?.store_id === storeId && a.customer_key === customerId ? clone(a) : null; },
  };
}
async function withPortal(work, customerAuth) {
  const f = fixture(), repository = portalRepository(), origin = 'https://isolated-portal.example.test';
  const pool = { ...f.pool, async query(sql, params) {
    if (sql.startsWith('SELECT owner_id FROM mulch_app_stores')) return { rows: params[0] === f.scope.storeId ? [{ owner_id: f.row.owner_id }] : [] };
    return f.pool.query(sql, params);
  } };
  let portal;
  const restart = () => { portal = createCustomerPortal({ pool, models: f.models, env: { APP_ORIGIN: origin },
    subscriptionAdapter: createCustomerSubscriptionPortalAdapter({ pool, models: f.models, deliveryVault:f.vault }), repository,
    customerAuth: customerAuth?.(f) }); };
  restart();
  const server = createServer(async (req, res) => {
    const context = req.headers['x-test-owner'] === 'yes' ? { row: f.scope.row, session: { user: { id: f.row.owner_id } } } : {};
    if (!await portal.handle(req, res, new URL(req.url, origin), context)) res.writeHead(404).end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pub = route => `/api/customer-portal/stores/${f.scope.storeId}/${route}`;
  const request = async (route, { body, owner, session, csrf = true, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method: body ? 'POST' : 'GET',
      headers: { Origin: origin, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(owner ? { 'x-test-owner': 'yes' } : {}),
        ...(session ? { 'x-mulch-portal-token': session.token, ...(csrf ? { 'x-mulch-portal-csrf': session.csrfToken } : {}) } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const login = async () => {
    const issued = await request(`/api/stores/${f.scope.storeId}/customer-portal/access-links`, { owner: true, body: { customerId: f.scope.customerId, confirmed: true } });
    assert.equal(issued.status, 201);
    const access = new URL(issued.data.url).hash.slice('#access='.length);
    const entered = await request(pub('exchange'), { body: { access, accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY } });
    assert.equal(entered.status, 201);
    assert.equal((await request(pub('exchange'), { body: { access, accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY } })).status, 401);
    return entered.data;
  };
  try { await work({ ...f, repository, request, pub, login, restart }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
test('verified sign-in enters an empty portal, but public subject, missing CSRF, owner link and foreign subscription stay unauthorized', async () => withPortal(async f => {
  f.subscriptions.clear(); const body = { accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY };
  const headers = { cookie: 'SYNTHETIC_SIGNIN=verified', 'x-mulch-customer-csrf': 'c'.repeat(43) };
  assert.equal((await f.request(f.pub('sign-in'), { body, headers: { 'x-customer-id': f.scope.customerId } })).status, 503);
  assert.equal((await f.request(f.pub('sign-in'), { body, headers: { cookie: headers.cookie } })).status, 403);
  assert.equal(f.repository.sessions.size, 0);
  const entered = await f.request(f.pub('sign-in'), { body, headers }); assert.equal(entered.status, 201);
  const listed = await f.request(f.pub('subscriptions'), { session: entered.data });
  assert.equal(listed.status, 200); assert.deepEqual(listed.data, { subscriptions: [], nativeVerified: false });
  assert.equal((await f.request(f.pub('subscriptions'), { headers: { 'x-customer-id': f.scope.customerId } })).status, 401);
  const issued = await f.request(`/api/stores/${f.scope.storeId}/customer-portal/access-links`, { owner: true, body: { customerId: f.scope.customerId, confirmed: true } });
  assert.equal(issued.status, 503); assert.equal(f.repository.links.size, 0);
  const cancel = await f.request(f.pub(`subscriptions/${f.scope.subscriptionId}/cancel`), { session: entered.data, body: { requestId: randomUUID(), confirmed: true } });
  assert.equal(cancel.status, 404); assert.equal(f.repository.actions.size, 0); assert.equal(writes(f).length, 0);
  f.restart(); assert.equal((await f.request(f.pub('subscriptions'), { session: entered.data })).status, 200);
}, f => {
  const identities = new WeakMap();
  return { async verify(req, scope) {
    if (req.headers.cookie !== 'SYNTHETIC_SIGNIN=verified' || scope.storeId !== f.scope.storeId) fail('portal_unauthorized', 'Synthetic sign-in required.', 401);
    const identity = Object.freeze({ verified: true, storeId: f.scope.storeId, customerId: f.scope.customerId, expiresAt: future() });
    identities.set(identity, req); return identity;
  }, async verifyCsrf(req, identity) { return identities.get(identity) === req && req.headers['x-mulch-customer-csrf'] === 'c'.repeat(43); } };
}));
test('actual portal requires customer possession and CSRF before invoking the durable adapter; DTOs stay local', async () => withPortal(async f => {
  const route = f.pub(`subscriptions/${f.scope.subscriptionId}/cancel`);
  const body = { requestId: randomUUID(), confirmed: true };
  assert.equal((await f.request(f.pub('subscriptions'), { headers: { 'x-customer-id': f.scope.customerId, 'x-customer-email': 'buyer@example.test', 'x-test-owner': 'yes' } })).status, 401);
  const session = await f.login();
  const listed = await f.request(f.pub('subscriptions'), { session }); assert.equal(listed.status, 200);
  assert.equal(listed.data.nativeVerified, false); assert.equal(listed.data.subscriptions[0].id, f.scope.subscriptionId);
  assert.doesNotMatch(JSON.stringify(listed.data), /accountId|customerId|mber_|payt_|sint_|snapshot/);
  assert.equal((await f.request(route, { body, session, csrf: false })).status, 403);
  assert.equal((await f.request(route, { body, session, headers: { Origin: 'https://foreign.example.test' } })).status, 403);
  assert.equal(writes(f).length, 0);
  const result = await f.request(route, { body, session }); assert.equal(result.status, 200); assert.equal(result.data.state, 'succeeded');
  assert.equal(result.data.result.subscription.cancelAtPeriodEnd, true);
  f.restart(); assert.equal((await f.request(route, { body, session })).data.state, 'succeeded'); assert.equal(writes(f).length, 1);
}));
test('portal resolves a lost-commit action across restart using its exact committed local receipt', async () => withPortal(async f => {
  const session = await f.login(); f.onCommit(() => { throw Error('Isolated ambiguous commit'); });
  const route = f.pub(`subscriptions/${f.scope.subscriptionId}/pause`), body = { requestId: randomUUID(), confirmed: true };
  const result = await f.request(route, { body, session }); assert.equal(result.status, 202); assert.equal(result.data.state, 'unknown');
  assert.equal(f.subscriptions.get(f.scope.subscriptionId).state, 'paused');
  f.restart(); const action = await f.request(f.pub(`actions/${result.data.id}`), { session });
  assert.equal(action.status, 200); assert.equal(action.data.state, 'succeeded');
  assert.equal(action.data.result.subscription.paused, true);
  assert.equal((await f.request(route, { body, session })).data.state, 'succeeded'); assert.equal(writes(f).length, 1);
}));
test('source contains no schema writes, provider calls or alternate authorization/gate implementation', async () => {
  const source = await readFile(new URL('../src/customer-subscription-portal-adapter.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:fetch|createPayment|createCustomerSubscriptions|customerSubscriptionsSchemaReady|setInterval|CREATE TABLE|ALTER TABLE|GRANT|DELETE FROM)\s*\(/);
  assert.equal((source.match(/INSERT INTO /g) || []).length, 2);
  assert.match(source, /INSERT INTO mulch_customer_subscription_portal_changes/);
  assert.match(source, /INSERT INTO mulch_customer_portal_delivery_receipts/);
  assert.doesNotMatch(source, /WHOP_API_KEY|PAYLOAD_ENCRYPTION_KEY|LIVE_PAYMENT_ACTIVATION_APPROVED/);
});

// Resume/receipt fixtures exercise only local SQL contracts, never native or
// real-PostgreSQL acceptance. The parent owns the separate real-PG integration.
const DAY = 86400000;
function paused(f) { f.subscription.state = 'paused'; f.subscription.next_renewal_at = null; return f; }
function anchored(f, elapsedDays = 95) {
  const anchor = Date.parse('2026-01-01T12:34:56.789Z');
  f.cycles[0].captured_at = new Date(anchor).toISOString();
  f.cycles[0].due_at = new Date(anchor - 2 * DAY).toISOString();
  f.setNow(new Date(anchor + elapsedDays * DAY).toISOString());
  f.prove(f.cycles[0]);
  return anchor;
}

test('resume restores only the local schedule at the next future original paid cadence boundary', async () => {
  const f = paused(fixture()), anchor = anchored(f), input = f.action('resume');
  const before = immutable(f.subscription), cycles = clone(f.cycles);
  const available = await f.adapter.getSubscription(f.scope);
  assert.equal(available.capabilities.resume, true); assert.equal(available.capabilityReasons.resume, undefined);
  const result = await f.adapter.resume(input);
  assert.equal(result.subscription.status, 'active'); assert.equal(result.subscription.paused, false);
  assert.equal(result.subscription.cancelAtPeriodEnd, false); assert.equal(result.subscription.capabilities.resume, false);
  assert.equal(f.subscription.next_renewal_at, new Date(anchor + 120 * DAY).toISOString());
  assert.notEqual(f.subscription.next_renewal_at, new Date(anchor + 125 * DAY).toISOString(), 'Never anchor a first charge to now');
  assert.equal(f.subscription.current_cycle, 0); assert.deepEqual(immutable(f.subscription), before); assert.deepEqual(f.cycles, cycles);
  assert.deepEqual(f.receipts.get(input.actionId).result, result); assert.equal(writes(f).length, 1);
  assert.match(writes(f)[0].sql, /state='paused'.*\$2::timestamptz>clock_timestamp\(\)/);
  assert.equal(f.log.filter(e => e.sql?.startsWith('INSERT')).length, 1);
  assert.ok(f.log.filter(e => e.sql?.startsWith('INSERT')).every(e => e.sql.includes('mulch_customer_subscription_portal_changes')));
});

test('resume accepts an exactly reconciled zero-rounded fee without changing the paid cycle', async () => {
  const f = paused(fixture()), anchor = anchored(f);
  f.cycles[0].expected_fee_minor = '0'; f.cycles[0].captured_fee_minor = '0';
  f.prove(f.cycles[0]);
  const before = clone(f.cycles);
  assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume, true);
  const result = await f.adapter.resume(f.action('resume'));
  assert.equal(result.subscription.status, 'active');
  assert.equal(f.subscription.next_renewal_at, new Date(anchor + 120 * DAY).toISOString());
  assert.deepEqual(f.cycles, before); assert.equal(f.receipts.size, 1);
});

test('resume skips elapsed boundaries without catch-up, including exactly-on-boundary clocks and all accepted cadences', async () => {
  for (const [cadence, days] of Object.entries({ weekly: 7, monthly: 30, quarterly: 90 })) {
    for (const delta of [-1, 0, 1]) {
      const f = paused(fixture()), anchor = anchored(f, 0);
      f.subscription.terms.cadence = cadence; f.subscription.terms.billingPeriodDays = days;
      f.subscription.terms_hash = digest(f.subscription.terms);
      f.setNow(new Date(anchor + 4 * days * DAY + delta).toISOString());
      await f.adapter.resume(f.action('resume'));
      const boundary = delta < 0 ? 4 : 5;
      assert.equal(f.subscription.next_renewal_at, new Date(anchor + boundary * days * DAY).toISOString());
      assert.equal(f.cycles.length, 1); assert.equal(f.subscription.current_cycle, 0);
    }
  }
});

test('resume after a paid renewal uses immutable original due_at, not a late capture or a new now-based date', async () => {
  for (const dueDays of [30, 90]) {
    const f = paused(fixture()), anchor = anchored(f);
    f.subscription.current_cycle = 1;
    f.cycles.push({ ...clone(f.cycles[0]), id: randomUUID(), cycle_number: 1, checkout_id: randomUUID(), attempt_id: randomUUID(),
      payment_id: 'pay_IsolatedRenewal', due_at: new Date(anchor + dueDays * DAY).toISOString(),
      captured_at: new Date(anchor + (dueDays + 2) * DAY).toISOString() });
    f.prove(f.cycles[1]);
    const before = clone(f.cycles); await f.adapter.resume(f.action('resume'));
    assert.equal(f.subscription.next_renewal_at, new Date(anchor + 120 * DAY).toISOString());
    assert.equal(f.subscription.current_cycle, 1); assert.deepEqual(f.cycles, before);
  }
});

test('resume never starts enrolled/active schedules, reverses cancellation or repairs terminal/issue states', async () => {
  for (const change of [{ state: 'enrolled' }, { state: 'active' }, { state: 'canceling' }, { state: 'canceled' },
    { state: 'failed' }, { state: 'review' }, { canceled_at: new Date().toISOString() }, { issue: 'outcome_unknown' },
    { current_cycle: 120 }, { next_renewal_at: future() }]) {
    const f = paused(fixture()); Object.assign(f.subscription, change);
    const before = clone(f.subscription);
    assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume, false);
    await assert.rejects(() => f.adapter.resume(f.action('resume')), code('portal_action_unsupported'));
    assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before); assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
  }
});

test('resume requires original accepted pause/no-catchup/no-retry cadence terms and installed receipt schema', async () => {
  for (const change of [{ pauseFutureRenewals: false }, { noCatchupCharges: false }, { failedPaymentRetries: true },
    { cadence: 'weekly' }, { billingPeriodDays: 0 }, { maximumCycles: 121 }]) {
    const f = paused(fixture()); Object.assign(f.subscription.terms, change); f.subscription.terms_hash = digest(f.subscription.terms);
    // Invalid days also invalidate period reporting; neither path claims safety.
    if (change.billingPeriodDays === 0) await assert.rejects(() => f.adapter.getSubscription(f.scope), code('portal_unavailable'));
    else assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume, false);
    await assert.rejects(() => f.adapter.resume(f.action('resume')), code('portal_action_unsupported'));
    assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
  }
  const f = paused(fixture()); f.setSchema(false);
  const s = await f.adapter.getSubscription(f.scope);
  assert.equal(s.capabilities.resume, false); assert.equal(s.capabilityReasons.resume, 'controlled_schedule_receipts_unavailable');
  await assert.rejects(() => f.adapter.resume(f.action('resume')), code('portal_action_unsupported')); assert.equal(writes(f).length, 0);
});

test('resume rejects any pending/unknown/submitting/failed/review/planned cycle even when submission markers are absent', async () => {
  for (const state of ['pending', 'unknown', 'submitting', 'failed', 'review', 'planned']) {
    for (const submission_started_at of [null, new Date().toISOString()]) {
      const f = paused(fixture());
      f.cycles.push({ ...clone(f.cycles[0]), id: randomUUID(), cycle_number: 1, checkout_id: randomUUID(), state, submission_started_at });
      const before = clone(f.cycles);
      const s = await f.adapter.getSubscription(f.scope); assert.equal(s.capabilities.resume, false);
      assert.equal(s.capabilityReasons.resume, 'unpaid_cycle_requires_reconciliation');
      await assert.rejects(() => f.adapter.resume(f.action('resume')), code('portal_action_unsupported'));
      assert.deepEqual(f.cycles, before); assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
    }
  }
});

test('resume requires exact immutable paid capture/store-checkout-ledger proof, never a previous paid fallback', async () => {
  for (const change of [{ captured_at: null }, { capture_status: 'pending' }, { captured_gross_minor: '10801' },
    { captured_tax_minor: '801' }, { expected_fee_minor: '0' }, { captured_fee_minor: '301' },
    { payment_id: null }, { attempt_id: null }, { checkout_id: null }, { checkout_id: randomUUID() }]) {
    const f = paused(fixture()); Object.assign(f.cycles[0], change);
    await assert.rejects(() => f.adapter.resume(f.action('resume')), code('portal_action_unsupported'));
    assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
  }
  for (const scenario of ['missing', 'missing-current', 'missing-initial', 'off-cadence', 'future-paid-due']) {
    const f = paused(fixture()), anchor = anchored(f);
    if (scenario === 'missing') f.cycles.length = 0;
    else {
      f.subscription.current_cycle = 1;
      if (scenario !== 'missing-current') f.cycles.push({ ...clone(f.cycles[0]), id: randomUUID(), checkout_id: randomUUID(), cycle_number: 1,
        due_at: new Date(anchor + (scenario === 'off-cadence' ? 31 : scenario === 'future-paid-due' ? 120 : 30) * DAY).toISOString() });
      if (scenario === 'missing-initial') f.cycles.shift();
    }
    assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume, false);
    await assert.rejects(() => f.adapter.resume(f.action('resume')), code('portal_action_unsupported'));
    assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
  }
});

test('replayed pause/resume/cancel UUIDs return their own historical results without repeating later mutations', async () => {
  const f = fixture(), pauseInput = f.action('pause');
  const pauseResult = await f.adapter.pause(pauseInput);
  const resumeInput = f.action('resume'), resumeResult = await f.adapter.resume(resumeInput);
  assert.equal(f.subscription.state, 'active');
  const beforeReplay = writes(f).length;
  assert.deepEqual(await f.adapter.pause(pauseInput), pauseResult); assert.equal(f.subscription.state, 'active');
  assert.deepEqual(await f.adapter.reconcileAction({ ...pauseInput, type: 'pause' }), pauseResult);
  assert.equal(writes(f).length, beforeReplay);
  const cancelInput = f.action(), cancelResult = await f.adapter.cancelAtPeriodEnd(cancelInput);
  assert.equal(f.subscription.state, 'canceled');
  const writesAfterCancel = writes(f).length;
  for (const [type, input, expected, method] of [['pause', pauseInput, pauseResult, 'pause'], ['resume', resumeInput, resumeResult, 'resume'],
    ['cancel', cancelInput, cancelResult, 'cancelAtPeriodEnd']]) {
    assert.deepEqual(await f.adapter[method](input), expected);
    assert.deepEqual(await f.adapter.reconcileAction({ ...input, type }), expected);
  }
  assert.equal(f.subscription.state, 'canceled'); assert.equal(writes(f).length, writesAfterCancel); assert.equal(f.receipts.size, 3);
});

test('action UUID and input hash bind exact type/subscription/store/child/owner/subject and cannot be reused', async () => {
  const f = fixture(), input = f.action('pause'); await f.adapter.pause(input);
  await assert.rejects(() => f.adapter.resume(input), code('portal_idempotency_conflict'));
  await assert.rejects(() => f.adapter.cancelAtPeriodEnd({ ...input, cancelAtPeriodEnd: true }), code('portal_idempotency_conflict'));
  for (const type of ['cancel', 'resume', 'delivery']) assert.equal(await f.adapter.reconcileAction({ ...input, type }), null);
  assert.equal(await f.adapter.reconcileAction({ ...f.action('pause'), type: 'pause' }), null);
  assert.equal(await f.adapter.reconcileAction({ ...input, type: 'pause', subscriptionId: randomUUID() }), null);
  assert.equal(await f.adapter.reconcileAction({ ...input, type: 'pause', customerId: 'user_Other' }), null);
  await assert.rejects(() => f.adapter.reconcileAction({ ...input, type: 'pause', accountId: 'biz_OtherChild' }));
  const receipt = f.receipts.get(input.actionId);
  for (const [field, value] of [['subscription_id', randomUUID()], ['store_id', randomUUID()], ['owner_id', randomUUID()],
    ['account_id', 'biz_Other'], ['customer_subject', 'user_Other'], ['input_hash', '0'.repeat(64)]]) {
    const old = receipt[field]; receipt[field] = value;
    assert.equal(await f.adapter.reconcileAction({ ...input, type: 'pause' }), null);
    await assert.rejects(() => f.adapter.pause(input), code('portal_idempotency_conflict'));
    receipt[field] = old;
  }
  assert.equal(writes(f).length, 1); assert.equal(f.receipts.size, 1);
});

test('unsupported command inputs cannot be ignored or substituted under an already-receipted action ID', async () => {
  const f = fixture(), input = f.action('pause'); await f.adapter.pause(input);
  for (const extra of [{ nextRenewalAt: future() }, { deliveryAt: future() }, { address: { line1: 'Replacement' } },
    { currentCycle: 7 }, { deliveryId: randomUUID() }, { cancelAtPeriodEnd: true }, { type: 'resume' }]) {
    await assert.rejects(() => f.adapter.pause({ ...input, ...extra }), code('portal_action_unsupported'));
  }
  assert.equal(writes(f).length, 1); assert.equal(f.receipts.size, 1);
});

test('read-only reconciliation never infers a receipt from current paused/canceled/active state', async () => {
  for (const [state, type] of [['paused', 'pause'], ['canceled', 'cancel'], ['active', 'resume']]) {
    const f = fixture(); f.subscription.state = state;
    const before = clone(f.subscription);
    assert.equal(await f.adapter.reconcileAction({ ...f.action(type), type }), null);
    assert.deepEqual(f.subscription, before); assert.equal(f.receipts.size, 0);
    assert.ok(f.log.every(e => !e.sql || e.sql.startsWith('SELECT')));
  }
});

test('receipt snapshots are returned by value and damaged result proof is never reported as success', async () => {
  const f = fixture(), input = f.action('pause'), original = await f.adapter.pause(input);
  const copy = clone(original); original.subscription.status = 'canceled';
  assert.deepEqual(await f.adapter.reconcileAction({ ...input, type: 'pause' }), copy);
  f.receipts.get(input.actionId).result_hash = '0'.repeat(64);
  await assert.rejects(() => f.adapter.reconcileAction({ ...input, type: 'pause' }), code('portal_unavailable'));
  await assert.rejects(() => f.adapter.pause(input), code('portal_unavailable')); assert.equal(writes(f).length, 1);
});

test('failed receipt insertion or failed pre-commit rolls back the schedule and leaves reconciliation unknown', async () => {
  for (const scenario of ['receipt-conflict', 'before-commit']) {
    const f = fixture(), input = f.action('pause'), before = clone(f.subscription);
    if (scenario === 'receipt-conflict') f.ignoreReceipt();
    else f.beforeCommit(() => { throw Error('Isolated known pre-commit failure'); });
    await assert.rejects(() => f.adapter.pause(input));
    assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before); assert.equal(f.receipts.size, 0); assert.equal(f.held.size, 0);
    assert.equal(await f.adapter.reconcileAction({ ...input, type: 'pause' }), null);
  }
});

test('lost commit for each action reconciles its committed receipt and a same-ID replay never repeats mutation', async () => {
  for (const [type, method] of [['cancel', 'cancelAtPeriodEnd'], ['pause', 'pause'], ['resume', 'resume']]) {
    const f = type === 'resume' ? paused(fixture()) : fixture(), input = f.action(type);
    f.onCommit(() => { throw Error('Isolated transaction outcome unknown'); });
    await assert.rejects(() => f.adapter[method](input));
    const restarted = createCustomerSubscriptionPortalAdapter({ pool: f.pool, models: f.models, deliveryVault:f.vault });
    const result = await restarted.reconcileAction({ ...input, type });
    assert.equal(result.actionId, input.actionId); assert.equal(result.verified, true);
    f.onCommit(null); assert.deepEqual(await restarted[method](input), result);
    assert.equal(writes(f).length, 1); assert.equal(f.receipts.size, 1); assert.equal(f.held.size, 0);
  }
});

test('receipt replay and reconciliation retain independent paid Premium/store/child checks', async () => {
  for (const scenario of ['paid', 'premium', 'child']) {
    const f = fixture(), input = f.action('pause'); await f.adapter.pause(input);
    if (scenario === 'paid') f.setPaid(false);
    if (scenario === 'premium') f.row.plan = 'standard';
    if (scenario === 'child') f.account.state = 'blocked';
    await assert.rejects(() => f.adapter.reconcileAction({ ...input, type: 'pause' }));
    await assert.rejects(() => f.adapter.pause(input));
    assert.equal(writes(f).length, 1); assert.equal(f.receipts.size, 1);
  }
});

test('resume contends with the same renewal advisory key and rechecks paid/child authority in transaction', async () => {
  const f = paused(fixture()), key = `mulch-customer-subscription:${f.scope.subscriptionId}`; f.held.add(key);
  await assert.rejects(() => f.adapter.resume(f.action('resume')), code('customer_subscription_busy'));
  assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
  for (const scenario of ['paid', 'child']) {
    const g = paused(fixture());
    g.onModel(({ lock }) => { if (lock) scenario === 'paid' ? g.setPaid(false) : g.account.state = 'blocked'; });
    await assert.rejects(() => g.adapter.resume(g.action('resume')));
    assert.equal(writes(g).length, 0); assert.equal(g.receipts.size, 0); assert.equal(g.held.size, 0);
  }
});

test('migration 018 is additive/idempotent and guards permanent exact receipt identity/results', async () => {
  const migration = await readFile(new URL('../migrations/018_customer_subscription_portal_changes.sql', import.meta.url), 'utf8');
  assert.match(migration, /^BEGIN;/); assert.match(migration, /COMMIT;\s*$/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS mulch_customer_subscription_portal_changes/);
  assert.match(migration, /action_id uuid PRIMARY KEY/); assert.match(migration, /input_hash text NOT NULL/);
  assert.match(migration, /result jsonb NOT NULL/); assert.match(migration, /BEFORE UPDATE OR DELETE/);
  assert.match(migration, /IF NOT EXISTS \(SELECT 1 FROM pg_trigger/);
  assert.match(migration, /VALUES\(18\) ON CONFLICT\(version\) DO NOTHING/);
  assert.equal((migration.match(/CREATE TABLE /g) || []).length, 1);
  assert.doesNotMatch(migration, /\b(?:ALTER TABLE|DROP|GRANT|REVOKE|TRUNCATE)\b/);
  assert.doesNotMatch(migration, /UPDATE mulch_(?:fee|customer_subscription_cycles|customer_subscriptions|shopper)|DELETE FROM/);
});

test('actual authenticated portal exposes safe resume but no future delivery editing or native acceptance', async () => withPortal(async f => {
  const session = await f.login();
  const pauseRoute = f.pub(`subscriptions/${f.scope.subscriptionId}/pause`);
  assert.equal((await f.request(pauseRoute, { body: { requestId: randomUUID(), confirmed: true }, session })).data.state, 'succeeded');
  const listed = await f.request(f.pub('subscriptions'), { session });
  assert.equal(listed.data.nativeVerified, false); assert.equal(listed.data.subscriptions[0].capabilities.resume, true);
  assert.equal(listed.data.subscriptions[0].capabilities.delivery, false);
  const result = await f.request(f.pub(`subscriptions/${f.scope.subscriptionId}/resume`), { body: { requestId: randomUUID(), confirmed: true }, session });
  assert.equal(result.status, 200); assert.equal(result.data.state, 'succeeded'); assert.equal(result.data.result.subscription.paused, false);
  assert.equal(f.subscription.state, 'active'); assert.equal(f.subscription.current_cycle, 0); assert.equal(f.cycles.length, 1);
}));

test('resume rejects future or pre-due paid capture evidence and duplicate paid cadence boundaries', async () => {
  for (const scenario of ['future-capture', 'pre-due-capture', 'duplicate-boundary']) {
    const f = paused(fixture()), anchor = anchored(f), due = anchor + 30 * DAY;
    f.subscription.current_cycle = 1;
    f.cycles.push({ ...clone(f.cycles[0]), id: randomUUID(), cycle_number: 1, checkout_id: randomUUID(),
      due_at: new Date(due).toISOString(), captured_at: new Date(scenario === 'future-capture' ? anchor + 96 * DAY
        : scenario === 'pre-due-capture' ? due - 1 : due + 1).toISOString() });
    if (scenario === 'duplicate-boundary') {
      f.subscription.current_cycle = 2;
      f.cycles.push({ ...clone(f.cycles[1]), id: randomUUID(), cycle_number: 2, checkout_id: randomUUID() });
    }
    assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume, false);
    await assert.rejects(() => f.adapter.resume(f.action('resume')), code('portal_action_unsupported'));
    assert.equal(writes(f).length, 0); assert.equal(f.receipts.size, 0);
  }
});

test('resume zero-row guarded update cannot receipt success or change paid cycles', async () => {
  const f = paused(fixture()), before = clone(f.subscription), cycles = clone(f.cycles), input = f.action('resume'); f.ignoreUpdate();
  await assert.rejects(() => f.adapter.resume(input), code('portal_unavailable'));
  assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before); assert.deepEqual(f.cycles, cycles);
  assert.equal(f.receipts.size, 0); assert.ok(f.log.some(e => e.sql === 'ROLLBACK'));
  assert.equal(await f.adapter.reconcileAction({ ...input, type: 'resume' }), null);
});

test('same action UUID cannot mutate another valid owned subscription under a different renewal lock', async () => {
  const f = fixture(), input = f.action('pause'); await f.adapter.pause(input);
  const second = clone(f.subscription); second.id = randomUUID(); second.initial_checkout_id = randomUUID();
  second.terms.initialCheckoutId = second.initial_checkout_id; second.terms_hash = digest(second.terms);
  second.state = 'active'; second.next_renewal_at = future(); f.subscriptions.set(second.id, second);
  const before = clone(second), secondInput = { ...input, subscriptionId: second.id };
  await assert.rejects(() => f.adapter.pause(secondInput), code('portal_idempotency_conflict'));
  assert.equal(await f.adapter.reconcileAction({ ...secondInput, type: 'pause' }), null);
  assert.deepEqual(f.subscriptions.get(second.id), before); assert.equal(writes(f).length, 1); assert.equal(f.receipts.size, 1);
  assert.ok(f.log.some(e => e.sql?.includes('pg_try_advisory_xact_lock') && e.params[0] === `mulch-customer-subscription:${second.id}`));
});

function trialFixture() {
  const f = fixture(), s = f.subscription;
  s.terms.trialDays = 7; s.terms.trialChargeMinor = '0'; s.terms.trialCreatesOrder = false; s.terms_hash = digest(s.terms); s.state = 'trialing';
  s.trial_ends_at = new Date(Date.parse(s.accepted_at) + 7 * 86400000).toISOString(); s.next_renewal_at = s.trial_ends_at;
  f.cycles.splice(0, f.cycles.length, { id: randomUUID(), subscription_id: s.id, cycle_number: 0, due_at: s.accepted_at,
    state: 'trial', checkout_id: null, payment_id: null, attempt_id: null, submission_started_at: null, reconcile_count:0 });
  return f;
}
test('trial portal reads, cancellation and pause never create a paid cycle or alter trial terms', async () => {
  for (const action of ['cancel', 'pause']) {
    const f = trialFixture(), before = immutable(f.subscription), cycles = clone(f.cycles);
    assert.equal((await f.adapter.getSubscription(f.scope)).status, 'trialing');
    const result = await f.adapter[action === 'cancel' ? 'cancelAtPeriodEnd' : 'pause'](f.action(action));
    assert.equal(result.subscription[action === 'cancel' ? 'cancelAtPeriodEnd' : 'paused'], true);
    assert.deepEqual(immutable(f.subscriptions.get(f.subscription.id)), before); assert.deepEqual(f.cycles, cycles);
  }
});
test('trial resume restores only the original unexpired trial end and immutable no-payment receipt', async () => {
  const f = trialFixture(), original = f.subscription.trial_ends_at, cycles = clone(f.cycles);
  await f.adapter.pause(f.action('pause')); assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume, true);
  const result = await f.adapter.resume(f.action('resume'));
  assert.equal(result.subscription.status, 'trialing'); assert.equal(result.subscription.paused, false);
  assert.equal(f.subscriptions.get(f.subscription.id).next_renewal_at, original); assert.deepEqual(f.cycles, cycles);
});
test('expired or money-bound trial receipts cannot restart a trial or generate catch-up charges', async () => {
  for (const change of ['expired','paid']) {
    const f = trialFixture(); await f.adapter.pause(f.action('pause'));
    if (change === 'expired') f.setNow(new Date(Date.parse(f.subscription.trial_ends_at) + 1).toISOString());
    else f.cycles[0].payment_id = 'pay_ForbiddenTrial';
    assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume, false);
    await assert.rejects(f.adapter.resume(f.action('resume')), code('portal_action_unsupported'));
  }
});

// D3/D4 regressions are encrypted, synthetic, direct-adapter tests only. They
// establish offline consistency, never native success or payment authorization.
function paidCycle(f, number, due, prices=f.subscription.terms) {
  const cycle = {id:randomUUID(),subscription_id:f.subscription.id,cycle_number:number,due_at:new Date(due).toISOString(),
    checkout_id:randomUUID(),attempt_id:randomUUID(),payment_id:`pay_IsolatedCycle${number}`,state:'paid',
    submission_started_at:new Date(due).toISOString(),captured_at:new Date(due+60000).toISOString(),capture_status:'succeeded',
    captured_gross_minor:prices.grossMinor,captured_tax_minor:prices.taxMinor,expected_fee_minor:'200',captured_fee_minor:'200',reconcile_count:0};
  f.cycles.push(cycle); f.subscription.current_cycle=number; f.prove(cycle,{prices}); return cycle;
}
function paidTrial(f, elapsedDays=95) {
  const accepted = Date.parse('2026-01-01T12:34:56.789Z'), end=accepted+7*DAY;
  f.subscription.accepted_at=new Date(accepted).toISOString(); f.subscription.trial_ends_at=new Date(end).toISOString();
  f.cycles[0].due_at=f.subscription.accepted_at; paused(f); f.setNow(new Date(end+elapsedDays*DAY).toISOString());
  return end;
}
function retainedCycle(f, due, number=1, {unchangedTotal=false}={}) {
  const s=f.subscription, prices={originalGoodsMinor:'9500',goodsMinor:'7600',discountMinor:'1900',shippingMinor:unchangedTotal?'2400':'500',
    priceMinor:unchangedTotal?'10000':'8100',taxMinor:unchangedTotal?'800':'648',grossMinor:unchangedTotal?'10800':'8748',taxMode:'exclusive'};
  const cycle=paidCycle(f,number,due), agreementId=randomUUID(), quoteId=randomUUID(), offerId=randomUUID(), publicationId=randomUUID(),intentId=randomUUID();
  cycle.captured_gross_minor=prices.grossMinor;cycle.captured_tax_minor=prices.taxMinor;
  const resourceConfig={retentionDiscountPercent:20}, consentHash='a'.repeat(64);
  const pricing={kind:'cancel-flow',offerId,offerVersion:2,publicationId,productId:s.terms.shopifyProductId,basisPoints:2000,
    retentionAgreementId:agreementId,retentionQuoteId:quoteId,retentionTermsHash:'f'.repeat(64),subscriptionId:s.id,cycleNumber:number,
    resourceConfig,originalGoodsMinor:prices.originalGoodsMinor,goodsMinor:prices.goodsMinor,discountMinor:prices.discountMinor};
  const proof=f.prove(cycle,{prices,offerPricing:pricing});
  const scope={store_id:s.store_id,owner_id:s.owner_id,account_id:s.account_id,shop_id:s.shop_id,shop_domain:s.shop_domain};
  const contract={subscriptionId:s.id,cycleNumber:number,subscriptionTermsHash:s.terms_hash,binding:scope,dueAt:cycle.due_at,
    offerId,offerVersion:2,publicationId,basisPoints:2000,discountPercent:20,resourceConfig,
    inputHash:digest({...proof.snapshot.input,requestId:null}),shipping:proof.snapshot.config.shipping,totals:prices};
  const termsHash=digest(contract); pricing.retentionTermsHash=termsHash;
  const final=f.prove(cycle,{prices,offerPricing:pricing,shipping:contract.shipping});
  const quote={id:quoteId,intent_id:intentId,publication_id:publicationId,offer_id:offerId,offer_version:2,...scope,
    subscription_id:s.id,cycle_number:number,subscription_terms_hash:s.terms_hash,terms_hash:termsHash,basis_points:2000,discount_percent:20,
    due_at:cycle.due_at,expires_at:new Date(due-60000).toISOString(),proof_ciphertext:f.vault.seal({contract},`mulch-retention-quote:${quoteId}`)};
  const agreement={id:agreementId,quote_id:quoteId,intent_id:intentId,store_id:s.store_id,owner_id:s.owner_id,subscription_id:s.id,
    cycle_number:number,terms_hash:termsHash,consent_hash:consentHash,accepted_at:new Date(due-120000).toISOString()};
  const acceptance={id:agreementId,kind:'retention',...scope,source_id:intentId,publication_id:publicationId,offer_id:offerId,offer_version:2,
    consent_hash:consentHash,submission_started_at:agreement.accepted_at,accepted_at:agreement.accepted_at};
  const consumption={agreement_id:agreementId,store_id:s.store_id,owner_id:s.owner_id,subscription_id:s.id,cycle_number:number,
    cycle_id:cycle.id,checkout_id:cycle.checkout_id,snapshot_config_hash:final.checkout.config_hash,consumed_at:cycle.due_at};
  f.retention.set(number,{consumption,agreement,quote,acceptance}); return {cycle,prices,contract,consumption,agreement,quote,acceptance,proof:final};
}
function deliveryCycle(f,due,{unchangedTotal=false,number=1,dateOnly=false}={}) {
  const s=f.subscription, prices={currency:'usd',goodsMinor:s.terms.goodsMinor,shippingMinor:dateOnly?'500':'600',
    priceMinor:dateOnly?'10000':'10100',taxMinor:dateOnly?'800':unchangedTotal?'700':'808',
    grossMinor:unchangedTotal||dateOnly?'10800':'10908',taxMode:s.terms.taxMode,addedBuyerFeeMinor:'0'};
  const cycle=paidCycle(f,number,due), deliveryId=randomUUID(),consumptionId=randomUUID(),proposalId=randomUUID(),actionId=randomUUID();
  cycle.captured_gross_minor=prices.grossMinor;cycle.captured_tax_minor=prices.taxMinor;
  const address={...f.originalInput.shippingAddress,...(!dateOnly ? {line1:'ISOLATED ACCEPTED NEW ADDRESS'}:{})};
  const payload={address,prices,...(!dateOnly ? {proposalId}:{})};
  const deliveryAt=new Date(due+7*DAY).toISOString(),deliveryVersion=4;
  const delivery={subscriptionId:s.id,cycleNumber:number,deliveryId,deliveryVersion,requestedDeliveryAt:deliveryAt};
  const proof=f.prove(cycle,{prices,shippingAddress:address,delivery});
  const scope={store_id:s.store_id,owner_id:s.owner_id,account_id:s.account_id,customer_subject:s.customer_subject};
  const cipher=f.vault.seal(payload,`mulch-customer-portal-delivery:${deliveryId}`);
  const consumption={id:consumptionId,...scope,subscription_id:s.id,cycle_id:cycle.id,cycle_number:number,delivery_id:deliveryId,
    delivery_version:deliveryVersion,delivery_at:deliveryAt,address_ciphertext:cipher,prices,created_at:cycle.due_at};
  const checkout_link={consumption_id:consumptionId,checkout_id:cycle.checkout_id,...scope,
    snapshot_hash:snapshotMac(f.key,'delivery-checkout',openOrderSnapshot(proof.checkout,f.key))};
  const delivery_order={consumption_id:consumptionId,checkout_id:cycle.checkout_id,...scope,shopify_order_id:proof.order.shopify_order_id,payload_hash:proof.order.payload_hash};
  f.deliveries.set(number,{consumption,checkout_link,delivery_order});
  if (dateOnly) return {cycle,prices,consumption,checkout_link,delivery_order,proof};
  const proposal={id:proposalId,...scope,subscription_id:s.id,delivery_id:deliveryId,expected_version:1,prices,input_hash:'b'.repeat(64),
    quote_hash:'c'.repeat(64),expires_at:new Date(due-60000).toISOString(),address_ciphertext:cipher};
  proposal.proposal_hash=digest({id:proposalId,inputHash:proposal.input_hash,prices,quoteHash:proposal.quote_hash,expiresAt:proposal.expires_at});
  proposal.quote_ciphertext=f.vault.seal({quote:{...prices,quoteHash:proposal.quote_hash,nativeQuoteVerified:true,chargePerformed:false},
    input:{...f.originalInput,shippingAddress:address},binding:f.binding},`mulch-customer-delivery-proposal:${proposalId}`);
  const acceptance={action_id:actionId,proposal_id:proposalId,...scope,subscription_id:s.id,delivery_id:deliveryId,expected_version:1,
    accepted_total_minor:prices.grossMinor,accepted_quote_hash:proposal.proposal_hash,created_at:new Date(due-120000).toISOString()};
  acceptance.input_hash=digest({verified:true,storeId:s.store_id,customerId:s.customer_subject,accountId:s.account_id,ownerId:s.owner_id,
    subscriptionId:s.id,deliveryId,actionId,proposalId,expectedVersion:1,accepted:true,onlyFuture:true,
    acceptedTotalMinor:acceptance.accepted_total_minor,acceptedQuoteHash:acceptance.accepted_quote_hash});
  const result={verified:true,storeId:s.store_id,accountId:s.account_id,customerId:s.customer_subject,actionId,
    delivery:{id:deliveryId,subscriptionId:s.id,version:2},acceptedPrices:prices,
    acceptance:{proposalId,acceptedTotalMinor:prices.grossMinor,acceptedQuoteHash:proposal.proposal_hash}};
  const receipt={action_id:actionId,...scope,subscription_id:s.id,delivery_id:deliveryId,input_hash:acceptance.input_hash,
    result_hash:digest(result),result_ciphertext:f.vault.seal(result,`mulch-customer-portal-delivery-receipt:${actionId}`),committed_at:acceptance.created_at};
  f.deliveryConsents.set(proposalId,{proposal,acceptance,receipt});
  return {cycle,prices,consumption,checkout_link,delivery_order,proposal,acceptance,receipt,proof};
}
const assertResumeOnly = async (f,expectedAt) => {
  const before=immutable(f.subscription), cycles=clone(f.cycles), checkouts=clone([...f.checkouts]),attempts=clone([...f.attempts]),orders=clone([...f.orders]);
  assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume,true);
  await f.adapter.resume(f.action('resume')); assert.equal(f.subscription.next_renewal_at,new Date(expectedAt).toISOString());
  assert.deepEqual(immutable(f.subscription),before);assert.deepEqual(f.cycles,cycles);assert.deepEqual([...f.checkouts],checkouts);
  assert.deepEqual([...f.attempts],attempts);assert.deepEqual([...f.orders],orders);assert.equal(writes(f).length,1);
  assert.equal(f.log.filter(e=>e.sql?.startsWith('INSERT')).length,1);
};
const assertResumeDenied = async f => {
  const before=clone(f.subscription),cycles=clone(f.cycles);
  assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.resume,false);
  await assert.rejects(()=>f.adapter.resume(f.action('resume')),code('portal_action_unsupported'));
  assert.deepEqual(f.subscriptions.get(f.subscription.id),before);assert.deepEqual(f.cycles,cycles);
  assert.equal(writes(f).length,0);assert.equal(f.receipts.size,0);
};

test('D3 paid post-trial first and later cycles resume on the original trial-end cadence, never late capture',async()=>{
  for (const later of [false,true]) {
    const f=trialFixture(), end=paidTrial(f);paidCycle(f,1,end);
    if(later)paidCycle(f,2,end+60*DAY);
    await assertResumeOnly(f,end+120*DAY);assert.equal(f.cycles[0].state,'trial');assert.equal(f.cycles[0].checkout_id,null);
  }
});
test('D3 forged or missing trial-zero and paid post-trial proof, expired unpaid trials and canceled histories refuse resume',async()=>{
  for(const mutate of [f=>f.cycles.shift(),f=>f.cycles[0].payment_id='pay_ForbiddenTrial',f=>f.cycles[0].reconcile_count=1,
    f=>f.cycles[0].due_at=new Date(Date.parse(f.subscription.accepted_at)+1).toISOString(),f=>f.cycles[1].state='unknown',
    f=>f.orders.delete(f.cycles[1].checkout_id),f=>f.attempts.get(f.cycles[1].attempt_id).payment_id='pay_Foreign',
    f=>f.subscription.canceled_at=f.subscription.accepted_at]) {
    const f=trialFixture(),end=paidTrial(f);paidCycle(f,1,end);mutate(f);await assertResumeDenied(f);
  }
  const f=paused(trialFixture());f.setNow(f.subscription.trial_ends_at);await assertResumeDenied(f);
});
test('D4 retained and restored histories resume immediately and after restoration, including paid post-trial',async()=>{
  for(const trial of [false,true]) for(const restored of [false,true]) for(const unchangedTotal of [false,true]) {
    const f=trial?trialFixture():paused(fixture()), anchor=trial?paidTrial(f):anchored(f),due=anchor+(trial?0:30*DAY);
    retainedCycle(f,due,1,{unchangedTotal});if(restored)paidCycle(f,2,anchor+60*DAY);
    await assertResumeOnly(f,anchor+120*DAY);
  }
});
test('D4 delivery-adjusted and restored histories require accepted immutable overlay even when total is unchanged',async()=>{
  for(const unchangedTotal of [false,true]) for(const restored of [false,true]) {
    const f=paused(fixture()),anchor=anchored(f);deliveryCycle(f,anchor+30*DAY,{unchangedTotal});
    if(restored)paidCycle(f,2,anchor+60*DAY);await assertResumeOnly(f,anchor+120*DAY);
  }
  const f=paused(fixture()),anchor=anchored(f);deliveryCycle(f,anchor+30*DAY,{dateOnly:true});await assertResumeOnly(f,anchor+120*DAY);
});
test('D4 every historical retained cycle requires exact consent, consumed checkout, original terms, collected fee and recorded order',async()=>{
  const mutations=[(f,r)=>r.consumption.checkout_id=randomUUID(),(f,r)=>r.consumption.snapshot_config_hash='0'.repeat(64),
    (f,r)=>r.agreement.consent_hash='0'.repeat(64),(f,r)=>r.quote.subscription_terms_hash='0'.repeat(64),
    (f,r)=>r.acceptance.account_id='biz_Foreign',(f,r)=>r.quote.proof_ciphertext='broken',
    (f,r)=>f.retention.get(1).consumption=null,
    (f,r)=>r.proof.attempt.actual_fee_minor='199',(f,r)=>r.proof.attempt.request_hash='0'.repeat(64),
    (f,r)=>r.proof.order.payment_id='pay_Foreign',(f,r)=>r.proof.order.payload_hash='0'.repeat(64),
    (f,r)=>f.orders.delete(r.cycle.checkout_id),(f,r)=>f.attempts.delete(r.cycle.attempt_id),
    (f,r)=>f.checkouts.delete(r.cycle.checkout_id),(f,r)=>f.retention.clear()];
  for(const mutate of mutations) {
    const f=paused(fixture()),anchor=anchored(f),r=retainedCycle(f,anchor+30*DAY);paidCycle(f,2,anchor+60*DAY);
    mutate(f,r);await assertResumeDenied(f);
  }
});
test('D4 delivery history rejects forged/missing acceptance, snapshot, consumption and order after restoration including unchanged totals',async()=>{
  for(const unchangedTotal of [false,true]) for(const mutate of [
    (f,d)=>f.deliveryConsents.clear(),(f,d)=>d.acceptance.accepted_total_minor='1',
    (f,d)=>d.acceptance.accepted_quote_hash='0'.repeat(64),(f,d)=>d.acceptance.input_hash='0'.repeat(64),
    (f,d)=>d.proposal.quote_ciphertext='broken',(f,d)=>d.receipt.result_hash='0'.repeat(64),
    (f,d)=>d.consumption.customer_subject='user_Foreign',(f,d)=>d.checkout_link.snapshot_hash='0'.repeat(64),
    (f,d)=>d.delivery_order.shopify_order_id='gid://shopify/Order/999',
    (f,d)=>f.deliveries.clear(),(f,d)=>d.proof.order.state='unknown']) {
    const f=paused(fixture()),anchor=anchored(f),d=deliveryCycle(f,anchor+30*DAY,{unchangedTotal});paidCycle(f,2,anchor+60*DAY);
    mutate(f,d);await assertResumeDenied(f);
  }
});
test('D4 baseline-looking and status-only histories cannot bypass original checkout, exact capture identity or accepted overlay proof',async()=>{
  for(const mutate of [f=>f.subscription.snapshot_ciphertext='broken',f=>f.checkouts.get(f.subscription.initial_checkout_id).config_hash='0'.repeat(64),
    f=>f.feeStore.account_id='biz_Foreign',f=>f.attempts.get(f.cycles[0].attempt_id).counted_at=null,
    f=>f.attempts.get(f.cycles[0].attempt_id).store_id=randomUUID(),f=>f.orders.get(f.cycles[0].checkout_id).attempt_id=randomUUID(),
    f=>f.orders.get(f.cycles[0].checkout_id).recorded_at=null]) {
    const f=paused(fixture());anchored(f);mutate(f);await assertResumeDenied(f);
  }
  const f=paused(fixture()),anchor=anchored(f),r=retainedCycle(f,anchor+30*DAY);
  f.prove(r.cycle);r.cycle.captured_gross_minor=f.subscription.terms.grossMinor;r.cycle.captured_tax_minor=f.subscription.terms.taxMinor;
  await assertResumeDenied(f);
});

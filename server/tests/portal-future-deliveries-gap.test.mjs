import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Vault } from '../../fee-service/src/vault.js';
import { createCustomerSubscriptionPortalAdapter } from '../src/customer-subscription-portal-adapter.js';
import { createCustomerFutureDeliveries } from '../src/customer-future-deliveries.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { fail } from '../src/security.js';

// Isolated SQL and synthetic Vault only. No live DB/provider/secrets are used.
const copy = value => structuredClone(value);
const canon = value => Array.isArray(value) ? value.map(canon) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canon(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
const future = offset => new Date(Date.now() + (offset || 1) * 86400000).toISOString();
const code = expected => error => error.code === expected;
function fixture() {
  const vault = new Vault('61'.repeat(32)), storeId = randomUUID(), ownerId = randomUUID(), subscriptionId = randomUUID();
  const row = { id: storeId, owner_id: ownerId, plan: 'premium', shop_domain: 'future-portal.myshopify.com' };
  const account = { store_id: storeId, owner_id: ownerId, state: 'bound', account_id: 'biz_SyntheticPortalDelivery',
    parent_account_id: MERCHANT_WHOP_PARENT, external_id: `mulch-store:${storeId}`, shop_domain: row.shop_domain, shop_id: 'gid://shopify/Shop/97' };
  const checkoutId = randomUUID(), terms = { storeId, initialCheckoutId: checkoutId, collectionMode: 'mulch-controlled-saved-method',
    cadence: 'monthly', billingPeriodDays: 30, maximumCycles: 120, noCatchupCharges: true, failedPaymentRetries: false,
    cancelFutureRenewals: true, pauseFutureRenewals: true, grossMinor: '10800', taxMinor: '800', shippingMinor: '500', priceMinor: '10000' };
  const subscription = { id: subscriptionId, store_id: storeId, owner_id: ownerId, customer_subject: 'user_SyntheticDeliveryBuyer',
    account_id: account.account_id, parent_account_id: MERCHANT_WHOP_PARENT, shop_domain: row.shop_domain, shop_id: account.shop_id,
    product_id: 'prod_SyntheticDeliveryProduct', member_id: 'mber_SyntheticDeliveryMember', setup_intent_id: 'sint_SyntheticDeliverySetup',
    payment_method_id: 'payt_SyntheticDeliveryMethod', initial_checkout_id: checkoutId, terms, terms_hash: digest(terms),
    provider: 'whop', environment: 'production', api_date: API_VERSION_DATE, current_cycle: 0, state: 'active',
    accepted_at: new Date().toISOString(), next_renewal_at: future(), canceled_at: null };
  const address = { name: 'SYNTHETIC_PRIVATE_NAME', line1: 'SYNTHETIC_PRIVATE_ADDRESS', city: 'Test city', postalCode: '00000', country: 'US' };
  const delivery = { id: randomUUID(), subscription_id: subscriptionId, cycle_number: 1, store_id: storeId, owner_id: ownerId,
    customer_subject: subscription.customer_subject, account_id: account.account_id, version: 1, state: 'scheduled', delivery_at: future(2),
    billed_at: null, order_reference: null };
  delivery.address_ciphertext = vault.seal({ address }, `mulch-customer-portal-delivery:${delivery.id}`);
  const receipts = new Map(), logs = [], cycles = [], f = { paid: true, schema: true, busy: false, ignoreWrite: false, ignoreReceipt: false, lostCommit: false };
  const models = { async storeRow(owner, id, client, lock) {
    logs.push({ model: true, lock }); if (f.onModel) f.onModel(lock);
    if (!f.paid || owner !== ownerId || id !== storeId) fail('not_found', 'Synthetic ownership expired.', 404);
    return copy(row);
  } };
  async function query(sql, params = [], client) {
    const q = sql.replace(/\s+/g, ' ').trim(); logs.push({ sql: q, params: copy(params), transaction: Boolean(client) });
    let rows = [];
    if (q === 'BEGIN') { client.snapshot = copy(delivery); client.receipts = copy([...receipts]); }
    else if (q.startsWith('SET LOCAL')) assert.ok(client.snapshot);
    else if (q.includes('pg_try_advisory_xact_lock')) { assert.deepEqual(params, [`mulch-customer-subscription:${subscriptionId}`]); rows = [{ locked: !f.busy }]; }
    else if (q === 'COMMIT') { client.snapshot = null; client.receipts = null; if (f.lostCommit) throw Error('Synthetic lost commit response'); }
    else if (q === 'ROLLBACK') { if (client.snapshot) { for (const key of Object.keys(delivery)) delete delivery[key]; Object.assign(delivery, client.snapshot); receipts.clear(); for (const [id, value] of client.receipts) receipts.set(id, value); } }
    else if (q.startsWith("SELECT to_regclass('mulch_customer_portal_deliveries')")) rows = [{ deliveries: f.schema ? 'deliveries' : null, receipts: f.schema ? 'receipts' : null, installed: f.schema }];
    else if (q.startsWith("SELECT to_regclass('mulch_customer_delivery_seeds')")) rows = [{ seeds: 'seeds', proposals: 'proposals', consumptions: 'consumptions', checkouts: 'checkouts', orders: 'orders', installed: f.schema }];
    else if (q.startsWith('SELECT id FROM mulch_customer_delivery_consumptions')) rows = [];
    else if (q.startsWith('SELECT * FROM mulch_merchant_whop_accounts')) rows = params[0] === storeId && params[1] === ownerId ? [account] : [];
    else if (q.startsWith('SELECT * FROM mulch_customer_subscriptions')) rows = params[0] === storeId && params[1] === subscription.customer_subject && params[2] === ownerId && params[3] === account.account_id && (!params[4] || params[4] === subscriptionId) ? [subscription] : [];
    else if (q.startsWith('SELECT d.*')) rows = params[0] === subscriptionId ? [{ ...delivery,
      cycle_state: cycles[0]?.state, checkout_id: cycles[0]?.checkout_id, submission_started_at: cycles[0]?.submission_started_at,
      payment_id: cycles[0]?.payment_id, attempt_id: cycles[0]?.attempt_id }] : [];
    else if (q.startsWith('SELECT * FROM mulch_customer_portal_deliveries')) {
      assert.match(q, /store_id=\$3 AND owner_id=\$4 AND customer_subject=\$5 AND account_id=\$6 FOR UPDATE$/);
      rows = params[0] === delivery.id && params[1] === subscriptionId && params[2] === storeId && params[3] === ownerId && params[4] === subscription.customer_subject && params[5] === account.account_id ? [delivery] : [];
    } else if (q.startsWith('SELECT * FROM mulch_customer_subscription_cycles')) { assert.match(q, /FOR UPDATE$/); rows = cycles; }
    else if (q === 'SELECT clock_timestamp() AS observed_at') rows = [{ observed_at: new Date().toISOString() }];
    else if (q.startsWith('UPDATE mulch_customer_portal_deliveries')) {
      assert.ok(client.snapshot); assert.equal(delivery.version, params[2]); assert.match(q, /billed_at IS NULL AND order_reference IS NULL/);
      if (!f.ignoreWrite) { delivery.delivery_at = params[1]; delivery.version++; rows = [delivery]; }
    } else if (q.startsWith('SELECT * FROM mulch_customer_portal_delivery_receipts')) rows = receipts.has(params[0]) ? [receipts.get(params[0])] : [];
    else if (q.startsWith('INSERT INTO mulch_customer_portal_delivery_receipts')) {
      assert.ok(client.snapshot); assert.match(q, /ON CONFLICT\(action_id\) DO NOTHING/);
      if (!f.ignoreReceipt && !receipts.has(params[0])) {
        const names = ['action_id','subscription_id','delivery_id','store_id','owner_id','account_id','customer_subject','input_hash','result_ciphertext','result_hash'];
        const value = { ...Object.fromEntries(names.map((name, index) => [name, params[index]])), committed_at: new Date().toISOString() };
        receipts.set(value.action_id, value); rows = [value];
      }
    } else assert.fail('Unexpected synthetic SQL: ' + q);
    return { rows: copy(rows), rowCount: rows.length };
  }
  const pool = { query(sql, params) { assert.match(sql.trim(), /^SELECT/); return query(sql, params); }, async connect() {
    const client = { query(sql, params) { return query(sql, params, client); }, release() { logs.push({ released: true }); } }; return client;
  } };
  const scope = { row: copy(row), storeId, customerId: subscription.customer_subject, accountId: account.account_id, subscriptionId };
  const engine = { ...createCustomerFutureDeliveries({ pool, models, deliveryVault: vault, executionHooksInstalled: true,
    shopperCheckout: { configured: true, quoteForSubscription() { assert.fail('Date-only unit tests never quote'); } } }) };
  const recreate = () => createCustomerSubscriptionPortalAdapter({ pool, models, deliveryVault: vault, futureDeliveryEngine: engine });
  const input = () => { const id = randomUUID(); return { ...scope, deliveryId: delivery.id, expectedVersion: delivery.version, deliveryAt: future(3), actionId: id, idempotencyKey: id, onlyFuture: true }; };
  return Object.assign(f, { adapter: recreate(), recreate, pool, models, scope, row, account, subscription, address, delivery, cycles, receipts, logs, input, vault, engine });
}
const mutations = f => f.logs.filter(entry => /^(UPDATE|INSERT)/.test(entry.sql || ''));

test('actual engine integration and encrypted receipt schema are required before exposing edits', async () => {
  const f = fixture(); assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.delivery, true);
  for (const unavailable of ['engine', 'schema']) {
    unavailable === 'engine' ? f.engine.configured = false : f.schema = false;
    assert.equal((await f.adapter.getSubscription(f.scope)).capabilities.delivery, false);
    assert.deepEqual(await f.adapter.listDeliveries(f.scope), []);
    await assert.rejects(f.adapter.updateFutureDelivery(f.input()), code('portal_action_unsupported'));
    f.engine.configured = true; f.schema = true;
  }
  assert.equal(mutations(f).length, 0); assert.equal(f.adapter.nativeVerified, false);
});

test('future delivery listing decrypts only bound customer data and never exposes provider identifiers/envelopes', async () => {
  const f = fixture(), [delivery] = await f.adapter.listDeliveries(f.scope);
  assert.equal(delivery.id, f.delivery.id); assert.equal(delivery.addressEditable, true); assert.equal(delivery.billed, false);
  assert.equal(delivery.address, undefined); assert.equal(delivery.addressSummary.country, f.address.country); assert.equal(delivery.deliveryAt, f.delivery.delivery_at);
  assert.doesNotMatch(JSON.stringify(delivery), /SYNTHETIC_PRIVATE|payt_|sint_|mber_|address_ciphertext|result_ciphertext/);
  await assert.rejects(f.adapter.listDeliveries({ ...f.scope, customerId: 'user_Foreign' }), code('not_found'));
  f.delivery.customer_subject = 'user_Foreign'; await assert.rejects(f.adapter.listDeliveries(f.scope), code('portal_unavailable'));
});

test('date mutation holds shared worker/customer/version locks and receipts encrypted results atomically', async () => {
  const f = fixture(), input = f.input(), original = copy(f.subscription), oldCipher = f.delivery.address_ciphertext;
  const result = await f.adapter.updateFutureDelivery(input);
  assert.equal(result.delivery.version, 2); assert.equal(result.delivery.deliveryAt, input.deliveryAt); assert.equal(result.actionId, input.actionId);
  assert.deepEqual(f.subscription, original); assert.equal(f.delivery.address_ciphertext, oldCipher); assert.deepEqual(f.cycles, []);
  assert.ok(f.logs.some(entry => entry.model && entry.lock)); assert.ok(f.logs.some(entry => entry.sql?.endsWith('FOR UPDATE')));
  assert.equal(mutations(f).length, 2);
  assert.ok(mutations(f).every(entry => entry.transaction));
  assert.doesNotMatch(JSON.stringify(f.receipts.get(input.actionId)), /SYNTHETIC_PRIVATE/);
  assert.doesNotMatch(JSON.stringify(mutations(f)), /SYNTHETIC_PRIVATE/);
  const commit = f.logs.findIndex(entry => entry.sql === 'COMMIT');
  assert.ok(f.logs.slice(commit + 1).some(entry => entry.sql?.includes('delivery_receipts') && !entry.transaction));
});

test('address change cannot be used to silently change tax/shipping or accepted totals', async () => {
  const f = fixture(), input = f.input(), before = copy(f.delivery);
  await assert.rejects(f.adapter.updateFutureDelivery({ ...input, address: { ...f.address, line1: 'Other address' } }), code('portal_delivery_pricing_required'));
  assert.deepEqual(f.delivery, before); assert.equal(mutations(f).length, 0);
  const result = await f.adapter.updateFutureDelivery({ ...input, address: copy(f.address) });
  assert.equal(result.delivery.address, undefined); assert.equal(result.delivery.addressSummary.country, f.address.country); assert.equal(f.subscription.terms.grossMinor, '10800');
});

test('billed, paid, checkout/order bound, nonfuture, terminal and previously submitted cycles are immutable', async () => {
  const cases = [f => { f.delivery.billed_at = future(); }, f => { f.delivery.state = 'billed'; }, f => { f.delivery.order_reference = 'immutable-order'; },
    f => { f.delivery.delivery_at = new Date(Date.now() - 1000).toISOString(); }, f => { f.subscription.current_cycle = 1; },
    f => { f.cycles.push({ state: 'planned', checkout_id: randomUUID() }); }, f => { f.cycles.push({ state: 'planned', submission_started_at: future() }); },
    ...['submitting', 'pending', 'unknown', 'paid', 'failed', 'review'].map(state => f => { f.cycles.push({ state }); })];
  for (const mutate of cases) {
    const f = fixture(); mutate(f); const before = copy(f.delivery);
    await assert.rejects(f.adapter.updateFutureDelivery(f.input()), code('portal_delivery_immutable'));
    assert.deepEqual(f.delivery, before); assert.equal(mutations(f).length, 0);
  }
  for (const state of ['canceling', 'canceled', 'failed', 'review']) {
    const f = fixture(); f.subscription.state = state;
    await assert.rejects(f.adapter.updateFutureDelivery(f.input()), code('portal_action_unsupported')); assert.equal(mutations(f).length, 0);
  }
});

test('busy, expired paid ownership and stale versions reject with no mutation', async () => {
  for (const [mutate, expected] of [[f => { f.busy = true; }, 'customer_subscription_busy'], [f => { f.onModel = lock => { if (lock) f.paid = false; }; }, 'not_found']]) {
    const f = fixture(); mutate(f); await assert.rejects(f.adapter.updateFutureDelivery(f.input()), code(expected)); assert.equal(mutations(f).length, 0);
  }
  const f = fixture(); await assert.rejects(f.adapter.updateFutureDelivery({ ...f.input(), expectedVersion: 2 }), code('portal_delivery_version_conflict')); assert.equal(mutations(f).length, 0);
});

test('zero-row mutation or receipt collision rolls back without a date change', async () => {
  for (const key of ['ignoreWrite', 'ignoreReceipt']) {
    const f = fixture(), before = copy(f.delivery); f[key] = true;
    await assert.rejects(f.adapter.updateFutureDelivery(f.input())); assert.deepEqual(f.delivery, before); assert.equal(f.receipts.size, 0);
    assert.ok(!f.logs.some(entry => entry.sql === 'COMMIT'));
  }
});

test('lost commit is read-only reconciled after restart and never repeated even after later delivery/state changes', async () => {
  const f = fixture(), input = f.input(); f.lostCommit = true;
  await assert.rejects(f.adapter.updateFutureDelivery(input)); assert.equal(f.delivery.version, 2); assert.equal(f.receipts.size, 1);
  f.lostCommit = false; const restarted = f.recreate(), count = mutations(f).length;
  const result = await restarted.reconcileAction({ ...f.scope, type: 'delivery', actionId: input.actionId, deliveryId: f.delivery.id });
  assert.equal(result.delivery.deliveryAt, input.deliveryAt);
  f.delivery.state = 'billed'; f.delivery.billed_at = future(); f.subscription.state = 'canceled'; f.subscription.canceled_at = future();
  assert.deepEqual(await restarted.updateFutureDelivery(input), result); assert.equal(mutations(f).length, count);
  assert.equal(await restarted.reconcileAction({ ...f.scope, type: 'delivery', actionId: randomUUID(), deliveryId: f.delivery.id }), null);
  await assert.rejects(restarted.updateFutureDelivery({ ...input, deliveryAt: future(4) }), code('portal_idempotency_conflict'));
});

test('receipt tampering and cross-customer identity never infer success or submit work', async () => {
  const f = fixture(), input = f.input(); await f.adapter.updateFutureDelivery(input);
  const saved = f.receipts.get(input.actionId), count = mutations(f).length;
  saved.result_hash = '0'.repeat(64);
  await assert.rejects(f.adapter.reconcileAction({ ...f.scope, type: 'delivery', actionId: input.actionId, deliveryId: f.delivery.id }), code('portal_unavailable'));
  assert.equal(await f.adapter.reconcileAction({ ...f.scope, customerId: 'user_Foreign', type: 'delivery', actionId: input.actionId, deliveryId: f.delivery.id }), null);
  assert.equal(mutations(f).length, count);
});

test('migration020 is additive and permanently guards encrypted receipts, dates, address and billed history', async () => {
  const sql = await readFile(new URL('../migrations/020_customer_portal_updates.sql', import.meta.url), 'utf8');
  assert.match(sql, /UNIQUE\(subscription_id,cycle_number\)/); assert.match(sql, /result_ciphertext text NOT NULL/);
  assert.match(sql, /address_ciphertext text NOT NULL/); assert.match(sql, /Delivery action receipts are immutable/);
  assert.match(sql, /pg_advisory_xact_lock\(hashtextextended\('mulch-customer-subscription:'/);
  assert.match(sql, /c\.checkout_id IS NOT NULL OR c\.submission_started_at IS NOT NULL/);
  assert.match(sql, /BEFORE INSERT OR UPDATE OR DELETE ON mulch_customer_portal_delivery_receipts/);
  assert.doesNotMatch(sql, /^\s*(ALTER|DROP|DELETE|TRUNCATE|GRANT|REVOKE)\b/im);
});

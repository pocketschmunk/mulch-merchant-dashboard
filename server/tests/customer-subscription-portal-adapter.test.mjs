import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createCustomerSubscriptionPortalAdapter } from '../src/customer-subscription-portal-adapter.js';
import { createCustomerPortal, CUSTOMER_PORTAL_POLICY } from '../src/customer-portal.js';
import { fail } from '../src/security.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { API_VERSION_DATE } from '../../fee-service/src/whop.js';

// All records are isolated fixtures. No pg client, credentials, migration runner,
// native provider, real database, browser or external network is used here.
const clone = value => structuredClone(value);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const future = () => new Date(Date.now() + 86400000).toISOString();
const code = expected => error => error.code === expected;

function fixture() {
  const storeId = randomUUID(), ownerId = randomUUID(), subscriptionId = randomUUID();
  const customerId = 'user_IsolatedPortalBuyer', accountId = 'biz_IsolatedPortalChild';
  const row = { id: storeId, owner_id: ownerId, shop_domain: 'isolated-portal.myshopify.com', plan: 'premium', consent: true };
  const account = { store_id: storeId, owner_id: ownerId, account_id: accountId, parent_account_id: MERCHANT_WHOP_PARENT,
    external_id: `mulch-store:${storeId}`, shop_domain: row.shop_domain, shop_id: 'gid://shopify/Shop/71', state: 'bound' };
  const initialCheckoutId = randomUUID();
  const terms = { version: 1, storeId, initialCheckoutId, title: 'Isolated controlled subscription',
    collectionMode: 'mulch-controlled-saved-method', billingPeriodDays: 30, cancelFutureRenewals: true, pauseFutureRenewals: true,
    priceMinor: '10000', grossMinor: '10800', taxMinor: '800', failedPaymentRetries: false };
  const subscription = { id: subscriptionId, store_id: storeId, owner_id: ownerId, customer_subject: customerId,
    account_id: accountId, parent_account_id: MERCHANT_WHOP_PARENT, shop_domain: row.shop_domain, shop_id: account.shop_id,
    product_id: 'prod_IsolatedPhysicalProduct', member_id: 'mber_IsolatedBuyer', setup_intent_id: 'sint_IsolatedSetup',
    payment_method_id: 'payt_IsolatedCard', provider: 'whop', environment: 'production', api_date: API_VERSION_DATE,
    initial_checkout_id: initialCheckoutId, terms, terms_hash: digest(terms), accepted_at: new Date().toISOString(),
    state: 'active', current_cycle: 0, next_renewal_at: future(), canceled_at: null, issue: null,
    snapshot_ciphertext: 'ISOLATED_IMMUTABLE_SNAPSHOT', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const subscriptions = new Map([[subscriptionId, subscription]]);
  const captured = new Date(Date.now() - 86400000).toISOString();
  const cycles = [{ id: randomUUID(), subscription_id: subscriptionId, cycle_number: 0, due_at: new Date(Date.now() - 2 * 86400000).toISOString(),
    checkout_id: initialCheckoutId, submission_started_at: captured, state: 'paid', payment_id: 'pay_IsolatedPaid', attempt_id: randomUUID(),
    captured_at: captured, reconcile_count: 0 }];
  const log = [], held = new Set();
  let paid = true, accounts = [account], ignoreUpdate = false, afterCommit = null, modelHook = null, connectionId = 0;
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
    if (q === 'BEGIN') { assert.ok(client); client.snapshot = clone([...subscriptions]); }
    else if (q.startsWith('SET LOCAL')) assert.ok(client?.snapshot);
    else if (q.includes('pg_try_advisory_xact_lock')) {
      assert.ok(client?.snapshot); const locked = !held.has(params[0]);
      if (locked) { held.add(params[0]); client.lockKey = params[0]; }
      rows = [{ locked }];
    } else if (q === 'COMMIT') {
      assert.ok(client?.snapshot); client.snapshot = null;
      if (client.lockKey) held.delete(client.lockKey);
      if (afterCommit) await afterCommit();
    } else if (q === 'ROLLBACK') {
      if (client.snapshot) { subscriptions.clear(); for (const [id, saved] of client.snapshot) subscriptions.set(id, saved); }
      client.snapshot = null; if (client.lockKey) held.delete(client.lockKey);
    } else if (q.startsWith('SELECT * FROM mulch_merchant_whop_accounts')) {
      rows = accounts.filter(a => a.store_id === params[0] && a.owner_id === params[1]);
    } else if (q.startsWith('SELECT * FROM mulch_customer_subscriptions')) {
      assert.match(q, /store_id=\$1 AND customer_subject=\$2 AND owner_id=\$3 AND account_id=\$4/);
      rows = [...subscriptions.values()].filter(s => s.store_id === params[0] && s.customer_subject === params[1]
        && s.owner_id === params[2] && s.account_id === params[3] && (!q.includes('AND id=$5') || s.id === params[4]));
    } else if (q.startsWith('SELECT c.*,a.counted_at AS captured_at')) {
      assert.match(q, /a.store_id=\$2::text AND a.payment_id=c.payment_id/);
      assert.match(q, /a.command_key='mulch-checkout-' \|\| c.checkout_id::text/);
      rows = cycles.filter(c => c.subscription_id === params[0] && c.cycle_number <= params[2]).sort((a, b) => b.cycle_number - a.cycle_number);
    } else if (q.startsWith('SELECT id FROM mulch_customer_subscription_cycles')) {
      rows = cycles.filter(c => c.subscription_id === params[0] && c.submission_started_at && ['submitting', 'pending', 'unknown'].includes(c.state)).slice(0, 1);
    } else if (q.startsWith('UPDATE mulch_customer_subscriptions')) {
      assert.ok(client?.snapshot && client.lockKey, 'Every write needs the transaction and shared worker lock');
      assert.match(q, /store_id=\$\d AND customer_subject=\$\d AND owner_id=\$\d AND account_id=\$\d/);
      assert.match(q, /AND canceled_at IS NULL/);
      assert.doesNotMatch(q.split(' WHERE ')[0], /current_cycle|issue=|terms|snapshot|payment|amount|price|tax/);
      const s = subscriptions.get(params[0]);
      if (!ignoreUpdate && s) {
        const cancel = q.includes('state=$2');
        const scope = cancel ? params.slice(2) : params.slice(1);
        if (s.store_id === scope[0] && s.customer_subject === scope[1] && s.owner_id === scope[2] && s.account_id === scope[3]
          && (cancel ? ['enrolled', 'active', 'paused'] : ['enrolled', 'active']).includes(s.state) && !s.canceled_at) {
          s.state = cancel ? params[1] : 'paused'; s.next_renewal_at = null; s.updated_at = new Date().toISOString();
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
  const adapter = createCustomerSubscriptionPortalAdapter({ pool, models, env: {} });
  const action = () => { const actionId = randomUUID(); return { ...scope, actionId, idempotencyKey: actionId, cancelAtPeriodEnd: true }; };
  return { adapter, pool, models, scope, row, account, subscription, subscriptions, cycles, log, held, action,
    setPaid(value) { paid = value; }, setAccounts(value) { accounts = value; }, ignoreUpdate(value = true) { ignoreUpdate = value; },
    onCommit(hook) { afterCommit = hook; }, onModel(hook) { modelHook = hook; } };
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
  assert.match(s.capabilityReasons.resume, /resume_not_implemented/); assert.match(s.capabilityReasons.delivery, /not_implemented.*billed_orders_immutable/);
  assert.doesNotMatch(JSON.stringify(s), /ISOLATED_IMMUTABLE_SNAPSHOT|payt_IsolatedCard|sint_IsolatedSetup|mber_IsolatedBuyer|prod_IsolatedPhysicalProduct/);
  assert.deepEqual(await f.adapter.getSubscription(f.scope), s); assert.deepEqual(await f.adapter.listDeliveries(f.scope), []);
  assert.equal(typeof f.adapter.resume, 'undefined'); assert.equal(typeof f.adapter.updateFutureDelivery, 'undefined');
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
test('cancel uses the worker advisory key, locks current authority and re-reads committed state', async () => {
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
  assert.equal(f.held.size, 0); assert.equal(writes(f).length, 1);
});
test('pause updates only the local schedule and leaves paid/current-cycle and cancellation markers immutable', async () => {
  const f = fixture(); const before = immutable(f.subscription), cycles = clone(f.cycles);
  const result = await f.adapter.pause(f.action()); assert.equal(result.subscription.paused, true); assert.equal(result.subscription.status, 'active');
  assert.equal(result.subscription.cancelAtPeriodEnd, false); assert.equal(f.subscription.canceled_at, null);
  assert.deepEqual(immutable(f.subscription), before); assert.deepEqual(f.cycles, cycles);
  assert.doesNotMatch(writes(f)[0].sql, /canceled_at=/);
  const count = writes(f).length; await f.adapter.pause(f.action()); assert.equal(writes(f).length, count);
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
  await assert.rejects(() => f.adapter.pause(f.action()), code('portal_action_unsupported'));
  assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before);
  await f.adapter.cancelAtPeriodEnd(f.action()); assert.equal(writes(f).length, 0);
  assert.deepEqual(f.subscriptions.get(f.scope.subscriptionId), before);
});
test('a cancellation marker prevents pause even if an inconsistent row still looks active', async () => {
  const f = fixture(); f.subscription.canceled_at = new Date().toISOString();
  const s = await f.adapter.getSubscription(f.scope); assert.equal(s.capabilities.pause, false); assert.equal(s.capabilityReasons.pause, 'cancellation_already_requested');
  await assert.rejects(() => f.adapter.pause(f.action()), code('portal_action_unsupported')); assert.equal(writes(f).length, 0);
});
test('terminal canceled/failed/review subscriptions are never updated, including timestamps', async () => {
  for (const state of ['canceled', 'failed', 'review']) for (const method of ['cancelAtPeriodEnd', 'pause']) {
    const f = fixture(); f.subscription.state = state; const before = clone(f.subscription);
    await assert.rejects(() => f.adapter[method](f.action()), code('portal_action_unsupported'));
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
    await assert.rejects(() => f.adapter.pause(f.action())); assert.equal(writes(f).length, 0); assert.equal(f.held.size, 0);
  }
});
test('explicit cancel flag and portal action identity are mandatory, without adapter-owned idempotency writes', async () => {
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
    await assert.rejects(() => f.adapter[method](f.action()), code('portal_action_unsupported')); assert.equal(writes(f).length, 0);
  }
});
test('a zero-row write, missing committed row or lost post-commit paid authority cannot claim verified success', async () => {
  for (const scenario of ['zero', 'missing', 'paid']) {
    const f = fixture();
    if (scenario === 'zero') f.ignoreUpdate();
    else f.onCommit(() => scenario === 'missing' ? f.subscriptions.clear() : f.setPaid(false));
    await assert.rejects(() => f.adapter.pause(f.action())); assert.equal(f.held.size, 0);
    assert.ok(f.log.some(entry => entry.sql === 'COMMIT'));
  }
});
test('reconcileAction is strictly unknown without an exact durable action marker, including lost commit response', async () => {
  const f = fixture(); f.onCommit(() => { throw Error('Isolated lost commit response'); });
  const input = f.action(); await assert.rejects(() => f.adapter.pause(input));
  assert.equal(f.subscriptions.get(f.scope.subscriptionId).state, 'paused');
  const before = f.log.length;
  for (const type of ['pause', 'cancel', 'resume', 'delivery']) assert.equal(await f.adapter.reconcileAction({ ...input, type }), null);
  const restarted = createCustomerSubscriptionPortalAdapter({ pool: f.pool, models: f.models });
  assert.equal(await restarted.reconcileAction({ ...input, type: 'pause' }), null); assert.equal(f.log.length, before);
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
async function withPortal(work) {
  const f = fixture(), repository = portalRepository(), origin = 'https://isolated-portal.example.test';
  const pool = { ...f.pool, async query(sql, params) {
    if (sql.startsWith('SELECT owner_id FROM mulch_app_stores')) return { rows: params[0] === f.scope.storeId ? [{ owner_id: f.row.owner_id }] : [] };
    return f.pool.query(sql, params);
  } };
  let portal;
  const restart = () => { portal = createCustomerPortal({ pool, models: f.models, env: { APP_ORIGIN: origin },
    subscriptionAdapter: createCustomerSubscriptionPortalAdapter({ pool, models: f.models }), repository }); };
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
test('portal keeps a lost-commit action unknown across restart instead of inferring it from paused status', async () => withPortal(async f => {
  const session = await f.login(); f.onCommit(() => { throw Error('Isolated ambiguous commit'); });
  const route = f.pub(`subscriptions/${f.scope.subscriptionId}/pause`), body = { requestId: randomUUID(), confirmed: true };
  const result = await f.request(route, { body, session }); assert.equal(result.status, 202); assert.equal(result.data.state, 'unknown');
  assert.equal(f.subscriptions.get(f.scope.subscriptionId).state, 'paused');
  f.restart(); const action = await f.request(f.pub(`actions/${result.data.id}`), { session });
  assert.equal(action.status, 200); assert.equal(action.data.state, 'unknown');
  assert.equal((await f.request(route, { body, session })).data.state, 'unknown'); assert.equal(writes(f).length, 1);
}));
test('source contains no schema writes, provider calls or alternate authorization/gate implementation', async () => {
  const source = await readFile(new URL('../src/customer-subscription-portal-adapter.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:fetch|createPayment|createCustomerSubscriptions|customerSubscriptionsSchemaReady|setInterval|CREATE TABLE|ALTER TABLE|GRANT|INSERT INTO|DELETE FROM)\s*\(/);
  assert.doesNotMatch(source, /WHOP_API_KEY|PAYLOAD_ENCRYPTION_KEY|LIVE_PAYMENT_ACTIVATION_APPROVED/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { Pool } from 'pg';
import { Vault } from '../../fee-service/src/vault.js';
import { API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { createCustomerSubscriptionPortalAdapter } from '../src/customer-subscription-portal-adapter.js';
import { createCustomerFutureDeliveries } from '../src/customer-future-deliveries.js';
import { CustomerPortalRepository } from '../src/customer-portal.js';

// This test creates its OWN disposable PG16 cluster and ignores every ambient DB
// URL. Only loopback networking and synthetic records are used. No provider calls.
const run = promisify(execFile), bin = '/usr/lib/postgresql/16/bin';
const canon = value => Array.isArray(value) ? value.map(canon) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canon(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
const future = () => new Date(Date.now() + 86400000).toISOString();
const check = value => error => error.code === value;

const available = existsSync(join(bin, 'initdb')) && existsSync(join(bin, 'pg_ctl')) && process.getuid?.() !== 0;
test('portal future-delivery migration and adapter work in their own isolated loopback PostgreSQL', { timeout: 120000,
  skip: !available && 'Disposable PG16 binaries/non-root user are required; no ambient DB fallback is permitted' }, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider/network request is allowed'));
  const directory = await mkdtemp(join(tmpdir(), 'mulch-portal-test-')), net = createServer();
  await new Promise(resolve => net.listen(0, '127.0.0.1', resolve)); const port = net.address().port;
  await new Promise(resolve => net.close(resolve)); let started = false, pool;
  try {
    await run(join(bin, 'initdb'), ['-D', directory, '-A', 'trust', '-U', 'portal_test_user', '--no-locale', '--encoding=UTF8']);
    await run(join(bin, 'pg_ctl'), ['-D', directory, '-l', join(directory, 'server.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${directory}`, '-w', 'start']); started = true;
    pool = new Pool({ host: '127.0.0.1', port, user: 'portal_test_user', database: 'postgres', max: 5, statement_timeout: 10000 });
    await pool.query(`CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY);
      CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY,owner_id uuid,shop_domain text);
      CREATE TABLE mulch_shopper_checkouts(id uuid PRIMARY KEY);
      CREATE TABLE mulch_fee_attempts(id uuid PRIMARY KEY,store_id text,payment_id text,command_key text,order_reference text,
        counted_at timestamptz,status text,gross_minor bigint,tax_minor bigint,fee_minor bigint,actual_fee_minor bigint);
      CREATE TABLE mulch_merchant_whop_accounts(store_id uuid,owner_id uuid,account_id text,parent_account_id text,
        external_id text,shop_domain text,shop_id text,state text);`);
    for (const file of ['009_customer_subscriptions', '010_customer_portal', '018_customer_subscription_portal_changes',
      '020_customer_portal_updates', '020_customer_portal_updates', '021_subscription_offer_extensions', '021_subscription_offer_extensions',
      '025_customer_delivery_execution'])
      await pool.query(await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8'));
    assert.equal((await pool.query('SELECT count(*)::integer AS n FROM mulch_schema_migrations WHERE version=20')).rows[0].n, 1);

    const vault = new Vault('83'.repeat(32)), ownerId = randomUUID(), storeId = randomUUID(), subscriptionId = randomUUID(), deliveryId = randomUUID(), checkoutId = randomUUID();
    const customerId = 'user_IsolatedPostgresPortal', accountId = 'biz_IsolatedPostgresPortal', shop = 'postgres-portal.myshopify.com';
    await pool.query('INSERT INTO mulch_users VALUES($1)', [ownerId]);
    await pool.query('INSERT INTO mulch_app_stores VALUES($1,$2,$3)', [storeId, ownerId, shop]);
    await pool.query('INSERT INTO mulch_shopper_checkouts VALUES($1)', [checkoutId]);
    await pool.query(`INSERT INTO mulch_merchant_whop_accounts VALUES($1,$2,$3,$4,$5,$6,'gid://shopify/Shop/43','bound')`,
      [storeId, ownerId, accountId, MERCHANT_WHOP_PARENT, 'mulch-store:' + storeId, shop]);
    const terms = { storeId, initialCheckoutId: checkoutId, collectionMode: 'mulch-controlled-saved-method', cadence: 'monthly', billingPeriodDays: 30,
      maximumCycles: 120, noCatchupCharges: true, failedPaymentRetries: false, cancelFutureRenewals: true, pauseFutureRenewals: true,
      grossMinor: '10800', taxMinor: '800', shippingMinor: '500', priceMinor: '10000' };
    await pool.query(`INSERT INTO mulch_customer_subscriptions(id,store_id,owner_id,request_id,request_hash,offer_id,offer_version,initial_checkout_id,
      provider,environment,api_date,parent_account_id,account_id,shop_id,shop_domain,product_id,customer_subject,member_id,setup_intent_id,
      payment_method_id,terms,terms_hash,snapshot_ciphertext,accepted_at,state,current_cycle,next_renewal_at)
      VALUES($1,$2,$3,$4,$5,$6,1,$7,'whop','production',$8,$9,$10,'gid://shopify/Shop/43',$11,'prod_IsolatedPgProduct',$12,
        'mber_IsolatedPgBuyer','sint_IsolatedPgSetup','payt_IsolatedPgCard',$13,$14,'synthetic-immutable-snapshot',clock_timestamp(),'active',0,$15)`,
      [subscriptionId, storeId, ownerId, randomUUID(), 'f'.repeat(64), randomUUID(), checkoutId, API_VERSION_DATE, MERCHANT_WHOP_PARENT,
        accountId, shop, customerId, JSON.stringify(terms), digest(terms), future()]);
    const address = { name: 'PG_PRIVATE_CUSTOMER', line1: 'PG_PRIVATE_ADDRESS', city: 'Test', postalCode: '00000', country: 'US' };
    const cipher = vault.seal({ address }, `mulch-customer-portal-delivery:${deliveryId}`);
    await pool.query(`INSERT INTO mulch_customer_portal_deliveries(id,subscription_id,cycle_number,store_id,owner_id,account_id,customer_subject,delivery_at,address_ciphertext)
      VALUES($1,$2,1,$3,$4,$5,$6,$7,$8)`, [deliveryId, subscriptionId, storeId, ownerId, accountId, customerId, future(), cipher]);
    const models = { async storeRow(owner, id, client = pool, lock = false) {
      const rows = (await client.query('SELECT * FROM mulch_app_stores WHERE owner_id=$1 AND id=$2' + (lock ? ' FOR SHARE' : ''), [owner, id])).rows;
      assert.equal(rows.length, 1); return { ...rows[0], plan: 'premium' };
    } };
    const row = await models.storeRow(ownerId, storeId), scope = { row, storeId, customerId, accountId, subscriptionId };
    const futureDeliveryEngine = createCustomerFutureDeliveries({ pool, models, deliveryVault: vault, executionHooksInstalled: true,
      shopperCheckout: { configured: true, quoteForSubscription() { assert.fail('Date-only adapter tests cannot request a quote'); } } });
    const adapter = createCustomerSubscriptionPortalAdapter({ pool, models, deliveryVault: vault, futureDeliveryEngine });
    const originalSubscription = (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [subscriptionId])).rows[0];
    const actionInput = async expectedVersion => {
      const id = randomUUID();
      await pool.query(`INSERT INTO mulch_portal_actions(id,store_id,customer_key,account_id,subscription_id,delivery_id,request_id,request_hash,type,expected_version,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'delivery',$9,'submitting')`, [id, storeId, customerId, accountId, subscriptionId, deliveryId, randomUUID(), 'f'.repeat(64), expectedVersion]);
      return { ...scope, deliveryId, actionId: id, idempotencyKey: id, expectedVersion, deliveryAt: future(), onlyFuture: true };
    };

    await t.test('real mutation and action result have encrypted immutable exact receipts', async () => {
      const input = await actionInput(1), result = await adapter.updateFutureDelivery(input);
      assert.equal(result.delivery.version, 2); assert.equal(result.delivery.addressSummary.country, address.country);
      assert.equal(result.delivery.address, undefined); assert.doesNotMatch(JSON.stringify(result), /PG_PRIVATE/);
      const receipt = (await pool.query('SELECT * FROM mulch_customer_portal_delivery_receipts WHERE action_id=$1', [input.actionId])).rows[0];
      assert.doesNotMatch(JSON.stringify(receipt), /PG_PRIVATE/);
      const repository = new CustomerPortalRepository(pool, vault); await repository.finish(input.actionId, 'succeeded', { delivery: result.delivery });
      const action = (await pool.query('SELECT * FROM mulch_portal_actions WHERE id=$1', [input.actionId])).rows[0];
      assert.doesNotMatch(JSON.stringify(action), /PG_PRIVATE/);
      assert.equal((await repository.getAction(storeId, customerId, input.actionId)).result.delivery.version, 2);
      await assert.rejects(pool.query('UPDATE mulch_customer_portal_delivery_receipts SET result_hash=$2 WHERE action_id=$1', [input.actionId, 'e'.repeat(64)]), check('23514'));
      await assert.rejects(pool.query('DELETE FROM mulch_customer_portal_delivery_receipts WHERE action_id=$1', [input.actionId]), check('23514'));
      assert.deepEqual(await adapter.updateFutureDelivery(input), result);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [subscriptionId])).rows[0], originalSubscription);
    });
    await t.test('address and identity changes are independently rejected by actual SQL trigger', async () => {
      await assert.rejects(pool.query('UPDATE mulch_customer_portal_deliveries SET address_ciphertext=$2 WHERE id=$1', [deliveryId,
        vault.seal({ address: { ...address, city: 'Other' } }, `mulch-customer-portal-delivery:${deliveryId}`)]), check('23514'));
      await assert.rejects(pool.query('UPDATE mulch_customer_portal_deliveries SET customer_subject=$2 WHERE id=$1', [deliveryId, 'user_Other']), check('23514'));
      await assert.rejects(pool.query('DELETE FROM mulch_customer_portal_deliveries WHERE id=$1', [deliveryId]), check('23514'));
    });
    await t.test('real worker session lock rejects customer changes without a mutation', async () => {
      const client = await pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', ['mulch-customer-subscription:' + subscriptionId]);
        const input = { ...scope, deliveryId, actionId: randomUUID(), idempotencyKey: randomUUID(), expectedVersion: 2, deliveryAt: future(), onlyFuture: true };
        input.idempotencyKey = input.actionId;
        await assert.rejects(adapter.updateFutureDelivery(input), check('customer_subscription_busy'));
      } finally { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', ['mulch-customer-subscription:' + subscriptionId]); client.release(); }
    });
    await t.test('SQL rejects stale versions and billed cycles; billed dates remain immutable', async () => {
      await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,checkout_id) VALUES($1,$2,1,$3,$4)`,
        [randomUUID(), subscriptionId, future(), checkoutId]);
      const input = { ...scope, deliveryId, expectedVersion: 2, actionId: randomUUID(), deliveryAt: future(), onlyFuture: true }; input.idempotencyKey = input.actionId;
      await assert.rejects(adapter.updateFutureDelivery(input), check('portal_delivery_immutable'));
      await assert.rejects(pool.query(`UPDATE mulch_customer_portal_deliveries SET delivery_at=delivery_at+interval '1 day',version=version+1 WHERE id=$1`, [deliveryId]), check('23514'));
      await pool.query(`UPDATE mulch_customer_portal_deliveries SET state='billed',billed_at=clock_timestamp(),order_reference='immutable-order' WHERE id=$1`, [deliveryId]);
      await assert.rejects(pool.query(`UPDATE mulch_customer_portal_deliveries SET delivery_at=delivery_at+interval '1 day' WHERE id=$1`, [deliveryId]), check('23514'));
      await assert.rejects(pool.query(`UPDATE mulch_customer_portal_deliveries SET billed_at=NULL WHERE id=$1`, [deliveryId]), check('23514'));
      assert.equal((await adapter.listDeliveries(scope))[0].billed, true);
    });
    await t.test('real trial receipts remain free and terminal; portal pause/resume preserves the original trial end', async () => {
      const id = randomUUID(), initialId = randomUUID(), accepted = new Date().toISOString();
      const end = new Date(Date.parse(accepted) + 7 * 86400000).toISOString();
      await pool.query('INSERT INTO mulch_shopper_checkouts VALUES($1)', [initialId]);
      const trialTerms = { ...terms, initialCheckoutId: initialId, trialDays: 7, trialChargeMinor: '0', trialCreatesOrder: false };
      const trial = { ...originalSubscription, id, initial_checkout_id: initialId, request_id: randomUUID(), request_hash: 'd'.repeat(64),
        setup_intent_id: 'sint_IsolatedPgTrialSetup',
        terms: trialTerms, terms_hash: digest(trialTerms), accepted_at: accepted, state: 'trialing', trial_ends_at: end, next_renewal_at: end };
      const keys = Object.keys(trial);
      await pool.query(`INSERT INTO mulch_customer_subscriptions(${keys.join(',')}) VALUES(${keys.map((_,i)=>'$'+(i+1)).join(',')})`, keys.map(k=>trial[k]));
      const cycleId = randomUUID();
      await pool.query("INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,state) VALUES($1,$2,0,$3,'trial')", [cycleId,id,accepted]);
      await assert.rejects(pool.query("UPDATE mulch_customer_subscription_cycles SET state='paid' WHERE id=$1",[cycleId]),check('23514'));
      await assert.rejects(pool.query("UPDATE mulch_customer_subscriptions SET trial_ends_at=trial_ends_at+interval '1 day' WHERE id=$1",[id]),check('23514'));
      const trialScope = { ...scope, subscriptionId: id };
      for (const type of ['pause','resume']) {
        const actionId = randomUUID();
        await pool.query(`INSERT INTO mulch_portal_actions(id,store_id,customer_key,account_id,subscription_id,request_id,request_hash,type,state)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'submitting')`, [actionId,storeId,customerId,accountId,id,randomUUID(),'c'.repeat(64),type]);
        const result = await adapter[type]({ ...trialScope,actionId,idempotencyKey:actionId });
        await new CustomerPortalRepository(pool, vault).finish(actionId, 'succeeded', { subscription: result.subscription });
        assert.equal(result.subscription.status,'trialing');assert.equal(result.subscription.paused,type==='pause');
      }
      const actual = (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[id])).rows[0];
      assert.equal(actual.trial_ends_at.toISOString(),end);assert.equal(actual.next_renewal_at.toISOString(),end);
      const receipt = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1',[cycleId])).rows[0];
      assert.equal(receipt.state,'trial');assert.equal(receipt.checkout_id,null);assert.equal(receipt.payment_id,null);assert.equal(receipt.attempt_id,null);
    });
  } finally {
    if (pool) await pool.end();
    if (started) await run(join(bin, 'pg_ctl'), ['-D', directory, '-m', 'immediate', '-w', 'stop']);
    await rm(directory, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { createCustomerSubscriptionPortalAdapter } from '../../server/src/customer-subscription-portal-adapter.js';
import { POLICY_VERSION } from '../../fee-service/src/policy.js';

const connectionString = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connectionString);
if (enabled) {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
    || !/test/.test(url.pathname) || !url.port || url.search) throw Error('Only an explicitly isolated loopback test database is allowed.');
}
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

// These are synthetic schema/transaction tests, never live grant or provider acceptance.
test('controlled portal resume and exact action receipts work in real disposable PostgreSQL', { skip: !enabled }, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider request is permitted'));
  const schema = 'portal_resume_' + randomBytes(8).toString('hex');
  const admin = new Pool({ connectionString, max: 1 });
  await admin.query('CREATE SCHEMA ' + schema);
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema + ',public', max: 5, statement_timeout: 10000 });
  const parent = 'biz_9mMz04b8KEJcd7';
  try {
    for (const file of ['000_auth', '001_entitlements']) await pool.query(await readFile(new URL('../../server/migrations/' + file + '.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../../fee-service/migrations/001_fee_ledger.sql', import.meta.url), 'utf8'));
    for (const file of ['002_app', '005_merchant_whop_onboarding', '006_shopper_checkout', '007_shopper_orders', '008_shopper_completion',
      '009_customer_subscriptions', '010_customer_portal', '018_customer_subscription_portal_changes', '021_subscription_offer_extensions']) {
      await pool.query(await readFile(new URL('../../server/migrations/' + file + '.sql', import.meta.url), 'utf8'));
    }
    await pool.query(await readFile(new URL('../../server/migrations/018_customer_subscription_portal_changes.sql', import.meta.url), 'utf8'));

    async function fixture() {
      const owner = randomUUID(), storeId = randomUUID(), checkout = randomUUID(), review = randomUUID(), attempt = randomUUID(), subscriptionId = randomUUID();
      const suffix = randomBytes(6).toString('hex'), accountId = 'biz_P' + suffix, product = 'prod_P' + suffix, payment = 'pay_P' + suffix;
      const customerId = 'user_P' + suffix, shop = 'portal-fixture-' + suffix + '.myshopify.com', hash = 'c'.repeat(64);
      await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,'Synthetic portal owner','email',clock_timestamp())", [owner, suffix + '@example.test']);
      await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Synthetic portal store',$3,'US')", [storeId, owner, shop]);
      await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,
        tax_code_id,tax_mode,allowed_variants,expires_at,approved_by,enabled)
        VALUES($1,$2,$3,$4,'gid://shopify/Shop/1',$5,$6,'ptc_Fixture','exclusive',ARRAY['gid://shopify/ProductVariant/1'],clock_timestamp()+interval '1 hour',$3,true)`,
        [review, storeId, owner, shop, accountId, product]);
      await pool.query(`INSERT INTO mulch_shopper_checkouts(id,store_id,owner_id,request_id,request_hash,capability_hash,capability_expires_at,
        provider,environment,parent_account_id,account_id,product_id,api_date,payload_version,shop_id,review_id,review_hash,binding_hash,
        cart_hash,config_hash,price_minor,gross_minor,tax_minor,tax_mode,summary,snapshot_ciphertext,engine_input_ciphertext,command_hash,expires_at)
        VALUES($1,$2,$3,$4,$5,$5,clock_timestamp()+interval '6 days','whop','production',$6,$7,$8,'2026-11-23-3',1,
          'gid://shopify/Shop/1',$9,$5,$5,$5,$5,10000,10800,800,'exclusive','{}','synthetic-snapshot','synthetic-command',$5,clock_timestamp()+interval '14 minutes')`,
        [checkout, storeId, owner, randomUUID(), hash, parent, accountId, product, review]);
      await pool.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id)
        VALUES($1,$2,$3,$4,'US',$5,$6)`, [storeId, owner, shop, suffix + '@example.test', accountId, product]);
      await pool.query(`INSERT INTO mulch_fee_attempts(id,store_id,command_key,request_hash,order_reference,policy_version,status,
        quote_id,first_submit_at,payment_id,gross_minor,tax_minor,fee_minor,basis_points,counted_at,actual_fee_minor)
        VALUES($1,$2,$3,$4,$5,$6,'succeeded','pq_Fixture',clock_timestamp()-interval '1 day',$7,10800,800,302,280,clock_timestamp()-interval '1 day',302)`,
        [attempt, storeId, 'mulch-checkout-' + checkout, hash, 'mulch-checkout:' + checkout, POLICY_VERSION, payment]);
      await pool.query(`INSERT INTO mulch_merchant_whop_accounts(store_id,owner_id,parent_account_id,external_id,email,country,store_country,
        shop_domain,shop_id,app_origin,account_id,state,create_request,idempotency_key)
        VALUES($1::uuid,$2,$3,'mulch-store:' || $1::uuid::text,$4,'US','US',$5,'gid://shopify/Shop/1','https://merchant.example.test',$6,'bound',
          jsonb_build_object('email',$4::text,'title','Mulch ' || left($1::uuid::text,8),'country','US','external_id','mulch-store:' || $1::uuid::text,
            'metadata',jsonb_build_object('mulch_store_id',$1::uuid::text),'send_customer_emails',false),'mulch-merchant-whop-v1:' || $1::uuid::text)`,
        [storeId, owner, parent, suffix + '@example.test', shop, accountId]);
      const terms = { version: 1, storeId, initialCheckoutId: checkout, title: 'Synthetic recurring goods', cadence: 'monthly', billingPeriodDays: 30,
        collectionMode: 'mulch-controlled-saved-method', cancelFutureRenewals: true, pauseFutureRenewals: true, noCatchupCharges: true,
        failedPaymentRetries: false, maximumCycles: 120, feePolicy: POLICY_VERSION, firstPayment: 'buyer-confirmed-one-time',
        currency: 'usd', goodsMinor: '10000', shippingMinor: '0', priceMinor: '10000', grossMinor: '10800', taxMinor: '800', taxMode: 'exclusive' };
      await pool.query(`INSERT INTO mulch_customer_subscriptions(id,store_id,owner_id,request_id,request_hash,offer_id,offer_version,initial_checkout_id,
        provider,environment,api_date,parent_account_id,account_id,shop_id,shop_domain,product_id,customer_subject,member_id,setup_intent_id,
        payment_method_id,terms,terms_hash,snapshot_ciphertext,accepted_at,state,current_cycle)
        VALUES($1,$2,$3,$4,$5,$6,1,$7,'whop','production','2026-11-23-3',$8,$9,'gid://shopify/Shop/1',$10,$11,$12,$13,$14,$15,$16,$17,
          'synthetic-subscription-snapshot',clock_timestamp()-interval '2 days','paused',0)`,
        [subscriptionId, storeId, owner, randomUUID(), hash, randomUUID(), checkout, parent, accountId, shop, product, customerId,
          'mber_P' + suffix, 'sint_P' + suffix, 'payt_P' + suffix, JSON.stringify(terms), digest(terms)]);
      await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,checkout_id,submission_started_at,payment_id,attempt_id,state)
        VALUES($1,$2,0,clock_timestamp()-interval '2 days',$3,clock_timestamp()-interval '2 days',$4,$5,'paid')`, [randomUUID(), subscriptionId, checkout, payment, attempt]);
      // Synthetic paid authority; SQL still rechecks the actual fixture owner/domain on every operation.
      const models = { async storeRow(ownerId, id, client = pool) {
        const row = (await client.query('SELECT * FROM mulch_app_stores WHERE id=$1 AND owner_id=$2', [id, ownerId])).rows[0];
        assert.ok(row); return { ...row, plan: 'premium' };
      } };
      const row = await models.storeRow(owner, storeId);
      const scope = { row, storeId, customerId, accountId, subscriptionId };
      return { scope, models, subscriptionId, attempt, checkout };
    }

    await t.test('resume restores only the proved future cadence boundary, and historical replay cannot undo cancellation', async () => {
      const f = await fixture(), adapter = createCustomerSubscriptionPortalAdapter({ pool, models: f.models });
      const beforeCycles = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE subscription_id=$1', [f.subscriptionId])).rows;
      const beforeFee = (await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1', [f.attempt])).rows;
      const actionId = randomUUID(), input = { ...f.scope, actionId, idempotencyKey: actionId };
      const resumed = await adapter.resume(input); assert.equal(resumed.subscription.paused, false);
      const actual = (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [f.subscriptionId])).rows[0];
      assert.equal(actual.state, 'active'); assert.ok(actual.next_renewal_at.getTime() > Date.now()); assert.equal(actual.current_cycle, 0);
      const reconciled = await adapter.reconcileAction({ ...f.scope, actionId, type: 'resume' });
      assert.equal(reconciled.actionId, actionId); assert.deepEqual(reconciled.subscription, resumed.subscription);
      const cancelId = randomUUID(); await adapter.cancelAtPeriodEnd({ ...f.scope, actionId: cancelId, idempotencyKey: cancelId, cancelAtPeriodEnd: true });
      await adapter.resume(input);
      assert.equal((await pool.query('SELECT state FROM mulch_customer_subscriptions WHERE id=$1', [f.subscriptionId])).rows[0].state, 'canceled');
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE subscription_id=$1', [f.subscriptionId])).rows, beforeCycles);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1', [f.attempt])).rows, beforeFee);
      assert.equal(await adapter.reconcileAction({ ...f.scope, actionId: randomUUID(), type: 'resume' }), null);
    });

    await t.test('a lost COMMIT response remains exactly reconcilable without a second resume mutation', async () => {
      const f = await fixture(); let lose = true;
      const wrapped = { query: pool.query.bind(pool), async connect() {
        const client = await pool.connect(); return { release: client.release.bind(client), async query(sql, values) {
          const result = await client.query(sql, values);
          if (String(sql).trim() === 'COMMIT' && lose) { lose = false; throw Error('SYNTHETIC_LOST_COMMIT_RESPONSE'); }
          return result;
        } };
      } };
      const adapter = createCustomerSubscriptionPortalAdapter({ pool: wrapped, models: f.models });
      const actionId = randomUUID();
      try { await adapter.resume({ ...f.scope, actionId, idempotencyKey: actionId }); } catch { /* The durable mutation may already have committed. */ }
      const result = await adapter.reconcileAction({ ...f.scope, actionId, type: 'resume' });
      assert.equal(result?.actionId, actionId); assert.equal(result.subscription.paused, false);
      assert.equal((await pool.query('SELECT state FROM mulch_customer_subscriptions WHERE id=$1', [f.subscriptionId])).rows[0].state, 'active');
      assert.equal(await adapter.reconcileAction({ ...f.scope, actionId, type: 'pause' }), null);
    });
  } finally {
    await pool.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();
  }
});

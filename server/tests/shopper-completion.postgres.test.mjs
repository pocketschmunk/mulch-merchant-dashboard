import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { createShopperCompletion } from '../src/shopper-completion.js';

const connection = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connection);
let database;
if (enabled) {
  database = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1'
    || !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search)
    throw new Error('Only an explicitly disposable loopback PostgreSQL fixture is permitted.');
}
const env = Object.freeze({ MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true', MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes',
  MULCH_TRANSACTION_FEES_ENABLED: 'yes', WHOP_ENVIRONMENT: 'production', LIVE_PAYMENT_ACTIVATION_APPROVED: 'true',
  TAX_INCLUSIVE_SANDBOX_VERIFIED: 'true', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'true', BUYER_FEES_DISABLED_VERIFIED: 'true',
  MULCH_SHOPPER_WHOP_WEBHOOK_SECRET: 'ws_completion_synthetic_only' });
const parent = 'biz_9mMz04b8KEJcd7';
const terminal = { paymentStatus: 'succeeded', orderState: 'recorded', retry: false };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const req = value => {
  const request = Readable.from([Buffer.from(JSON.stringify(value))]);
  request.method = 'POST'; request.headers = { 'content-type': 'application/json', 'webhook-id': value.id,
    'webhook-timestamp': String(Math.floor(Date.now() / 1000)), 'webhook-signature': 'v1,synthetic-injected-verifier' };
  return request;
};

test('completion queue: disposable PostgreSQL only and synthetic native notifications, no provider calls', { skip: !enabled }, async t => {
  const socketConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
    assert.equal(options.host, '127.0.0.1'); assert.equal(Number(options.port), Number(database.port), 'External sockets forbidden');
    return socketConnect.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('Native requests are forbidden'));
  const schema = `completion_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: connection, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: connection, options: `-c search_path=${schema},public`, max: 10 });
  const instances = [];
  async function module(processJob = async () => terminal, override = {}) {
    const c = createShopperCompletion({ pool, env, processJob, verifyWebhook: raw => JSON.parse(raw), ...override });
    instances.push(c); await c.stop(); return c; // Receipt is persisted without starting recovery until explicitly tested.
  }
  async function run(c) { c.start(); const count = await c.drain(); await c.stop(); return count; }
  const jobs = async event => (await pool.query('SELECT * FROM mulch_shopper_completion_jobs WHERE event_id=$1', [event.id])).rows;
  async function fixture({ unknown = false, status = 'pending' } = {}) {
    const owner = randomUUID(), store = randomUUID(), checkout = randomUUID(), review = randomUUID(), attempt = randomUUID();
    const suffix = randomBytes(8).toString('hex'), account = `biz_C${suffix}`, product = `prod_C${suffix}`, payment = `pay_C${suffix}`;
    const shop = `fixture-${suffix}.myshopify.com`, hash = 'c'.repeat(64);
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,'Fixture','email',clock_timestamp())", [owner, `fixture-${suffix}@example.test`]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Fixture',$3,'US')", [store, owner, shop]);
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,
      tax_code_id,tax_mode,allowed_variants,expires_at,approved_by,enabled)
      VALUES($1,$2,$3,$4,'gid://shopify/Shop/1',$5,$6,'ptc_Fixture','exclusive',ARRAY['gid://shopify/ProductVariant/1'],
        clock_timestamp()+interval '1 hour',$3,true)`, [review, store, owner, shop, account, product]);
    await pool.query(`INSERT INTO mulch_shopper_checkouts(id,store_id,owner_id,request_id,request_hash,capability_hash,capability_expires_at,
      provider,environment,parent_account_id,account_id,product_id,api_date,payload_version,shop_id,review_id,review_hash,binding_hash,
      cart_hash,config_hash,price_minor,gross_minor,tax_minor,tax_mode,summary,snapshot_ciphertext,engine_input_ciphertext,command_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$5,clock_timestamp()+interval '6 days','whop','production',$6,$7,$8,'2026-11-23-3',1,
      'gid://shopify/Shop/1',$9,$5,$5,$5,$5,10000,10800,800,'exclusive','{}','synthetic-encrypted-snapshot',
      'synthetic-encrypted-command',$5,clock_timestamp()+interval '14 minutes')`,
    [checkout, store, owner, randomUUID(), hash, parent, account, product, review]);
    await pool.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id)
      VALUES($1,$2,$3,$4,'US',$5,$6)`, [store, owner, shop, `fixture-${suffix}@example.test`, account, product]);
    await pool.query(`INSERT INTO mulch_fee_attempts(id,store_id,command_key,request_hash,order_reference,policy_version,status,
      quote_id,first_submit_at,payment_id,gross_minor,tax_minor,fee_minor,basis_points)
      VALUES($1,$2,$3,$4,$5,'fixture-policy',$6,'pq_Fixture',clock_timestamp(),$7,10800,800,302,280)`,
    [attempt, store, `mulch-checkout-${checkout}`, hash, `mulch-checkout:${checkout}`, unknown ? 'unknown' : status, unknown ? null : payment]);
    await pool.query(`INSERT INTO mulch_merchant_whop_accounts(store_id,owner_id,parent_account_id,external_id,email,country,store_country,
      shop_domain,shop_id,app_origin,account_id,state,create_request,idempotency_key)
      VALUES($1::uuid,$2,$3,'mulch-store:' || $1::uuid::text,$4,'US','US',$5,'gid://shopify/Shop/1','https://merchant.example.test',$6,'bound',
      jsonb_build_object('email',$4::text,'title','Mulch ' || left($1::uuid::text,8),'country','US','external_id','mulch-store:' || $1::uuid::text,
        'metadata',jsonb_build_object('mulch_store_id',$1::uuid::text),'send_customer_emails',false),'mulch-merchant-whop-v1:' || $1::uuid::text)`,
    [store, owner, parent, `fixture-${suffix}@example.test`, shop, account]);
    const event = { id: `msg_${suffix}`, type: 'payment.succeeded', api_version_date: '2026-11-23-3', account_id: account,
      data: { id: payment, metadata: { mulch_attempt_id: attempt, mulch_store_id: store } } };
    return { owner, store, checkout, review, attempt, account, product, payment, hash, event };
  }
  try {
    for (const file of ['000_auth', '001_entitlements'])
      await pool.query(await readFile(new URL(`../migrations/${file}.sql`, import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../../fee-service/migrations/001_fee_ledger.sql', import.meta.url), 'utf8'));
    for (const file of ['002_app', '005_merchant_whop_onboarding', '006_shopper_checkout', '007_shopper_orders', '008_shopper_completion'])
      await pool.query(await readFile(new URL(`../migrations/${file}.sql`, import.meta.url), 'utf8'));
    // An explicit second install is safe and neither writes the ledger nor calls a provider.
    await pool.query(await readFile(new URL('../migrations/008_shopper_completion.sql', import.meta.url), 'utf8'));

    await t.test('persisted minimal identity is committed before ACK and processor receives a frozen database projection', async () => {
      const f = await fixture(); let seen;
      const c = await module(async job => { seen = job; assert.ok(Object.isFrozen(job));
        assert.equal((await jobs(f.event)).length, 1); return terminal; });
      f.event.data.buyer = { email: 'DO_NOT_STORE@example.test', token: 'DO_NOT_STORE_TOKEN' };
      assert.deepEqual(await c.webhook(req(f.event)), { queued: true, duplicate: false });
      const row = (await jobs(f.event))[0]; assert.equal(row.state, 'pending'); assert.equal(row.attempts, 0);
      assert.equal(JSON.stringify(row).includes('DO_NOT_STORE'), false);
      assert.deepEqual(Object.keys(row).sort(), ['id','event_id','source','event_type','account_id','payment_id','checkout_id','attempt_id','store_id',
        'identity_hash','state','attempts','next_attempt_at','lease_until','lease_token','last_issue','created_at','updated_at','finished_at'].sort());
      assert.equal(await run(c), 1);
      assert.deepEqual(seen, { id: f.event.id, type: 'payment.succeeded', source: 'whop', accountId: f.account,
        paymentId: f.payment, checkoutId: f.checkout, attemptId: f.attempt, storeId: f.store, kind: 'succeeded' });
      assert.equal((await jobs(f.event))[0].state, 'completed');
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_shopper_orders')).rows[0].count, 0,
        'Queue module itself never produces an order');
    });

    await t.test('duplicate persists once and duplicate delivery wakes recovery even after interrupted startup', async () => {
      const f = await fixture(); let processed = 0;
      const c = await module(async () => { processed++; return terminal; });
      await c.webhook(req(f.event));
      assert.deepEqual(await c.webhook(req(f.event)), { queued: true, duplicate: true });
      assert.equal((await jobs(f.event)).length, 1);
      await c.stop();
      const restarted = createShopperCompletion({ pool, env, processJob: async () => { processed++; return terminal; }, verifyWebhook: JSON.parse });
      instances.push(restarted);
      assert.deepEqual(await restarted.webhook(req(f.event)), { queued: true, duplicate: true });
      await restarted.drain(); await restarted.stop(); assert.equal(processed, 1);
      assert.equal((await jobs(f.event))[0].state, 'completed');
      assert.deepEqual(await restarted.webhook(req(f.event)), { queued: true, duplicate: true });
    });

    await t.test('reusing a native event ID with a different type, account, payment or metadata conflicts safely', async () => {
      const f = await fixture(), c = await module(); await c.webhook(req(f.event));
      for (const event of [{ ...f.event, type: 'payment.failed' }, { ...f.event, account_id: 'biz_Other' },
        { ...f.event, type: 'membership.activated' },
        { ...f.event, data: { ...f.event.data, id: 'pay_Other' } },
        { ...f.event, data: { ...f.event.data, metadata: { ...f.event.data.metadata, mulch_attempt_id: randomUUID() } } }])
        await assert.rejects(c.webhook(req(event)), e => e.status === 409 && !e.message.includes('pay_Other'));
      assert.equal((await jobs(f.event)).length, 1); await run(c);
    });

    await t.test('cross-child, unrelated SaaS payment and unsupported billing events are ACK ignored without processing', async () => {
      const f = await fixture(), c = await module(() => assert.fail('Unrelated callback'));
      for (const event of [{ ...f.event, id: 'msg_CrossChild', account_id: 'biz_Foreign' },
        { ...f.event, id: 'msg_Billing', data: { id: 'pay_Billing' } },
        { ...f.event, id: 'msg_Membership', type: 'membership.activated' }]) {
        assert.deepEqual(await c.webhook(req(event)), { ignored: true }); assert.equal((await jobs(event)).length, 0);
      }
    });

    await t.test('known payment requires original command, request hash, totals, fee store and native child binding', async () => {
      for (const [table, clause] of [['mulch_fee_attempts', "request_hash='bad'"], ['mulch_fee_attempts', 'gross_minor=10801'],
        ['mulch_fee_attempts', 'tax_minor=801'], ['mulch_fee_attempts', "command_key='changed'"],
        ['mulch_fee_attempts', "order_reference='changed'"], ['mulch_fee_stores', "account_id='biz_Changed'"],
        ['mulch_fee_stores', "product_id='prod_Changed'"], ['mulch_merchant_whop_accounts', "state='blocked'"]]) {
        const f = await fixture(), c = await module();
        const key = table === 'mulch_fee_attempts' ? 'id' : table === 'mulch_fee_stores' ? 'id' : 'store_id';
        await pool.query(`UPDATE ${table} SET ${clause} WHERE ${key}=$1`, [table === 'mulch_fee_attempts' ? f.attempt : f.store]);
        await assert.rejects(c.webhook(req(f.event)), e => e.status === 409); assert.equal((await jobs(f.event)).length, 0);
      }
    });

    await t.test('unknown outcome recovery requires exact original attempt/store metadata and never mutates ledger on receipt', async () => {
      const f = await fixture({ unknown: true }), c = await module();
      assert.equal(await c.enqueueCheckout(f.checkout), false, 'Internal recovery requires a known original payment ID');
      const missing = { ...f.event, id: 'msg_UnknownNoMetadata', data: { id: f.payment } };
      assert.deepEqual(await c.webhook(req(missing)), { ignored: true });
      const wrong = { ...f.event, data: { ...f.event.data, metadata: { mulch_attempt_id: f.attempt, mulch_store_id: randomUUID() } } };
      await assert.rejects(c.webhook(req(wrong)), e => e.status === 409);
      assert.deepEqual(await c.webhook(req(f.event)), { queued: true, duplicate: false });
      assert.equal((await pool.query('SELECT payment_id FROM mulch_fee_attempts WHERE id=$1', [f.attempt])).rows[0].payment_id, null);
      await run(c);
      const prepared = await fixture({ unknown: true });
      await pool.query("UPDATE mulch_fee_attempts SET status='prepared',first_submit_at=NULL WHERE id=$1", [prepared.attempt]);
      assert.deepEqual(await c.webhook(req(prepared.event)), { ignored: true });
    });

    await t.test('transaction or queue insertion failure cannot be acknowledged and stores no raw error', async () => {
      const f = await fixture();
      for (const failAt of ['INSERT INTO mulch_shopper_completion_jobs', 'COMMIT']) {
        const wrapped = { query: pool.query.bind(pool), connect: async () => {
          const client = await pool.connect(); return { release: () => client.release(), query: (sql, values) => {
            if (sql.startsWith(failAt)) throw new Error('DO_NOT_STORE provider secret buyer@example.test');
            return client.query(sql, values);
          } };
        } };
        const c = await module(() => assert.fail('No processing on failed persistence'), { pool: wrapped });
        await assert.rejects(c.webhook(req(f.event)), e => e.status === 503 && !e.message.includes('DO_NOT_STORE'));
        assert.equal((await jobs(f.event)).length, 0);
      }
    });

    await t.test('internal reconciliation is explicitly sourced, deterministic and deduplicated for pending original payment', async () => {
      const f = await fixture(); let seen;
      const c = await module(async job => { seen = job; return terminal; });
      assert.equal(await c.enqueueCheckout(f.checkout), true); assert.equal(await c.enqueueCheckout(f.checkout), true);
      const internal = { id: `internal:${f.checkout}:${f.payment}` };
      assert.equal((await jobs(internal)).length, 1); assert.equal((await jobs(internal))[0].event_type, 'mulch.checkout.reconcile');
      await run(c); assert.equal(seen.source, 'internal'); assert.equal(seen.kind, undefined); assert.equal(seen.id, internal.id);
      const forged = { ...f.event, id: internal.id };
      await assert.rejects(c.webhook(req(forged)), e => e.status === 401);
    });

    await t.test('signed claimed success still retries pending, network failure is sanitized, then durable restart completes', async () => {
      const f = await fixture(); let attempt = 0;
      const c = await module(async () => {
        attempt++;
        if (attempt === 1) throw new Error('DO_NOT_STORE_TOKEN buyer@example.test');
        return { paymentStatus: 'pending', orderState: 'not_required', retry: true, issue: 'DO_NOT_STORE_TOKEN' };
      });
      await c.webhook(req(f.event)); await run(c);
      let row = (await jobs(f.event))[0]; assert.equal(row.state, 'pending'); assert.equal(row.last_issue, 'processor_unavailable');
      assert.equal(row.attempts, 1); assert.ok(row.next_attempt_at > row.updated_at); assert.equal(JSON.stringify(row).includes('DO_NOT_STORE'), false);
      await pool.query('UPDATE mulch_shopper_completion_jobs SET next_attempt_at=clock_timestamp() WHERE event_id=$1', [f.event.id]);
      await run(c); row = (await jobs(f.event))[0]; assert.equal(row.state, 'pending'); assert.equal(row.last_issue, 'reconciliation_pending');
      await pool.query('UPDATE mulch_shopper_completion_jobs SET next_attempt_at=clock_timestamp() WHERE event_id=$1', [f.event.id]);
      const restarted = await module(); await run(restarted);
      row = (await jobs(f.event))[0]; assert.equal(row.state, 'completed'); assert.equal(row.attempts, 3);
    });

    await t.test('SKIP LOCKED leases fence concurrent instances and stale completion cannot finish a replacement lease', async () => {
      const f = await fixture(), entered = deferred(), release = deferred(); let calls = 0;
      const a = await module(async () => { calls++; entered.resolve(); await release.promise; return terminal; });
      const b = await module(async () => { calls++; return { paymentStatus: 'pending', orderState: 'not_required', retry: true }; });
      await a.webhook(req(f.event)); a.start(); await entered.promise;
      const first = (await jobs(f.event))[0]; assert.equal(first.state, 'running');
      b.start(); assert.equal(await b.drain(), 0); assert.equal(calls, 1, 'Unexpired job cannot be claimed twice'); await b.stop();
      // Simulate the original process losing its lease after a restart/network partition.
      await pool.query("UPDATE mulch_shopper_completion_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE event_id=$1", [f.event.id]);
      b.start(); await b.drain(); await b.stop();
      const replacement = (await jobs(f.event))[0]; assert.equal(replacement.state, 'pending'); assert.equal(replacement.attempts, 2);
      release.resolve(); await a.drain(); await a.stop();
      assert.equal((await jobs(f.event))[0].state, 'pending', 'Stale worker cannot write completed over replacement lease');
      await pool.query('UPDATE mulch_shopper_completion_jobs SET next_attempt_at=clock_timestamp() WHERE event_id=$1', [f.event.id]);
      await run(await module()); assert.equal((await jobs(f.event))[0].state, 'completed');
    });

    await t.test('pending recovery has finite retries and expired final lease becomes permanent review', async () => {
      for (const state of ['pending', 'running']) {
        const f = await fixture(), c = await module(async () => ({ paymentStatus: 'pending', orderState: 'pending', retry: true }));
        await c.webhook(req(f.event));
        await pool.query(`UPDATE mulch_shopper_completion_jobs SET attempts=$2,state=$3,
          lease_until=CASE WHEN $3='running' THEN clock_timestamp()-interval '1 second' ELSE NULL END,
          lease_token=CASE WHEN $3='running' THEN $4::uuid ELSE NULL END WHERE event_id=$1`,
        [f.event.id, state === 'pending' ? 11 : 12, state, randomUUID()]);
        await run(c); const row = (await jobs(f.event))[0]; assert.equal(row.state, 'review'); assert.equal(row.last_issue, 'retry_exhausted');
        assert.equal(row.attempts, 12); assert.ok(row.finished_at); assert.equal(row.lease_until, null);
      }
    });

    await t.test('only verified paid+recorded or verified failure/no order completes; review cannot fabricate order success', async () => {
      for (const [result, expected] of [[{ paymentStatus: 'failed', orderState: 'not_required', retry: false }, 'completed'],
        [{ paymentStatus: 'review', orderState: 'recorded', retry: false, issue: 'refund_review' }, 'review'],
        [{ paymentStatus: 'succeeded', orderState: 'review', retry: false }, 'review'],
        [{ paymentStatus: 'failed', orderState: 'recorded', retry: false }, 'review'],
        [{ paymentStatus: 'succeeded', orderState: 'pending', retry: true }, 'pending']]) {
        const f = await fixture(), c = await module(async () => result); await c.webhook(req(f.event)); await run(c);
        assert.equal((await jobs(f.event))[0].state, expected);
        if (expected === 'pending') { // Retire this isolated fixture so later drain tests do not pick it up.
          await pool.query("UPDATE mulch_shopper_completion_jobs SET state='review',last_issue='reconciliation_review',finished_at=clock_timestamp() WHERE event_id=$1", [f.event.id]);
        }
      }
    });

    await t.test('drain uses a shared in-process busy promise and bounded five-job batches', async () => {
      let processed = 0;
      const c = await module(async () => { processed++; return terminal; });
      const saved = [];
      for (let i = 0; i < 7; i++) { const f = await fixture(); saved.push(f); await c.webhook(req(f.event)); }
      c.start(); const first = c.drain(); assert.equal(c.drain(), first);
      assert.equal(await first, 5); await c.stop(); assert.equal(processed, 5);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM mulch_shopper_completion_jobs WHERE state='pending'")).rows[0].n, 2);
      assert.equal(await run(c), 2); assert.equal(processed, 7);
      for (const f of saved) assert.equal((await jobs(f.event))[0].state, 'completed');
    });

    await t.test('identity projection and terminal queue outcome are immutable; migration absence fails closed', async () => {
      const f = await fixture(), c = await module(); await c.webhook(req(f.event)); await run(c);
      for (const change of ["event_type='payment.failed'", "identity_hash=repeat('a',64)", "state='pending',finished_at=NULL", 'attempts=0'])
        await assert.rejects(pool.query(`UPDATE mulch_shopper_completion_jobs SET ${change} WHERE event_id=$1`, [f.event.id]), e => e.code === '23514');
      await assert.rejects(pool.query('DELETE FROM mulch_shopper_completion_jobs WHERE event_id=$1', [f.event.id]), e => e.code === '23514');
      await pool.query('DELETE FROM mulch_schema_migrations WHERE version=8');
      try {
        assert.equal(await c.ready(), false); assert.equal(await c.enqueueCheckout(f.checkout), false);
        await assert.rejects(c.webhook(req(f.event)), e => e.status === 503);
      } finally { await pool.query('INSERT INTO mulch_schema_migrations(version) VALUES(8)'); }
    });
  } finally {
    await Promise.all(instances.map(c => c.stop()));
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});

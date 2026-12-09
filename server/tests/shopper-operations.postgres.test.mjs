import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { createShopperOperations } from '../src/shopper-operations.js';

// Parent runs ONLY through tools/test-isolated.sh. Never use DATABASE_URL or a
// remotely hosted DSN. Merely importing this file opens no connection.
const connection = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connection);
let database;
if (enabled) {
  database = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1'
    || !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search)
    throw new Error('Only an explicitly disposable loopback PostgreSQL fixture is permitted.');
}
const zeros = () => ({ feeReview: 0, feePending: 0, orderReview: 0, missingOrders: 0, completionReview: 0, stalledJobs: 0 });
const secret = 'DO_NOT_EXPOSE synthetic buyer@example.test pay_Secret biz_Secret';

test('shopper operations: real SELECTs on disposable PostgreSQL, no providers or operational writes', { skip: !enabled }, async t => {
  const socketConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
    assert.equal(options.host, '127.0.0.1'); assert.equal(Number(options.port), Number(database.port), 'External sockets forbidden');
    return socketConnect.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('Provider requests forbidden'));
  const schema = `operations_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: connection, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: connection, options: `-c search_path=${schema},public`, max: 3 });
  const now = Date.now(), clock = () => now, at = minutes => new Date(now + minutes * 60000).toISOString();
  let nativeOrder = 1000;
  const codes = [], queries = [];
  const readOnlyPool = { query: async config => {
    assert.equal(config.query_timeout, 3000); assert.match(config.text, /^(SELECT|WITH)\b/);
    assert.doesNotMatch(config.text, /\b(?:UPDATE|INSERT|DELETE|ALTER|CREATE|DROP|SET|BEGIN|COMMIT|ROLLBACK)\b/i);
    queries.push(config);
    try { return await pool.query(config); } catch (error) { codes.push(error.code); throw error; }
  }, connect: () => assert.fail('Operations must not use transactions') };
  const c = createShopperOperations({ pool: readOnlyPool, clock, logger: () => assert.fail('Status must not log') });
  async function status(f) {
    const found = await c.status({ id: f.store, owner_id: f.owner });
    assert.equal(found.available, true, `Real operations SELECT failed; SQL codes: ${codes.join(',')}`);
    assert.equal(found.checkedAt, at(0)); assert.equal(JSON.stringify(found).includes('DO_NOT_EXPOSE'), false);
    return found;
  }
  async function addCheckout(f) {
    const checkout = randomUUID(), hash = 'c'.repeat(64);
    await pool.query(`INSERT INTO mulch_shopper_checkouts(id,store_id,owner_id,request_id,request_hash,capability_hash,capability_expires_at,
      provider,environment,parent_account_id,account_id,product_id,api_date,payload_version,shop_id,review_id,review_hash,binding_hash,
      cart_hash,config_hash,price_minor,gross_minor,tax_minor,tax_mode,summary,snapshot_ciphertext,engine_input_ciphertext,command_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$5,clock_timestamp()+interval '6 days','whop','production','biz_9mMz04b8KEJcd7',$6,$7,'2026-11-23-3',1,
      'gid://shopify/Shop/1',$8,$5,$5,$5,$5,10000,10800,800,'exclusive',$9,$10,'synthetic-command',$5,clock_timestamp()+interval '14 minutes')`,
    [checkout, f.store, f.owner, randomUUID(), hash, f.account, f.product, f.review, JSON.stringify({ buyer: secret }), secret]);
    return checkout;
  }
  async function fixture(owner = randomUUID()) {
    const store = randomUUID(), review = randomUUID(), suffix = randomBytes(8).toString('hex');
    const account = `biz_O${suffix}`, product = `prod_O${suffix}`, shop = `fixture-${suffix}.myshopify.com`;
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,'Fixture','email',clock_timestamp()) ON CONFLICT(id) DO NOTHING",
      [owner, `fixture-${suffix}@example.test`]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Fixture',$3,'US')", [store, owner, shop]);
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,
      tax_code_id,tax_mode,allowed_variants,expires_at,approved_by,enabled)
      VALUES($1,$2,$3,$4,'gid://shopify/Shop/1',$5,$6,'ptc_Fixture','exclusive',ARRAY['gid://shopify/ProductVariant/1'],clock_timestamp()+interval '1 hour',$3,true)`,
    [review, store, owner, shop, account, product]);
    await pool.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id)
      VALUES($1,$2,$3,$4,'US',$5,$6)`, [store, owner, shop, `fixture-${suffix}@example.test`, account, product]);
    const f = { store, owner, review, account, product }; f.checkout = await addCheckout(f); return f;
  }
  async function attempt(f, { checkout = f.checkout, state = 'pending', countedMinutes = null, actual = null, issue = null, updatedMinutes = -1 } = {}) {
    const id = randomUUID(), payment = `pay_O${randomBytes(8).toString('hex')}`;
    await pool.query(`INSERT INTO mulch_fee_attempts(id,store_id,command_key,request_hash,order_reference,policy_version,status,
      first_submit_at,payment_id,gross_minor,tax_minor,fee_minor,actual_fee_minor,basis_points,issue,counted_at,created_at,updated_at)
      VALUES($1,$2,$3,repeat('c',64),$4,'fixture-policy',$5,$6,$7,10800,800,302,$8,280,$9,$10,$11,$12)`,
    [id, f.store, checkout ? `mulch-checkout-${checkout}` : `unrelated-${id}`, checkout ? `mulch-checkout:${checkout}` : `unrelated:${id}`,
      state, at(-30), payment, actual, issue, countedMinutes === null ? null : at(countedMinutes), at(-30), at(updatedMinutes)]);
    return { id, payment, checkout };
  }
  async function order(f, a, { state = 'pending', issue = null, owner = f.owner, boundAttempt = a.id } = {}) {
    const recorded = state === 'recorded', started = ['unknown', 'submitting'].includes(state);
    nativeOrder++;
    await pool.query(`INSERT INTO mulch_shopper_orders(checkout_id,attempt_id,payment_id,store_id,owner_id,shop_domain,shop_id,account_id,
      checkout_tag,payload_hash,state,issue,write_started_at,shopify_order_id,recorded_at,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,'gid://shopify/Shop/1',$7,'mulch-checkout-' || $1::uuid::text,repeat('c',64),$8,$9,$10,$11,$12,$13,$14)`,
    [a.checkout, boundAttempt, a.payment, f.store, owner,
      (await pool.query('SELECT shop_domain FROM mulch_app_stores WHERE id=$1', [f.store])).rows[0].shop_domain,
      f.account, state, issue, started ? at(-20) : null, recorded ? `gid://shopify/Order/${nativeOrder}` : null,
      recorded ? at(-19) : null, at(-20), at(-10)]);
  }
  async function job(f, a, { state = 'pending', dueMinutes = -10, updatedMinutes = -10, leaseMinutes = -1,
    issue = 'reconciliation_pending', store = f.store, checkout = a.checkout, boundAttempt = a.id } = {}) {
    const id = randomUUID();
    await pool.query(`INSERT INTO mulch_shopper_completion_jobs(id,event_id,source,event_type,account_id,payment_id,checkout_id,attempt_id,
      store_id,identity_hash,state,next_attempt_at,lease_until,lease_token,last_issue,created_at,updated_at,finished_at)
      VALUES($1,$2,'whop','payment.succeeded',$3,$4,$5,$6,$7,repeat('c',64),$8,$9,$10,$11,$12,$13,$14,$15)`,
    [id, `msg_O${randomBytes(8).toString('hex')}`, f.account, a.payment, checkout, boundAttempt, store, state, at(dueMinutes),
      state === 'running' ? at(leaseMinutes) : null, state === 'running' ? randomUUID() : null, issue, at(-30), at(updatedMinutes),
      ['review', 'completed'].includes(state) ? at(-1) : null]);
    return id;
  }
  async function snapshot() {
    const data = {};
    for (const [table, key] of [['mulch_fee_stores', 'id'], ['mulch_fee_attempts', 'id'], ['mulch_shopper_checkouts', 'id'],
      ['mulch_shopper_orders', 'checkout_id'], ['mulch_shopper_completion_jobs', 'id']]) {
      data[table] = (await pool.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY ${key}),'[]'::jsonb) AS data FROM ${table} t`)).rows[0].data;
    }
    return data;
  }
  try {
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql',
      '../migrations/002_app.sql', '../migrations/006_shopper_checkout.sql', '../migrations/007_shopper_orders.sql', '../migrations/008_shopper_completion.sql'])
      await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));

    await t.test('empty, absent and wrong-owner stores; schema absence never reports all-clear', async () => {
      const f = await fixture(); assert.deepEqual((await status(f)).counts, zeros());
      for (const bad of [{ id: randomUUID(), owner_id: f.owner }, { id: f.store, owner_id: randomUUID() }]) {
        const found = await c.status(bad); assert.equal(found.available, false); assert.match(found.message, /No all-clear/);
      }
      for (const version of [6, 7, 8]) {
        await pool.query('DELETE FROM mulch_schema_migrations WHERE version=$1', [version]);
        try { assert.equal((await c.status({ id: f.store, owner_id: f.owner })).available, false); }
        finally { await pool.query('INSERT INTO mulch_schema_migrations(version) VALUES($1)', [version]); }
      }
      for (const table of ['mulch_shopper_checkout_reviews', 'mulch_shopper_orders', 'mulch_shopper_completion_jobs']) {
        await pool.query(`ALTER TABLE ${table} RENAME TO held_operations_table`);
        try { assert.equal((await c.status({ id: f.store, owner_id: f.owner })).available, false); }
        finally { await pool.query(`ALTER TABLE held_operations_table RENAME TO ${table}`); }
      }
      assert.deepEqual((await status(f)).counts, zeros());
    });

    await t.test('capture-age threshold uses counted_at, actual NULL only; recorded-order evidence suppresses missing orders independently', async () => {
      const f = await fixture(), old = await attempt(f, { countedMinutes: -20, updatedMinutes: 0 });
      let found = await status(f); assert.deepEqual(found.counts, { ...zeros(), feePending: 1, missingOrders: 1 });
      assert.equal(found.incidents.every(item => item.observedAt === at(-20)), true);
      await order(f, old, { state: 'recorded' });
      found = await status(f); assert.deepEqual(found.counts, { ...zeros(), feePending: 1 });
      await pool.query('UPDATE mulch_fee_attempts SET actual_fee_minor=0 WHERE id=$1', [old.id]);
      assert.deepEqual((await status(f)).counts, zeros(), 'A real zero actual fee is not NULL/pending evidence');
      const recent = await addCheckout(f); await attempt(f, { checkout: recent, countedMinutes: -14, updatedMinutes: -30 });
      const boundary = await addCheckout(f); await attempt(f, { checkout: boundary, countedMinutes: -15 });
      const uncaptured = await addCheckout(f); await attempt(f, { checkout: uncaptured, updatedMinutes: -30 });
      assert.deepEqual((await status(f)).counts, zeros(), 'Recent/exact-boundary capture and uncaptured attempts are not overdue');
      const pendingOrder = await addCheckout(f), pending = await attempt(f, { checkout: pendingOrder, countedMinutes: -20, actual: 302 });
      await order(f, pending);
      assert.deepEqual((await status(f)).counts, { ...zeros(), missingOrders: 1 }, 'A pending order row is not a recorded order');
    });

    await t.test('fee review states/recognized holds and standalone store hold are counted without duplicate store hold', async () => {
      const f = await fixture(); await pool.query('UPDATE mulch_fee_stores SET fee_review_required=true WHERE id=$1', [f.store]);
      let found = await status(f); assert.deepEqual(found.counts, { ...zeros(), feeReview: 1 });
      assert.equal(found.incidents[0].id, f.store); assert.equal(found.incidents[0].checkoutId, null); assert.equal(found.incidents[0].attemptId, null);
      await attempt(f, { state: 'review', issue: secret });
      await attempt(f, { checkout: null, state: 'unknown', issue: 'manual_reconciliation_required' });
      await attempt(f, { checkout: null, state: 'failed', issue: 'provider_identity_mismatch' });
      found = await status(f); assert.deepEqual(found.counts, { ...zeros(), feeReview: 2 });
      assert.ok(found.incidents.some(item => item.issue === 'operator_review')); assert.ok(found.incidents.some(item => item.issue === 'manual_reconciliation_required'));
      assert.ok(found.incidents.every(item => item.id !== f.store));
    });

    await t.test('order review/unknown/blocked attention, terminal completion review, and actual stalled jobs exclude future retries/active leases', async () => {
      const f = await fixture();
      for (const state of ['review', 'unknown', 'blocked', 'pending']) {
        const checkout = state === 'review' ? f.checkout : await addCheckout(f), a = await attempt(f, { checkout });
        await order(f, a, { state, issue: state === 'pending' ? null : 'native_access_unavailable' });
      }
      const checkout = await addCheckout(f), a = await attempt(f, { checkout });
      await job(f, a, { state: 'review', issue: 'retry_exhausted' });
      await job(f, a, { state: 'completed' });
      await job(f, a, { state: 'pending' });
      await job(f, a, { state: 'running' });
      await job(f, a, { state: 'pending', dueMinutes: 10, updatedMinutes: -30 });
      await job(f, a, { state: 'pending', dueMinutes: -1, updatedMinutes: -30 });
      await job(f, a, { state: 'pending', dueMinutes: -30, updatedMinutes: -1 });
      await job(f, a, { state: 'running', leaseMinutes: 10, updatedMinutes: -30 });
      await job(f, a, { state: 'running', leaseMinutes: -1, updatedMinutes: -1 });
      const before = await snapshot(), found = await status(f);
      assert.deepEqual(found.counts, { ...zeros(), orderReview: 3, completionReview: 1, stalledJobs: 2 });
      assert.deepEqual(await snapshot(), before, 'Status cannot change leases, attempts, orders, ledger or gates');
      assert.ok(found.incidents.some(item => item.kind === 'completion_review' && item.issue === 'retry_exhausted' && item.observedAt === at(-1)));
    });

    await t.test('same-owner other store and other-owner records never affect scoped counts or leak foreign identities', async () => {
      const f = await fixture(), sameOwner = await fixture(f.owner), foreign = await fixture();
      for (const other of [sameOwner, foreign]) {
        const a = await attempt(other, { state: 'review', countedMinutes: -20 }); await order(other, a, { state: 'review', issue: 'capture_review' });
        await job(other, a, { state: 'review' });
      }
      assert.deepEqual((await status(f)).counts, zeros());
      const a = await attempt(f), foreignAttempt = (await attempt(foreign, { checkout: null })).id;
      await order(f, a, { state: 'review', issue: 'identity_mismatch', boundAttempt: foreignAttempt });
      await job(f, a, { state: 'review', issue: 'identity_mismatch', boundAttempt: foreignAttempt });
      const found = await status(f); assert.deepEqual(found.counts, { ...zeros(), orderReview: 1, completionReview: 1 });
      assert.ok(found.incidents.every(item => item.attemptId === null)); assert.equal(JSON.stringify(found).includes(foreignAttempt), false);
      await job(foreign, { ...a, payment: `pay_O${randomBytes(8).toString('hex')}` }, { state: 'review', store: foreign.store, checkout: f.checkout });
      assert.deepEqual((await status(f)).counts, found.counts, 'Cross-store queue binding cannot enter the owned view');
    });

    await t.test('real aggregate counts all review attempts while response and logs stay limited to fifty safe incidents', async () => {
      const f = await fixture();
      for (let index = 0; index < 61; index++) await attempt(f, { checkout: null, state: 'review', issue: index % 2 ? secret : 'provider_identity_mismatch' });
      const before = await snapshot(), found = await status(f);
      assert.deepEqual(found.counts, { ...zeros(), feeReview: 61 }); assert.equal(found.incidents.length, 50); assert.equal(found.truncated, true);
      assert.deepEqual(await snapshot(), before);
      for (const item of found.incidents) {
        assert.deepEqual(Object.keys(item).sort(), ['id', 'checkoutId', 'attemptId', 'kind', 'issue', 'observedAt'].sort());
        assert.equal(item.checkoutId, null); assert.match(item.issue, /^(operator_review|provider_identity_mismatch)$/);
      }
      assert.ok(queries.every(config => config.query_timeout === 3000)); assert.deepEqual(codes, []);
    });
  } finally {
    await c.stop(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});

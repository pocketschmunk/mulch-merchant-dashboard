import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { createPaymentAuthorization } from '../../fee-service/src/payment-authorization.js';
import { POLICY_VERSION } from '../../fee-service/src/policy.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

const connection = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connection);
let database;
if (enabled) {
  database = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1'
    || !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search)
    throw new Error('Only an explicitly disposable loopback PostgreSQL fixture is permitted.');
}
const reject = (promise, reason) => assert.rejects(promise, { code: `payment_authorization_${reason}` });

test('merchant payment authorization: isolated PG16, no native provider operations', { skip: !enabled }, async t => {
  const originalConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === 'object' && first !== null ? first : { port: first, host: args[1] };
    assert.equal(options.host, '127.0.0.1'); assert.equal(Number(options.port), Number(database.port));
    return originalConnect.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('Native transport forbidden'));
  const schema=`merchant_activation_${randomBytes(8).toString('hex')}`;
  const admin=new pg.Pool({connectionString:connection,max:1});await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: connection, options:`-c search_path=${schema}`, max: 12 });
  const auth = createPaymentAuthorization({ pool });
  const clock = async interval => (await pool.query(`SELECT clock_timestamp()+$1::interval AS time`, [interval])).rows[0].time.toISOString();
  const migrate = file => readFile(new URL(file, import.meta.url), 'utf8').then(sql => pool.query(sql));
  async function merchant({ shipping = false, reviewExpiry = '1 hour' } = {}) {
    const storeId = randomUUID(), ownerId = randomUUID(), reviewId = randomUUID();
    const shopDomain = `ordinary-${randomUUID()}.myshopify.com`, accountId = `biz_Ordinary${randomBytes(8).toString('hex')}`;
    const shopId = `gid://shopify/Shop/${BigInt('0x' + randomBytes(8).toString('hex')) + 1n}`;
    const productId = `prod_Ordinary${randomBytes(8).toString('hex')}`;
    const shippingResourceId = shipping ? randomUUID() : null, shippingVersion = shipping ? 1 : null;
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider) VALUES($1,$2,'Ordinary merchant','email')", [ownerId, `${ownerId}@example.test`]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Ordinary store',$3,'US')", [storeId, ownerId, shopDomain]);
    await pool.query(`INSERT INTO mulch_merchant_whop_accounts(store_id,owner_id,parent_account_id,external_id,email,country,store_country,
      shop_domain,shop_id,app_origin,account_id,state,create_request,idempotency_key) VALUES($1::uuid,$2::uuid,$3,'mulch-store:'||$1::text,$4,'US','US',
      $5,$6,'https://merchant.example.test',$7,'bound',jsonb_build_object('email',$4::text,'title','Mulch '||left($1::text,8),
      'country','US','external_id','mulch-store:'||$1::text,'metadata',jsonb_build_object('mulch_store_id',$1::text),'send_customer_emails',false),
      'mulch-merchant-whop-v1:'||$1::text)`, [storeId, ownerId, MERCHANT_WHOP_PARENT, `${ownerId}@example.test`, shopDomain, shopId, accountId]);
    if (shipping) await pool.query(`INSERT INTO mulch_app_resources(id,store_id,kind,title,config) VALUES($1,$2,'shipping','Shipping','{}')`, [shippingResourceId, storeId]);
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,tax_code_id,
      tax_mode,allowed_variants,shipping_resource_id,shipping_version,expires_at,approved_by,enabled)
      VALUES($1,$2,$3,$4,$5,$6,$7,'txcd_fixture','exclusive',ARRAY['gid://shopify/ProductVariant/1'],$8,$9,
      clock_timestamp()+$10::interval,$3,true)`, [reviewId, storeId, ownerId, shopDomain, shopId, accountId, productId, shippingResourceId, shippingVersion, reviewExpiry]);
    await pool.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country) VALUES($1,$2,$3,$4,'US')`, [storeId, ownerId, shopDomain, `${ownerId}@example.test`]);
    return { storeId, ownerId, shopId, shopDomain, parentAccountId: MERCHANT_WHOP_PARENT, accountId, productId, reviewId, shippingResourceId, shippingVersion };
  }
  async function approve(m, options = {}) {
    const { scopes = ['one_time'], ...limits } = options;
    return auth.approve({ ...m, operations: scopes, mode: 'verification', approvalReference: `explicit-owner-${randomUUID()}`,
      approvedBy: m.ownerId, expiresAt: await clock('30 minutes'), maxGrossMinor: '1000', maxPayments: 10, ...limits });
  }
  async function payment(m, grossMinor = '200', operation = 'one_time', attemptId = randomUUID()) {
    await pool.query(`INSERT INTO mulch_fee_attempts(id,store_id,command_key,request_hash,order_reference,policy_version,status,gross_minor)
      VALUES($1,$2,$3,$4,$3,$5,'prepared',$6) ON CONFLICT(id) DO NOTHING`,
    [attemptId, m.storeId, randomUUID(), randomBytes(32).toString('hex'), POLICY_VERSION, grossMinor]);
    return { ...m, attemptId, grossMinor, operation };
  }
  function intercepted(hook) {
    let commits = 0;
    return createPaymentAuthorization({ pool: { query: (...args) => pool.query(...args), connect: async () => {
      const client = await pool.connect();
      return { release: () => client.release(), query: async (...args) => {
        const result = await client.query(...args);
        if (args[0] === 'COMMIT') await hook(++commits);
        return result;
      } };
    } } });
  }
  try {
    assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^16\./);
    for (const file of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql',
      '../migrations/002_app.sql', '../migrations/005_merchant_whop_onboarding.sql', '../migrations/006_shopper_checkout.sql']) await migrate(file);
    await t.test('construction is inert; missing migration denies status, approval and callback', async () => {
      createPaymentAuthorization({ pool: { query: () => assert.fail('Constructor I/O'), connect: () => assert.fail('Constructor I/O') } });
      const m = await merchant(); assert.equal(await auth.schemaReady(), false);
      assert.equal((await auth.status(m.storeId)).disabledReason, 'schema_unavailable');
      await reject(approve(m), 'schema_unavailable');
      await reject(auth.assertAllowed({ storeId: m.storeId, operation: 'one_time' }), 'schema_unavailable');
      await reject(auth.withPayment(await payment(m), () => assert.fail('No callback')), 'schema_unavailable');
    });
    await migrate('../migrations/030_merchant_payment_authorizations.sql');
    await t.test('two unrelated ordinary merchants stay absent until each explicit exact approval', async () => {
      const a = await merchant(), b = await merchant(); assert.notEqual(a.ownerId, b.ownerId);
      await reject(auth.withPayment(await payment(a), () => assert.fail('Absent')), 'absent');
      const first = await approve(a); assert.equal(first.mode, 'verification'); assert.equal(first.current, true);
      assert.equal((await auth.status(b.storeId)).disabledReason, 'absent');
      await reject(approve(b, { accountId: a.accountId }), 'binding_changed');
      const second = await approve(b, { mode: 'live' }); assert.equal(second.current, true); assert.notEqual(first.grantId, second.grantId);
      await reject(auth.assertAllowed({ ...a, operation: 'one_time', mode: 'live' }), 'mode_not_approved');
      await reject(auth.withPayment({ ...await payment(a), accountId: b.accountId }, () => assert.fail('Cross store')), 'binding_changed');
      await reject(approve(a), 'existing_grant');
      assert.doesNotMatch(JSON.stringify([first, second]), /owner|account|shop|review|approval|@|biz_|prod_|secret/i);
    });
    await t.test('strict exact amounts, UUIDs, scopes, expiry, mode and PII-shaped unknown keys are rejected', async () => {
      const m = await merchant();
      for (const options of [{ maxGrossMinor: 200 }, { maxGrossMinor: '0200' }, { maxGrossMinor: '0' }, { maxGrossMinor: '9223372036854775808' },
        { maxPayments: '1' }, { maxPayments: 100001 }, { scopes: ['refund'] }, { scopes: ['one_time', 'one_time'] }, { mode: 'production' },
        { approvedBy: 'admin' }, { approvalReference: '' }, { approvalReference: 'x'.repeat(201) }, { expiresAt: '2026-02-30T12:00:00Z' },
        { shippingResourceId: randomUUID(), shippingVersion: null }, { card: { number: 'forbidden' } }]) await reject(approve(m, options), 'invalid_input');
      await approve(m);
      for (const grossMinor of [200, '2.00', '-1', '0', ' 200', '2e2'])
        await reject(auth.withPayment({ storeId: m.storeId, attemptId: randomUUID(), operation: 'one_time', grossMinor }, () => assert.fail('Invalid')), 'invalid_input');
      for (const operation of ['subscription', 'upsell', 'retention'])
        await reject(auth.withPayment(await payment(m, '200', operation), () => assert.fail('Scope')), 'operation_not_approved');
    });
    await t.test('quote checks never reserve; aggregate gross and count boundaries include failed/unknown callbacks', async () => {
      const m = await merchant(); await approve(m, { maxGrossMinor: '300', maxPayments: 2 });
      await auth.assertAllowed({ ...m, operation: 'one_time', grossMinor: '300' });
      assert.equal((await auth.status(m.storeId)).reservedPayments, 0);
      await reject(auth.withPayment(await payment(m), () => { throw new Error('PRIVATE provider outcome unknown'); }), 'unavailable');
      await reject(auth.assertAllowed({ storeId: m.storeId, operation: 'one_time', grossMinor: '101' }), 'budget_exhausted');
      await auth.withPayment(await payment(m, '100'), () => 'original receipt');
      const status = await auth.status(m.storeId); assert.equal(status.reservedGrossMinor, '300'); assert.equal(status.reservedPayments, 2);
      await reject(auth.withPayment(await payment(m, '1'), () => assert.fail('Exhausted')), 'budget_exhausted');
      const countOnly = await merchant(); await approve(countOnly, { maxPayments: 1 });
      await auth.withPayment(await payment(countOnly, '1'), () => null);
      await reject(auth.withPayment(await payment(countOnly, '1'), () => assert.fail('Count')), 'budget_exhausted');
    });
    await t.test('concurrent new attempts serialize at the shared gross/count cap', async () => {
      const m = await merchant(); await approve(m, { maxGrossMinor: '200', maxPayments: 1 });
      let calls = 0; const inputs = await Promise.all([payment(m), payment(m)]);
      const results = await Promise.allSettled(inputs.map(input => auth.withPayment(input, () => { calls++; })));
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1); assert.equal(calls, 1);
      assert.equal((await auth.status(m.storeId)).reservedPayments, 1);
    });
    await t.test('concurrent same-attempt and duplicate original commands reuse one permanent receipt at exhausted cap', async () => {
      const m = await merchant(); await approve(m, { maxGrossMinor: '200', maxPayments: 1 });
      const input = await payment(m), seen = new Map(), replay = [];
      const work = reservation => { assert.equal(reservation.attemptId, input.attemptId); replay.push(reservation.replayed);
        seen.set(reservation.attemptId, seen.get(reservation.attemptId) || randomUUID()); return seen.get(reservation.attemptId); };
      const results = await Promise.all([auth.withPayment(input, work), auth.withPayment(input, work)]);
      assert.equal(results[0], results[1]); assert.equal(await auth.withPayment(input, work), results[0]);
      assert.deepEqual(replay.sort(), [false, true, true]); assert.equal((await auth.status(m.storeId)).reservedPayments, 1);
      await reject(auth.withPayment({ ...input, grossMinor: '201' }, () => assert.fail('Amount')), 'attempt_conflict');
      await reject(auth.withPayment({ ...input, operation: 'subscription' }, () => assert.fail('Operation')), 'operation_not_approved');
      const foreign = await merchant(); await approve(foreign);
      await reject(auth.withPayment({ ...input, ...foreign }, () => assert.fail('Attempt cannot change stores')), 'attempt_conflict');
    });
    await t.test('callback holds grant and review locks; exact attempt rechecks and status remain nonlocking at the cap', async () => {
      const m = await merchant(), granted = await approve(m, { maxGrossMinor: '200', maxPayments: 1 }), input = await payment(m);
      await auth.withPayment(input, async () => {
        await assert.rejects(pool.query('SELECT id FROM mulch_merchant_payment_authorizations WHERE id=$1 FOR UPDATE NOWAIT', [granted.grantId]), { code: '55P03' });
        await assert.rejects(pool.query('SELECT id FROM mulch_shopper_checkout_reviews WHERE id=$1 FOR UPDATE NOWAIT', [m.reviewId]), { code: '55P03' });
        const allowed = await auth.assertAllowed(input); assert.equal(allowed.current, true); assert.equal(allowed.reservedPayments, 1);
        const status = await auth.status(m.storeId); assert.equal(status.schemaReady, true); assert.equal(status.reason, 'budget_exhausted');
      });
      await auth.revoke({ storeId: m.storeId, grantId: granted.grantId });
    });
    await t.test('retained payments require subscription scope and use one original receipt at the exact cap', async () => {
      const denied = await merchant(); await approve(denied, {scopes:['retention']});
      await reject(auth.withPayment(await payment(denied,'200','retention'),()=>assert.fail('Subscription scope missing')),'operation_not_approved');
      assert.equal((await auth.status(denied.storeId)).reservedPayments,0);
      const m=await merchant();await approve(m,{scopes:['subscription','retention'],maxGrossMinor:'200',maxPayments:1});
      const input=await payment(m,'200','retention');
      await auth.withPayment(input,async()=>{
        assert.equal((await auth.assertAllowed(input)).current,true);
        assert.equal((await auth.status(m.storeId)).reservedPayments,1);
      });
      await reject(auth.withPayment(await payment(m,'1','subscription'),()=>assert.fail('Shared cap exhausted')),'budget_exhausted');
    });
    await t.test('first reservation COMMIT acknowledged by database but lost to caller means zero callback; replay retains receipt', async () => {
      const m = await merchant(); await approve(m); const input = await payment(m); let calls = 0;
      const lost = intercepted(async count => { if (count === 1) throw new Error('PRIVATE lost COMMIT acknowledgement'); });
      await reject(lost.withPayment(input, () => calls++), 'unavailable'); assert.equal(calls, 0);
      assert.equal((await auth.status(m.storeId)).reservedGrossMinor, '200');
      await auth.withPayment(input, receipt => { assert.equal(receipt.replayed, true); calls++; }); assert.equal(calls, 1);
    });
    await t.test('callback unknown and second COMMIT loss cannot erase the first committed budget receipt', async () => {
      const m = await merchant(); await approve(m); const input = await payment(m); let calls = 0;
      const lost = intercepted(async count => { if (count === 2) throw new Error('PRIVATE second COMMIT lost'); });
      await reject(lost.withPayment(input, () => calls++), 'unavailable'); assert.equal(calls, 1);
      const status = await auth.status(m.storeId); assert.equal(status.reservedPayments, 1); assert.equal(status.reservedGrossMinor, '200');
    });
    await t.test('revocation between durable reservation and provider POST denies without releasing budget', async () => {
      const m = await merchant(), approved = await approve(m); const input = await payment(m);
      const revoked = intercepted(async count => { if (count === 1) await auth.revoke({ storeId: m.storeId, grantId: approved.grantId }); });
      await reject(revoked.withPayment(input, () => assert.fail('Revoked before POST')), 'revoked');
      assert.equal((await auth.status(m.storeId)).reservedPayments, 1);
      const next = await approve(m); assert.notEqual(next.grantId, approved.grantId);
      await reject(auth.withPayment(input, () => assert.fail('Old attempt cannot move grants')), 'attempt_conflict');
      assert.equal((await auth.status(m.storeId)).reservedPayments, 0);
    });
    await t.test('review revoked after reservation and a rebound review both deny before POST', async () => {
      const m = await merchant(); await approve(m); const input = await payment(m);
      const changed = intercepted(async count => { if (count === 1) await pool.query('UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE id=$1', [m.reviewId]); });
      await reject(changed.withPayment(input, () => assert.fail('Review revoked before POST')), 'review_not_current');
      assert.equal((await auth.status(m.storeId)).reservedPayments, 1);
      const n = await merchant(), approved = await approve(n);
      await pool.query('UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE id=$1', [n.reviewId]);
      const newReviewId = randomUUID();
      await pool.query(`INSERT INTO mulch_shopper_checkout_reviews SELECT $2,id_store,owner_id,shop_domain,shop_id,account_id,product_id,
        tax_code_id,tax_mode,allowed_variants,shipping_resource_id,shipping_version,expires_at,approved_by,true,clock_timestamp()
        FROM (SELECT *,store_id AS id_store FROM mulch_shopper_checkout_reviews WHERE id=$1) AS old`, [n.reviewId, newReviewId]);
      await reject(auth.withPayment({ ...await payment(n), reviewId: newReviewId }, () => assert.fail('Review cannot rebind')), 'review_not_current');
      assert.equal((await auth.status(n.storeId)).grantId, approved.grantId);
    });
    await t.test('real database expiry requires explicit revocation before a new approval', async () => {
      const m = await merchant(), granted = await approve(m, { expiresAt: await clock('1 second') });
      await pool.query('SELECT pg_sleep(1.1)'); assert.equal((await auth.status(m.storeId)).disabledReason, 'expired');
      await reject(auth.withPayment(await payment(m), () => assert.fail('Expired')), 'expired');
      await reject(approve(m), 'existing_grant'); await auth.revoke({ storeId: m.storeId, grantId: granted.grantId }); await approve(m);
    });
    await t.test('a review expiring before its grant denies payment without a reservation', async () => {
      const m = await merchant({ reviewExpiry: '1 second' }); await approve(m);
      await pool.query('SELECT pg_sleep(1.1)');
      await reject(auth.withPayment(await payment(m), () => assert.fail('Expired review')), 'review_not_current');
      assert.equal((await auth.status(m.storeId)).reservedPayments, 0);
    });
    await t.test('current review revocation, shipping version, changed owner/domain and blocked child fail closed', async () => {
      for (const change of ['review', 'shipping', 'owner', 'domain', 'account']) {
        const m = await merchant({ shipping: change === 'shipping' }); await approve(m);
        if (change === 'review') await pool.query('UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE id=$1', [m.reviewId]);
        if (change === 'shipping') await pool.query('UPDATE mulch_app_resources SET version=2 WHERE id=$1', [m.shippingResourceId]);
        if (change === 'owner') { const other = await merchant(); await pool.query('UPDATE mulch_app_stores SET owner_id=$2 WHERE id=$1', [m.storeId, other.ownerId]); }
        if (change === 'domain') await pool.query('UPDATE mulch_app_stores SET shop_domain=$2 WHERE id=$1', [m.storeId, `changed-${randomUUID()}.myshopify.com`]);
        if (change === 'account') await pool.query("UPDATE mulch_merchant_whop_accounts SET state='blocked' WHERE store_id=$1", [m.storeId]);
        await reject(auth.withPayment(await payment(m), () => assert.fail('Changed current binding')), change === 'review' ? 'review_not_current' : 'binding_changed');
        assert.equal((await auth.status(m.storeId)).current, false);
      }
    });
    await t.test('approval identity/limits/scopes and receipts cannot be edited/deleted or unrevoked', async () => {
      const m = await merchant(), granted = await approve(m), input = await payment(m); await auth.withPayment(input, () => null);
      for (const change of ["max_gross_minor=max_gross_minor+1", "max_payments=max_payments+1", "scopes=ARRAY['subscription']",
        "approval_reference='replacement'", "expires_at=expires_at+interval '1 second'", "product_id='prod_Replacement'"])
        await assert.rejects(pool.query(`UPDATE mulch_merchant_payment_authorizations SET ${change} WHERE id=$1`, [granted.grantId]), { code: '23514' });
      await assert.rejects(pool.query('DELETE FROM mulch_merchant_payment_authorizations WHERE id=$1', [granted.grantId]), { code: '23514' });
      await assert.rejects(pool.query('UPDATE mulch_merchant_payment_reservations SET gross_minor=1 WHERE attempt_id=$1', [input.attemptId]), { code: '23514' });
      await assert.rejects(pool.query('DELETE FROM mulch_merchant_payment_reservations WHERE attempt_id=$1', [input.attemptId]), { code: '23514' });
      await auth.revoke({ storeId: m.storeId, grantId: granted.grantId });
      await assert.rejects(pool.query('UPDATE mulch_merchant_payment_authorizations SET revoked_at=NULL WHERE id=$1', [granted.grantId]), { code: '23514' });
      const safe = await auth.status(m.storeId); assert.equal(safe.disabledReason, 'revoked'); assert.equal(safe.reservedGrossMinor, '200');
    });
    await t.test('missing marker, table, column, immutable trigger or unique index denies all callbacks', async () => {
      const m = await merchant(); await approve(m); const input = await payment(m);
      for (const [remove, restore] of [["DELETE FROM mulch_schema_migrations WHERE version=30", 'INSERT INTO mulch_schema_migrations(version) VALUES(30)'],
        ['ALTER TABLE mulch_merchant_payment_reservations RENAME TO fixture_missing_receipts', 'ALTER TABLE fixture_missing_receipts RENAME TO mulch_merchant_payment_reservations'],
        ['ALTER TABLE mulch_merchant_payment_authorizations RENAME COLUMN mode TO fixture_missing_mode', 'ALTER TABLE mulch_merchant_payment_authorizations RENAME COLUMN fixture_missing_mode TO mode'],
        ['ALTER TABLE mulch_merchant_payment_reservations DISABLE TRIGGER mulch_payment_reservation_immutable', 'ALTER TABLE mulch_merchant_payment_reservations ENABLE TRIGGER mulch_payment_reservation_immutable'],
        ['DROP INDEX mulch_payment_authorization_one_current', 'CREATE UNIQUE INDEX mulch_payment_authorization_one_current ON mulch_merchant_payment_authorizations(store_id) WHERE revoked_at IS NULL']]) {
        await pool.query(remove);
        try { assert.equal(await auth.schemaReady(), false); await reject(auth.withPayment(input, () => assert.fail('Damaged schema')), 'schema_unavailable'); }
        finally { await pool.query(restore); }
      }
      assert.equal((await auth.status(m.storeId)).reservedPayments, 0);
    });
  } finally { await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end(); }
});

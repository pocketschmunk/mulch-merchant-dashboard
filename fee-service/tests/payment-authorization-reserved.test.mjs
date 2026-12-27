import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { createPaymentAuthorization } from '../src/payment-authorization.js';

const connection = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connection);
let database;
if (enabled) {
  database = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1'
    || !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search)
    throw new Error('Only an explicitly disposable loopback PostgreSQL fixture is permitted.');
}
const denied = promise => assert.rejects(promise, error => /^payment_authorization_/.test(error.code || ''));
const parentAccountId = 'biz_9mMz04b8KEJcd7';

// Independent fixture: importing another .test.mjs would register its suites twice.
test('assertReserved validates required original identity before any I/O', async () => {
  const policy = createPaymentAuthorization({ pool: {
    query: () => assert.fail('Invalid input must not read or write'),
    connect: () => assert.fail('Original-proof API must not open a financial transaction')
  } });
  assert.equal(typeof policy.assertReserved, 'function');
  const valid = { storeId: randomUUID(), attemptId: randomUUID(), grossMinor: '200' };
  for (const input of [undefined, null, [], 'payment', {},
    ...['storeId', 'attemptId', 'grossMinor'].map(key => {
      const value = { ...valid }; delete value[key]; return value;
    }),
    { ...valid, storeId: 'foreign-store' }, { ...valid, attemptId: 'pay_Foreign' },
    ...[200, '0200', '2.00', '2e2', '-1', '0', ' 200', '9223372036854775808'].map(grossMinor => ({ ...valid, grossMinor })),
    { ...valid, operation: 'refund' }, { ...valid, ownerId: 'owner' },
    { ...valid, shopId: 'gid://shopify/Order/1' }, { ...valid, shopDomain: 'foreign.example.test' },
    { ...valid, accountId: 'merchant' }, { ...valid, parentAccountId: 'merchant' },
    { ...valid, productId: 'product' }, { ...valid, reviewId: 'review' },
    { ...valid, shippingResourceId: 'shipping' }, { ...valid, shippingVersion: 0 },
    { ...valid, card: { number: 'forbidden' } }, { ...valid, callback: () => assert.fail('No callback') },
    Object.assign(Object.create({ inherited: true }), valid)])
    await assert.rejects(policy.assertReserved(input), { code: 'payment_authorization_invalid_input' });
});

test('original reservation proof: isolated PG16, read-only completion is not a new charge', { skip: !enabled }, async t => {
  const socketConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === 'object' && first !== null ? first : { port: first, host: args[1] };
    assert.equal(options.host, '127.0.0.1'); assert.equal(Number(options.port), Number(database.port));
    return socketConnect.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider transport is permitted'));
  const schema = `reserved_completion_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: connection, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: connection, options: `-c search_path=${schema}`, max: 4 });
  const policy = createPaymentAuthorization({ pool });
  const migrate = file => readFile(new URL(file, import.meta.url), 'utf8').then(sql => pool.query(sql));
  const clock = async interval => (await pool.query('SELECT clock_timestamp()+$1::interval AS time', [interval])).rows[0].time.toISOString();
  async function merchant() {
    const storeId = randomUUID(), ownerId = randomUUID(), reviewId = randomUUID(), shippingResourceId = randomUUID();
    const suffix = randomBytes(8).toString('hex'), shopDomain = `reserved-${suffix}.myshopify.com`;
    const accountId = `biz_Reserved${suffix}`, productId = `prod_Reserved${suffix}`, shopId = 'gid://shopify/Shop/1';
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider) VALUES($1,$2,'Reserved fixture','email')", [ownerId, `${ownerId}@example.test`]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Reserved fixture',$3,'US')", [storeId, ownerId, shopDomain]);
    await pool.query(`INSERT INTO mulch_merchant_whop_accounts(store_id,owner_id,parent_account_id,external_id,email,country,store_country,
      shop_domain,shop_id,app_origin,account_id,state,create_request,idempotency_key)
      VALUES($1::uuid,$2,$3,'mulch-store:'||$1::text,$4,'US','US',$5,$6,'https://merchant.example.test',$7,'bound',
      jsonb_build_object('email',$4::text,'title','Mulch '||left($1::text,8),'country','US','external_id','mulch-store:'||$1::text,
        'metadata',jsonb_build_object('mulch_store_id',$1::text),'send_customer_emails',false),'mulch-merchant-whop-v1:'||$1::text)`,
    [storeId, ownerId, parentAccountId, `${ownerId}@example.test`, shopDomain, shopId, accountId]);
    await pool.query("INSERT INTO mulch_app_resources(id,store_id,kind,title,config) VALUES($1,$2,'shipping','Reserved shipping','{}')", [shippingResourceId, storeId]);
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,tax_code_id,
      tax_mode,allowed_variants,shipping_resource_id,shipping_version,expires_at,approved_by,enabled)
      VALUES($1,$2,$3,$4,$5,$6,$7,'txcd_fixture','exclusive',ARRAY['gid://shopify/ProductVariant/1'],$8,1,
      clock_timestamp()+interval '1 hour',$3,true)`, [reviewId, storeId, ownerId, shopDomain, shopId, accountId, productId, shippingResourceId]);
    await pool.query("INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country) VALUES($1,$2,$3,$4,'US')", [storeId, ownerId, shopDomain, `${ownerId}@example.test`]);
    return { storeId, ownerId, shopId, shopDomain, parentAccountId, accountId, productId, reviewId, shippingResourceId, shippingVersion: 1 };
  }
  const approve = async (m, options = {}) => policy.approve({ ...m, operations: ['one_time'], mode: 'verification',
    approvalReference: `original-proof-${randomUUID()}`, approvedBy: m.ownerId, expiresAt: await clock('1 hour'),
    maxGrossMinor: '200', maxPayments: 1, ...options });
  async function payment(m, operation = 'one_time') {
    const attemptId = randomUUID();
    await pool.query(`INSERT INTO mulch_fee_attempts(id,store_id,command_key,request_hash,order_reference,policy_version,status,gross_minor)
      VALUES($1,$2,$3,$4,$3,'fixture-policy','prepared',200)`, [attemptId, m.storeId, randomUUID(), randomBytes(32).toString('hex')]);
    return { ...m, attemptId, operation, grossMinor: '200' };
  }
  const receipts = async () => (await pool.query('SELECT * FROM mulch_merchant_payment_reservations ORDER BY attempt_id')).rows;
  async function readOnly(input) {
    const client = await pool.connect(), queries = [];
    const observed = { query: (sql, values) => {
      queries.push(sql); assert.match(sql.trim(), /^(SELECT|WITH)\b/i, 'Original proof must only read');
      assert.doesNotMatch(sql, /\b(INSERT\s+INTO|UPDATE\s+mulch_|DELETE\s+FROM)\b/i);
      return client.query(sql, values);
    } };
    const originalOnly = createPaymentAuthorization({ pool: {
      query: () => assert.fail('Use the supplied locked transaction client'),
      connect: () => assert.fail('Never open a new charge transaction')
    } });
    try {
      await client.query('BEGIN READ ONLY');
      await originalOnly.assertReserved(input, observed);
      assert.ok(queries.length > 0);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  try {
    assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^16\./);
    for (const file of ['../../server/migrations/000_auth.sql', '../../server/migrations/001_entitlements.sql', '../migrations/001_fee_ledger.sql',
      '../../server/migrations/002_app.sql', '../../server/migrations/005_merchant_whop_onboarding.sql', '../../server/migrations/006_shopper_checkout.sql']) await migrate(file);
    await t.test('missing authorization schema denies original proof without creating any reservation', async () => {
      const m = await merchant(), input = await payment(m);
      await assert.rejects(policy.assertReserved(input), { code: 'payment_authorization_schema_unavailable' });
    });
    await migrate('../../server/migrations/030_merchant_payment_authorizations.sql');
    await t.test('expired original grant permits exact receipt proof only; new charges and recharges still deny', async () => {
      const m = await merchant(); await approve(m, { expiresAt: await clock('2 seconds') });
      const input = await payment(m); let financialCalls = 0;
      await policy.withPayment(input, () => financialCalls++);
      const before = await receipts();
      await pool.query('SELECT pg_sleep(2.1)');
      await readOnly(input);
      await readOnly({ storeId: input.storeId, attemptId: input.attemptId, grossMinor: input.grossMinor });
      await assert.rejects(policy.assertAllowed(input), { code: 'payment_authorization_expired' });
      await assert.rejects(policy.withPayment(input, () => financialCalls++), { code: 'payment_authorization_expired' });
      await assert.rejects(policy.withPayment(await payment(m), () => financialCalls++), { code: 'payment_authorization_expired' });
      assert.equal(financialCalls, 1); assert.deepEqual(await receipts(), before);
      const status = await policy.status(m.storeId); assert.equal(status.reservedGrossMinor, '200'); assert.equal(status.reservedPayments, 1);
    });
    await t.test('revocation and replacement grant never move the original receipt or authorize another charge', async () => {
      const m = await merchant(), granted = await approve(m), input = await payment(m);
      await policy.withPayment(input, () => undefined); await policy.revoke({ storeId: m.storeId, grantId: granted.grantId });
      const before = await receipts(); await readOnly(input);
      await denied(policy.assertAllowed(input));
      await denied(policy.withPayment(await payment(m), () => assert.fail('Revoked grant cannot charge')));
      const replacement = await approve(m); assert.notEqual(replacement.grantId, granted.grantId);
      await readOnly(input);
      await denied(policy.withPayment(input, () => assert.fail('Original attempt cannot change grants')));
      assert.deepEqual(await receipts(), before);
      assert.equal((await policy.status(m.storeId)).reservedPayments, 0, 'Replacement has no reservations');
    });
    await t.test('current review and shipping changes are irrelevant to exact immutable already-paid proof', async () => {
      const m = await merchant(); await approve(m); const input = await payment(m);
      await policy.withPayment(input, () => undefined); const before = await receipts();
      await pool.query('UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE id=$1', [m.reviewId]);
      await pool.query('UPDATE mulch_app_resources SET version=2 WHERE id=$1', [m.shippingResourceId]);
      await readOnly(input);
      await denied(policy.assertAllowed(input));
      await denied(policy.withPayment(await payment(m), () => assert.fail('Current review still gates new charges')));
      assert.deepEqual(await receipts(), before);
    });
    await t.test('absent receipt and every supplied original amount, store, operation or immutable binding mismatch deny', async () => {
      const m = await merchant(); await approve(m); const input = await payment(m);
      await policy.withPayment(input, () => undefined); const before = await receipts();
      const changes = [{ attemptId: randomUUID() }, { storeId: randomUUID() }, { grossMinor: '201' },
        { operation: 'subscription' }, { operation: 'upsell' }, { operation: 'retention' },
        { ownerId: randomUUID() }, { shopId: 'gid://shopify/Shop/2' }, { shopDomain: 'different.myshopify.com' },
        { parentAccountId: 'biz_DifferentParent' }, { accountId: 'biz_DifferentChild' }, { productId: 'prod_Different' },
        { reviewId: randomUUID() }, { shippingResourceId: randomUUID() }, { shippingResourceId: null }, { shippingVersion: 2 }, { shippingVersion: null }];
      for (const change of changes) await denied(readOnly({ ...input, ...change }));
      await readOnly(input); assert.deepEqual(await receipts(), before);
    });
    await t.test('retention requires original subscription scope even if a schema-valid retention-only receipt exists', async () => {
      const m = await merchant(), granted = await approve(m, { operations: ['retention'] });
      const input = await payment(m, 'retention');
      // The migration accepts retention membership; the policy must additionally require subscription.
      await pool.query(`INSERT INTO mulch_merchant_payment_reservations(attempt_id,grant_id,store_id,operation,gross_minor)
        VALUES($1,$2,$3,'retention',200)`, [input.attemptId, granted.grantId, m.storeId]);
      const before = await receipts();
      await denied(readOnly(input));
      const { operation, ...minimal } = input; await denied(readOnly(minimal));
      assert.deepEqual(await receipts(), before);
      const allowed = await merchant(); await approve(allowed, { operations: ['subscription', 'retention'] });
      const retained = await payment(allowed, 'retention'); await policy.withPayment(retained, () => undefined); await readOnly(retained);
    });
    await t.test('missing migration marker or immutable reservation trigger denies existing proof', async () => {
      const m = await merchant(); await approve(m); const input = await payment(m); await policy.withPayment(input, () => undefined);
      const before = await receipts();
      for (const [remove, restore] of [
        ['DELETE FROM mulch_schema_migrations WHERE version=30', 'INSERT INTO mulch_schema_migrations(version) VALUES(30)'],
        ['ALTER TABLE mulch_merchant_payment_reservations DISABLE TRIGGER mulch_payment_reservation_immutable', 'ALTER TABLE mulch_merchant_payment_reservations ENABLE TRIGGER mulch_payment_reservation_immutable']]) {
        await pool.query(remove);
        try { await assert.rejects(readOnly(input), { code: 'payment_authorization_schema_unavailable' }); }
        finally { await pool.query(restore); }
      }
      assert.deepEqual(await receipts(), before); await readOnly(input);
    });
  } finally { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
});

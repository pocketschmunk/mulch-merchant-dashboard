import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Models } from '../src/models.js';
import { createSandboxSales } from '../src/sandbox-sales.js';
import { createSandboxCartFees } from '../src/sandbox-cart-fees.js';
import { POLICY_VERSION } from '../src/fees.js';
import { createApp } from '../src/app.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';
import { fakeAuth, fakeEntitlements, CSRF } from './api-fixtures.mjs';

const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const SHOP = 'mulch-integration-test.myshopify.com';
const SHOP_ID = 'gid://shopify/Shop/84411351291';
const ROOT = 'biz_ErfFBxmtTYn871';
const hash = value => createHash('sha256').update(value).digest('hex');
const iso = value => new Date(value).toISOString();
const API_ENV = Object.freeze({
  MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', MULCH_SANDBOX_MERCHANT_CART_ENABLED: 'yes',
  MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',
  APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false',
  MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_BILLING_ACCOUNT_ID: ROOT, MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: ROOT,
  MULCH_SANDBOX_CUSTOMER_API_KEY: 'synthetic-offline-sales-api-key',
  MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_syntheticOfflineParentSales0000',
  MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET: 'ws_syntheticOfflineChildSales0000',
  SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: SHOP,
  MULCH_SHOPIFY_CLIENT_ID: 'synthetic-offline-sales-client', MULCH_SHOPIFY_CLIENT_SECRET: 'synthetic-offline-sales-secret',
  MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 23).toString('base64'),
});
const ago = days => iso(Date.now() - days * 86400000);
const major = minor => `${BigInt(minor) / 100n}.${(BigInt(minor) % 100n).toString().padStart(2, '0')}`;
const emptySummary = { capturedCount: 0, testOrderCount: 0, pendingCount: 0, reviewCount: 0, capturedGrossMinor: '0', expectedFeeMinor: '0', collectedFeeMinor: '0' };
const itemKeys = ['id', 'createdAt', 'state', 'paymentId', 'paidAt', 'grossMinor', 'expectedFeeMinor', 'collectedFeeMinor', 'basisPoints', 'feeStatus', 'shopifyOrderId', 'shopifyOrderName', 'orderStatus', 'reviewRequired'].sort();
function quote(gross = '3295') {
  return { version: 1, currencyCode: 'USD', ready: true, taxesIncluded: true,
    subtotal: major(gross), shipping: '0.00', tax: '0.00', total: major(gross), totalDiscounts: '0.00',
    lines: [{ variantId: 'gid://shopify/ProductVariant/1001', productId: 'gid://shopify/Product/101', title: 'Offline TEST fixture', quantity: 1,
      originalUnitPrice: major(gross), discountedTotal: major(gross), requiresShipping: false, taxable: false, taxLines: [] }],
    shippingLine: null, shippingOptions: [], taxLines: [], discountCodes: [], destination: null,
    _native: { offline: true, privateMapping: 'SECRET_NATIVE_MAPPING' } };
}
function orderProof(id, gross = '3295', patch = {}) {
  return { id, name: `Sandbox order ${id.split('/').at(-1)}`, test: true, shop: SHOP, shopId: SHOP_ID,
    currencyCode: 'USD', total: major(gross), displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
    customer: { email: 'SECRET_CUSTOMER_EMAIL', address: 'SECRET_CUSTOMER_ADDRESS' },
    privateValue: 'SECRET_ARBITRARY_ORDER_BODY', ...patch };
}

// Every result below comes from disposable PostgreSQL and the actual migrations.
// No provider transports, live database fallback, credentials or schema bypasses.
async function fixture(t) {
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE, 'yes');
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const { Pool } = await import('pg');
  const schema = `sandbox_sales_fixture_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: url.href, max: 4, options: `-c search_path=${schema}` });
  t.after(async () => { try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); } });
  await pool.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql',
    '../migrations/002_app.sql', '../migrations/003_shopify.sql', '../migrations/004_sandbox_customer_checkout.sql',
    '../migrations/005_sandbox_cart_checkout.sql', '../migrations/006_sandbox_merchant_onboarding.sql', '../migrations/007_sandbox_cart_fees.sql']) {
    await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  const owner = randomUUID(), foreignOwner = randomUUID(), id = randomUUID(), entitlement = randomUUID();
  const child = `biz_offlineChild${id.replaceAll('-', '')}`;
  const row = { id, owner_id: owner, shop_domain: SHOP };
  for (const [user, email] of [[owner, 'main@mulchcheckout.com'], [foreignOwner, 'foreign@example.test']]) {
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,'Offline fixture','email',now())", [user, email]);
  }
  await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline sales fixture',$3,'US')", [id, owner, SHOP]);
  await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,
    provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
    VALUES($1,$2,'mem_offlineSales','mber_offlineSales','user_offlineSales','biz_offlineSubscription','plan_offlineSubscription',
      'pay_offlineSubscription','premium','active',true,$3,now()+interval '1 day',now(),now()+interval '1 hour')`, [entitlement, owner, id]);
  await pool.query('INSERT INTO mulch_app_consents(id,store_id,user_id,policy_version) VALUES($1,$2,$3,$4)', [randomUUID(), id, owner, POLICY_VERSION]);
  async function bind(account = child) {
    const create = { email: 'main@mulchcheckout.com', title: `Mulch ${id.slice(0, 8)}`, country: 'us', external_id: `mulch-store:${id}`,
      metadata: { mulch_store_id: id }, send_customer_emails: false };
    await pool.query(`INSERT INTO mulch_sandbox_merchant_accounts(store_id,owner_id,parent_account_id,external_id,email,country,shop_domain,shop_id,
      account_id,state,create_request,idempotency_key,evidence,last_checked_at)
      VALUES($1,$2,$3,$4,'main@mulchcheckout.com','us',$5,$6,$7,'bound',$8::jsonb,$9,'{}'::jsonb,now())`,
    [id, owner, ROOT, create.external_id, SHOP, SHOP_ID, account, JSON.stringify(create), `mulch-sandbox-merchant-v1:${id}`]);
  }
  await bind();
  async function feeStore() {
    await pool.query(`INSERT INTO mulch_sandbox_cart_fee_stores(store_id,owner_id,account_id,parent_account_id)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [id, owner, child, ROOT]);
  }
  let orderNumber = 1000;
  async function cart({ gross = '3295', createdAt = ago(1), paidAt = ago(0.5), flow = 'merchant-v1', account = child,
    cartOwner = owner, fee = false, captured = false, actual = null, issue = null, state = 'draft',
    paymentMismatch = false, proof = undefined, noQuote = false, quoteExpiresAt = iso(Date.now() + 86400000) } = {}) {
    const cartId = randomUUID(), quoteId = noQuote ? null : randomUUID(), native = quote(gross), quoteHash = noQuote ? null : hash(JSON.stringify(native));
    const orderId = state === 'order_created' || proof !== undefined ? `gid://shopify/Order/${++orderNumber}` : null;
    const nativeProof = proof === undefined ? (orderId ? orderProof(orderId, gross) : null)
      : (proof === null ? null : orderProof(orderId, gross, proof));
    const paymentId = captured || paymentMismatch || state !== 'draft' && ['payment_received', 'payment_verified', 'order_creating', 'order_created', 'order_uncertain'].includes(state)
      ? `pay_${cartId.replaceAll('-', '')}` : null;
    const verified = ['payment_verified', 'order_creating', 'order_created', 'order_uncertain'].includes(state);
    const writing = ['order_creating', 'order_created', 'order_uncertain'].includes(state);
    if (!noQuote) await pool.query(`INSERT INTO mulch_sandbox_cart_quotes(id,store_id,owner_id,quote_ciphertext,quote_hash,created_at,expires_at)
      VALUES($1,$2,$3,'SECRET_QUOTE_CIPHERTEXT',$4,$5,$6)`, [quoteId, id, cartOwner, quoteHash, iso(Date.parse(createdAt) - 1000), quoteExpiresAt]);
    await pool.query(`INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,quote_id,quote_hash,
      cart_input_ciphertext,buyer_token_hash,buyer_expires_at,account_id,payment_flow,state,created_at,payment_id,payment_verified_at,
      order_write_started_at,order_id,order_data,safe_message)
      VALUES($1,$2,$3,$4,$5,$6,$7,'SECRET_CART_CIPHERTEXT',$8,now()+interval '2 hours',$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,'SECRET_SAFE_MESSAGE')`,
    [cartId, id, cartOwner, randomUUID(), hash(`request:${cartId}`), quoteId, quoteHash, hash('SECRET_BUYER_TOKEN'), account, flow, state,
      createdAt, paymentId, verified ? paidAt : null, writing ? paidAt : null, orderId, nativeProof === null ? null : JSON.stringify(nativeProof)]);
    if (fee || captured) {
      await feeStore();
      await pool.query(`INSERT INTO mulch_sandbox_cart_fees(checkout_id,store_id,owner_id,account_id,parent_account_id,quote_id,quote_hash,
        gross_minor,tax_minor,fee_minor,basis_points,lifetime_before_minor,policy_version,payment_id,paid_at,counted_at,actual_fee_minor,collected_at,issue_code)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,$9,280,0,$10,$11,$12,$12,$13,$14,$15)`,
      [cartId, id, cartOwner, account, ROOT, quoteId, quoteHash, gross, ((BigInt(gross) * 280n + 5000n) / 10000n).toString(), POLICY_VERSION,
        captured ? (paymentMismatch ? `pay_mismatch${cartId.replaceAll('-', '')}` : paymentId) : null,
        captured ? paidAt : null, actual, actual === null ? null : paidAt, issue]);
    }
    return { id: cartId, quoteId, paymentId, orderId, native };
  }
  const models = new Models(pool, {});
  const statements = [];
  let afterOwnership = null;
  const reportPool = {
    async connect() {
      const client = await pool.connect();
      return {
        async query(sql, values) {
          statements.push(sql);
          const result = await client.query(sql, values);
          if (/^SELECT s\.\*/.test(sql)) {
            assert.equal((await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
            assert.equal((await client.query('SHOW transaction_isolation')).rows[0].transaction_isolation, 'repeatable read');
            assert.equal((await client.query('SHOW statement_timeout')).rows[0].statement_timeout, '5s');
            if (afterOwnership) { const hook = afterOwnership; afterOwnership = null; await hook(); }
          }
          return result;
        },
        release() { client.release(); },
      };
    },
  };
  const sales = createSandboxSales({ pool: reportPool, models, enabled: true });
  return { pool, row, owner, foreignOwner, child, entitlement, cart, feeStore, bind, models, sales, statements,
    afterOwnership(hook) { afterOwnership = hook; },
    attempt: async cartId => (await pool.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE id=$1', [cartId])).rows[0] };
}

async function withApi(f, work, { enabled = true, paid = true, userId = f.owner, afterFacts } = {}) {
  const statements = [];
  let merchantFactsReady;
  const merchantFacts = new Promise(resolve => { merchantFactsReady = resolve; });
  let factsHook = afterFacts;
  const pool = {
    async query(sql, values) {
      statements.push(sql);
      const result = await f.pool.query(sql, values);
      if (sql.startsWith('SELECT * FROM mulch_sandbox_merchant_accounts WHERE')) merchantFactsReady();
      return result;
    },
    async connect() {
      const client = await f.pool.connect();
      return { async query(sql, values) {
        statements.push(sql);
        const result = await client.query(sql, values);
        if (sql === 'COMMIT' && factsHook) {
          await merchantFacts;
          const hook = factsHook; factsHook = null; await hook();
        }
        return result;
      }, release() { client.release(); } };
    },
  };
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).hostname, '127.0.0.1', 'Provider networking is forbidden in this fixture.');
    networkCalls++;
    return originalFetch(url, options);
  };
  let server;
  try {
    let merchantFlowEnabled = null;
    const env = enabled ? { ...API_ENV } : { APP_ORIGIN: SANDBOX_ORIGIN, WHOP_ENVIRONMENT: 'disabled' };
    server = createApp({ pool, env, auth: fakeAuth({ id: userId, email: 'main@mulchcheckout.com', name: 'Offline sales owner' }),
      entitlements: fakeEntitlements(paid), onSandboxCartReady(cart) { merchantFlowEnabled = cart.merchantFlowEnabled; } });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    assert.equal(merchantFlowEnabled, enabled ? true : null);
    const base = `http://127.0.0.1:${server.address().port}`;
    let requests = 0;
    const request = async (path, { method = 'GET', authenticated = true } = {}) => {
      requests++;
      const response = await fetch(`${base}${path}`, { method, headers: {
        ...(authenticated ? { 'x-test-auth': 'yes' } : {}), Origin: SANDBOX_ORIGIN, 'X-CSRF-Token': CSRF,
      } });
      const text = await response.text();
      return { status: response.status, headers: response.headers, data: text ? JSON.parse(text) : null };
    };
    await work(request, statements);
    assert.equal(networkCalls, requests, 'Only explicit localhost API requests occurred; no provider refreshes.');
  } finally {
    globalThis.fetch = originalFetch;
    if (server?.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
}

function contract(result) {
  assert.deepEqual(Object.keys(result).sort(), ['environment', 'currencyCode', 'period', 'generatedAt', 'summary', 'items', 'hasMore'].sort());
  assert.equal(result.environment, 'sandbox'); assert.equal(result.currencyCode, 'USD');
  assert.equal(result.generatedAt, iso(result.generatedAt));
  assert.deepEqual(Object.keys(result.summary).sort(), Object.keys(emptySummary).sort());
  for (const item of result.items) {
    assert.deepEqual(Object.keys(item).sort(), itemKeys);
    assert.equal(item.createdAt, iso(item.createdAt));
    if (item.paidAt !== null) assert.equal(item.paidAt, iso(item.paidAt));
    for (const field of ['grossMinor', 'expectedFeeMinor', 'collectedFeeMinor']) if (item[field] !== null) assert.match(item[field], /^(0|[1-9][0-9]*)$/);
  }
  for (const field of ['capturedCount', 'testOrderCount', 'pendingCount', 'reviewCount']) assert.equal(typeof result.summary[field], 'number');
  for (const field of ['capturedGrossMinor', 'expectedFeeMinor', 'collectedFeeMinor']) assert.match(result.summary[field], /^(0|[1-9][0-9]*)$/);
  assert.doesNotMatch(JSON.stringify(result), /SECRET_|ciphertext|buyer_token|safe_message|issue_code|refunded|fulfillmentVerified|customer/);
}

test('isolated PostgreSQL sandbox sales report contract', { skip: !enabled }, async t => {
  await t.test('empty bound store remains empty without creating any fee ledger state', async t => {
    const f = await fixture(t), result = await f.sales.report(f.row);
    contract(result); assert.deepEqual(result.summary, emptySummary); assert.deepEqual(result.items, []); assert.equal(result.hasMore, false);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_fee_stores')).rows[0].n, 0);
  });

  await t.test('real reserve/capture at gross 3295 fee 92 is captured before TEST-order state and collection', async t => {
    const f = await fixture(t), c = await f.cart(), fees = createSandboxCartFees({ pool: f.pool, models: f.models });
    const binding = { store_id: f.row.id, owner_id: f.owner, account_id: f.child, parent_account_id: ROOT };
    let a = await f.attempt(c.id);
    const reserved = await fees.reserve(a, c.native, binding);
    assert.equal(reserved.gross_minor, '3295'); assert.equal(reserved.fee_minor, '92');
    let result = await f.sales.report(f.row); contract(result);
    assert.deepEqual(result.summary, { ...emptySummary, pendingCount: 1 });
    assert.equal(result.items[0].feeStatus, 'awaiting_payment'); assert.equal(result.items[0].paidAt, null);
    const paidAt = iso(Date.now() - 1000), paymentId = `pay_${c.id.replaceAll('-', '')}`;
    await f.pool.query(`UPDATE mulch_sandbox_cart_checkouts SET payment_id=$2,pay_started_at=clock_timestamp()-interval '5 seconds',
      pay_request_id=$3,state='payment_received' WHERE id=$1`, [c.id, paymentId, randomUUID()]);
    a = await f.attempt(c.id);
    const proof = { id: paymentId, amount: '32.95', currencyCode: 'USD', paidAt, environment: 'sandbox' };
    await fees.capture(a, proof, null);
    result = await f.sales.report(f.row); contract(result);
    assert.deepEqual(result.summary, { ...emptySummary, capturedCount: 1, capturedGrossMinor: '3295', expectedFeeMinor: '92' });
    assert.equal(result.items[0].state, 'payment_received'); assert.equal(result.items[0].feeStatus, 'pending');
    assert.equal(result.items[0].orderStatus, 'pending'); assert.equal(result.items[0].paidAt, paidAt);
    await fees.capture(a, proof, { amountMinor: '91', collectedAt: paidAt });
    result = await f.sales.report(f.row);
    assert.equal(result.summary.collectedFeeMinor, '91'); assert.equal(result.summary.reviewCount, 1);
    assert.equal(result.items[0].collectedFeeMinor, '91'); assert.equal(result.items[0].feeStatus, 'review_required');
    await fees.capture(a, proof, { amountMinor: '92', collectedAt: paidAt });
    await f.pool.query(`UPDATE mulch_sandbox_cart_checkouts SET state='order_created',payment_verified_at=clock_timestamp(),
      order_write_started_at=clock_timestamp(),order_id=$2,order_data=$3::jsonb WHERE id=$1`,
    [c.id, 'gid://shopify/Order/19079357989115', JSON.stringify(orderProof('gid://shopify/Order/19079357989115'))]);
    result = await f.sales.report(f.row); contract(result);
    assert.deepEqual(result.summary, { ...emptySummary, capturedCount: 1, testOrderCount: 1, capturedGrossMinor: '3295', expectedFeeMinor: '92', collectedFeeMinor: '92' });
    assert.equal(result.items[0].orderStatus, 'created'); assert.equal(result.items[0].feeStatus, 'collected');
    assert.equal(result.items[0].shopifyOrderName, 'Sandbox order 19079357989115');
  });

  await t.test('unpaid preparations, uncollected captures, actual mismatches and issue codes stay distinct', async t => {
    const f = await fixture(t);
    const draft = await f.cart({ noQuote: true }), reserved = await f.cart({ fee: true, state: 'checkout_ready' });
    const pending = await f.cart({ captured: true, state: 'payment_received' });
    const collected = await f.cart({ captured: true, actual: '92', state: 'payment_verified' });
    const mismatch = await f.cart({ captured: true, actual: '91', state: 'payment_verified' });
    const issue = await f.cart({ captured: true, actual: '92', issue: 'synthetic_issue', state: 'payment_verified' });
    const blocked = await f.cart({ state: 'blocked' }), uncertain = await f.cart({ state: 'order_uncertain' });
    const result = await f.sales.report(f.row); contract(result);
    const byId = new Map(result.items.map(item => [item.id, item]));
    assert.deepEqual(result.summary, { capturedCount: 4, testOrderCount: 0, pendingCount: 4, reviewCount: 4,
      capturedGrossMinor: '13180', expectedFeeMinor: '368', collectedFeeMinor: '275' });
    assert.equal(byId.get(draft.id).feeStatus, 'not_requested'); assert.equal(byId.get(draft.id).grossMinor, null);
    assert.equal(byId.get(reserved.id).feeStatus, 'awaiting_payment'); assert.equal(byId.get(reserved.id).expectedFeeMinor, '92');
    assert.equal(byId.get(pending.id).feeStatus, 'pending'); assert.equal(byId.get(collected.id).feeStatus, 'collected');
    for (const c of [mismatch, issue]) assert.equal(byId.get(c.id).feeStatus, 'review_required');
    for (const c of [blocked, uncertain]) assert.equal(byId.get(c.id).orderStatus, 'review_required');
  });

  await t.test('root/legacy/foreign-child/foreign-owner/redacted carts and out-of-period rows are excluded', async t => {
    const f = await fixture(t), included = await f.cart({ captured: true, actual: '92', state: 'order_created' });
    await f.cart({ flow: 'parent-v1', account: ROOT }); await f.cart({ flow: 'parent-v1' });
    await f.cart({ account: 'biz_foreignChild' }); await f.cart({ cartOwner: f.foreignOwner });
    await f.cart({ createdAt: ago(31) }); await f.cart({ captured: true, createdAt: ago(1), paidAt: ago(31) });
    const redacted = await f.cart({ captured: true, actual: '92', state: 'order_created' });
    await f.pool.query(`UPDATE mulch_sandbox_cart_checkouts SET redacted_at=clock_timestamp(),cart_input_ciphertext=NULL,purchase_url=NULL,
      order_data='{"test":true,"redacted":true}'::jsonb WHERE id=$1`, [redacted.id]);
    const quoteRedacted = await f.cart();
    await f.pool.query("UPDATE mulch_sandbox_cart_quotes SET redacted_at=clock_timestamp(),quote_ciphertext='redacted' WHERE id=$1", [quoteRedacted.quoteId]);
    const result = await f.sales.report(f.row); contract(result);
    assert.deepEqual(result.items.map(item => item.id), [included.id]); assert.equal(result.summary.capturedCount, 1);
    assert.equal(await f.sales.report({ ...f.row, shop_domain: 'foreign.myshopify.com' }), null);
    await assert.rejects(f.sales.report({ ...f.row, owner_id: f.foreignOwner }), { code: 'not_found', status: 404 });
    await f.pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.entitlement]);
    await assert.rejects(f.sales.report(f.row), { code: 'not_found', status: 404 });
  });

  await t.test('each exact period uses payment time for captures, preparation time for unpaid rows, never count time', async t => {
    const f = await fixture(t);
    for (const age of [1, 10, 50, 200, 400]) {
      await f.cart({ createdAt: ago(age) });
      await f.cart({ captured: true, createdAt: ago(500), paidAt: ago(age) });
    }
    for (const [period, count] of [['7d', 1], ['30d', 2], ['90d', 3], ['365d', 4]]) {
      const result = await f.sales.report(f.row, period); contract(result);
      assert.equal(result.period, period); assert.equal(result.summary.capturedCount, count); assert.equal(result.summary.pendingCount, count);
      assert.equal(result.summary.capturedGrossMinor, (BigInt(count) * 3295n).toString());
    }
    const count = f.statements.length;
    await assert.rejects(f.sales.report(f.row, 'constructor'), { code: 'invalid_input' }); assert.equal(f.statements.length, count);
  });

  await t.test('current bound child is required; blocked and replacement bindings do not read old-child carts', async t => {
    const f = await fixture(t); await f.cart({ captured: true, actual: '92', state: 'order_created' });
    await f.pool.query("UPDATE mulch_sandbox_merchant_accounts SET state='blocked' WHERE store_id=$1", [f.row.id]);
    assert.deepEqual((await f.sales.report(f.row)).summary, emptySummary);
    await f.pool.query("UPDATE mulch_sandbox_merchant_accounts SET state='bound' WHERE store_id=$1", [f.row.id]);
    assert.equal((await f.sales.report(f.row)).summary.capturedCount, 1);
    await assert.rejects(f.pool.query("UPDATE mulch_sandbox_merchant_accounts SET shop_id='gid://shopify/Shop/123' WHERE store_id=$1", [f.row.id]), { code: '23514' });
    await assert.rejects(f.pool.query("UPDATE mulch_sandbox_cart_fee_stores SET account_id='biz_foreignChild' WHERE store_id=$1", [f.row.id]), { code: '23514' });
    await f.pool.query('DELETE FROM mulch_sandbox_merchant_accounts WHERE store_id=$1', [f.row.id]);
    await f.bind('biz_replacementChild');
    assert.deepEqual((await f.sales.report(f.row)).summary, emptySummary);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_checkouts')).rows[0].n, 1);
  });

  await t.test('payment receipt mismatch and changed fee/quote binding cannot count or expose requested amounts as paid', async t => {
    const f = await fixture(t), mismatch = await f.cart({ captured: true, actual: '92', paymentMismatch: true, state: 'payment_verified' });
    const changed = await f.cart({ captured: true, actual: '92', state: 'payment_received' });
    await f.pool.query('UPDATE mulch_sandbox_cart_checkouts SET quote_hash=$2 WHERE id=$1', [changed.id, 'f'.repeat(64)]);
    const result = await f.sales.report(f.row); contract(result);
    assert.deepEqual(result.summary, { ...emptySummary, pendingCount: 2, reviewCount: 2 });
    for (const item of result.items) { assert.equal(item.paidAt, null); assert.equal(item.feeStatus, 'review_required'); assert.equal(item.orderStatus, 'review_required'); }
    const byId = new Map(result.items.map(item => [item.id, item]));
    assert.equal(byId.get(mismatch.id).grossMinor, '3295'); assert.equal(byId.get(mismatch.id).collectedFeeMinor, '92');
    assert.equal(byId.get(changed.id).grossMinor, null); assert.equal(byId.get(changed.id).expectedFeeMinor, null); assert.equal(byId.get(changed.id).collectedFeeMinor, null);
  });

  await t.test('missing/malformed TEST order proof or unpaid/fee-pending order claims never report order creation', async t => {
    const f = await fixture(t);
    const pending = await f.cart({ captured: true, actual: '92', state: 'order_creating' });
    for (const proof of [{ id: null }, { id: 'gid://shopify/Order/999999' }, { test: 'true' }, { test: true, currencyCode: 'EUR' },
      { total: null }, { total: 32.95 }, { total: '32.950' }, { total: '32.94' }, { shop: 'foreign.myshopify.com' }, { shopId: 'gid://shopify/Shop/123' }]) {
      await f.cart({ captured: true, actual: '92', state: 'order_created', proof });
    }
    await f.cart({ state: 'order_created', fee: true });
    await f.cart({ captured: true, state: 'order_created' });
    const result = await f.sales.report(f.row); contract(result);
    assert.equal(result.summary.testOrderCount, 0); assert.equal(result.summary.reviewCount, 12);
    for (const item of result.items) {
      assert.equal(item.shopifyOrderId, null); assert.equal(item.shopifyOrderName, null);
      assert.equal(item.orderStatus, item.id === pending.id ? 'pending' : 'review_required');
    }
  });

  await t.test('order names are read only from the proven bounded stored name, never invented or leaked', async t => {
    const f = await fixture(t);
    const named = await f.cart({ captured: true, actual: '92', state: 'order_created', proof: { name: '#TEST-1001' } });
    for (const name of [null, 7, '', 'x'.repeat(256), 'SECRET_\nNAME', '<SECRET_NAME>']) {
      await f.cart({ captured: true, actual: '92', state: 'order_created', proof: { name } });
    }
    const result = await f.sales.report(f.row); contract(result);
    for (const item of result.items) assert.equal(item.shopifyOrderName, item.id === named.id ? '#TEST-1001' : null);
    assert.equal(result.summary.testOrderCount, 7);
  });

  await t.test('101 records paginate to 100 while totals cover all rows and ordering breaks timestamp ties by id', async t => {
    const f = await fixture(t), ids = [], paidAt = ago(0.5);
    for (let i = 0; i < 101; i++) ids.push((await f.cart({ captured: true, actual: '92', state: 'order_created', paidAt })).id);
    const result = await f.sales.report(f.row); contract(result);
    assert.equal(result.items.length, 100); assert.equal(result.hasMore, true);
    assert.deepEqual(result.items.map(item => item.id), ids.sort().reverse().slice(0, 100));
    assert.deepEqual(result.summary, { capturedCount: 101, testOrderCount: 101, pendingCount: 0, reviewCount: 0,
      capturedGrossMinor: '332795', expectedFeeMinor: '9292', collectedFeeMinor: '9292' });
    const newest = await f.cart({ createdAt: ago(0.1) });
    const next = await f.sales.report(f.row); assert.equal(next.items[0].id, newest.id); assert.equal(next.summary.pendingCount, 1);
  });

  await t.test('transaction is read-only with finite local timeout and one consistent ownership/totals/page snapshot', async t => {
    const f = await fixture(t); await f.cart({ captured: true, actual: '92', state: 'order_created' });
    const before = (await f.pool.query(`SELECT (SELECT count(*) FROM mulch_sandbox_cart_fees)::int AS fees,
      (SELECT count(*) FROM mulch_app_audit)::int AS audit,(SELECT count(*) FROM mulch_fee_attempts)::int AS production`)).rows[0];
    f.afterOwnership(async () => { await f.cart({ captured: true, actual: '92', state: 'order_created' }); });
    const first = await f.sales.report(f.row); assert.equal(first.summary.capturedCount, 1); assert.equal(first.items.length, 1);
    const second = await f.sales.report(f.row); assert.equal(second.summary.capturedCount, 2); assert.equal(second.items.length, 2);
    assert.equal(f.statements[0], 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.equal(f.statements[1], "SET LOCAL statement_timeout='5s'");
    assert.equal(f.statements.at(-1), 'COMMIT');
    for (const sql of f.statements) {
      assert.match(sql, /^(BEGIN|SET LOCAL|SELECT|WITH|COMMIT|ROLLBACK)/);
      assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP)\b|quote_ciphertext|cart_input_ciphertext|buyer_token_hash|purchase_url|safe_message/);
      assert.doesNotMatch(sql, /SELECT\s+(?:c|f|q|m|fs)\.\*/);
    }
    const after = (await f.pool.query(`SELECT (SELECT count(*) FROM mulch_sandbox_cart_fees)::int AS fees,
      (SELECT count(*) FROM mulch_app_audit)::int AS audit,(SELECT count(*) FROM mulch_fee_attempts)::int AS production`)).rows[0];
    assert.equal(after.fees, before.fees + 1); assert.equal(after.audit, before.audit); assert.equal(after.production, 0);
  });

  await t.test('disabled report never connects; real SQL failures become fixed safe errors and release the connection', async t => {
    const f = await fixture(t), count = f.statements.length;
    assert.equal(await createSandboxSales({ pool: f.pool, models: f.models, enabled: false }).report(f.row), null);
    assert.equal(f.statements.length, count);
    await f.pool.query('DROP TABLE mulch_sandbox_cart_fees');
    await assert.rejects(f.sales.report(f.row), error => {
      assert.equal(error.code, 'sandbox_sales_unavailable'); assert.equal(error.status, 503);
      assert.equal(error.message, 'The sandbox sales report is unavailable.');
      assert.equal(error.details, undefined); assert.equal(error.cause, undefined); return true;
    });
    assert.equal(f.statements.at(-1), 'ROLLBACK');
    assert.equal((await f.pool.query('SELECT 1 AS alive')).rows[0].alive, 1);
  });

  await t.test('actual collected totals retain exact decimal strings beyond JavaScript safe integers', async t => {
    const f = await fixture(t);
    for (let i = 0; i < 2; i++) await f.cart({ captured: true, actual: '9223372036854775807', state: 'payment_verified' });
    const result = await f.sales.report(f.row); contract(result);
    assert.equal(result.summary.collectedFeeMinor, '18446744073709551614');
    assert.equal(result.summary.capturedGrossMinor, '6590'); assert.equal(result.summary.expectedFeeMinor, '184');
    assert.equal(result.summary.reviewCount, 2);
    for (const item of result.items) assert.equal(item.collectedFeeMinor, '9223372036854775807');
  });

  await t.test('actual enabled API returns the owned report/bootstrap and enforces authentication, paid access, owner, period and GET-only gates', async t => {
    const f = await fixture(t), c = await f.cart({ captured: true, actual: '92', state: 'order_created' });
    const path = `/api/stores/${f.row.id}/sandbox-sales`;
    const setupPath = `/api/stores/${f.row.id}/setup-check`;
    await withApi(f, async (request, statements) => {
      let response = await request(path); assert.equal(response.status, 200); contract(response.data);
      assert.equal(response.data.summary.capturedGrossMinor, '3295'); assert.equal(response.data.summary.testOrderCount, 1);
      response = await request(`${path}?period=7d`); assert.equal(response.status, 200); assert.equal(response.data.period, '7d');
      response = await request(`/api/stores/${f.row.id}/bootstrap`); assert.equal(response.status, 200);
      contract(response.data.sandboxSales); assert.equal(response.data.sandboxSales.summary.testOrderCount, 1);
      response = await request(setupPath); assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Object.keys(response.data).sort(), ['checks', 'storeId']);
      assert.equal(response.data.storeId, f.row.id);
      const sandboxChecks = response.data.checks.filter(item => item.id.startsWith('sandbox-'));
      assert.deepEqual(sandboxChecks.map(item => [item.id, item.status]), [
        ['sandbox-capture', 'verified'], ['sandbox-fees', 'verified'], ['sandbox-order', 'verified'],
      ]);
      for (const item of response.data.checks) assert.deepEqual(Object.keys(item).sort(), ['detail', 'id', 'label', 'status']);
      for (const id of ['payments', 'review', 'runtime', 'ai-mcp']) assert.equal(response.data.checks.find(item => item.id === id).status, 'blocked');
      const serialized = JSON.stringify(response.data);
      assert.doesNotMatch(serialized, /SECRET_|ciphertext|buyer_token|customer|"items"|"summary"|"native"|paymentId|shopifyOrderId|account_id/);
      for (const privateValue of [f.owner, f.child, c.id, c.quoteId, c.paymentId, c.orderId]) assert.equal(serialized.includes(privateValue), false);
      for (const query of ['period=bad', 'period=', 'period=7d&period=30d', 'period=7d&extra=1', 'customer=SECRET']) {
        response = await request(`${path}?${query}`); assert.equal(response.status, 400);
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) assert.equal((await request(path, { method })).status, 404);
      for (const query of ['period=30d', 'period=7d', 'period=', 'period=30d&period=30d', 'storeId=foreign', 'customer=SECRET', 'extra=1']) {
        const reports = statements.filter(sql => sql.startsWith('WITH scoped AS')).length;
        response = await request(`${setupPath}?${query}`); assert.equal(response.status, 400);
        assert.equal(response.data.error, 'invalid_input'); assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(statements.filter(sql => sql.startsWith('WITH scoped AS')).length, reports);
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) assert.equal((await request(setupPath, { method })).status, 404);
      const count = statements.length;
      assert.equal((await request(path, { authenticated: false })).status, 401); assert.equal(statements.length, count);
      response = await request(setupPath, { authenticated: false }); assert.equal(response.status, 401);
      assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.equal(statements.length, count);
      assert.equal((await request(`/api/stores/${randomUUID()}/sandbox-sales`)).status, 404);
      assert.equal((await request(`/api/stores/${randomUUID()}/setup-check`)).status, 404);
      assert.equal((await request(`${path}/extra`)).status, 404);
      assert.equal((await request(`${setupPath}/extra`)).status, 404);
      assert.equal((await request(`/api/stores/${f.row.id}/analytics`)).data.analytics.revenueMinor, '0');
      assert.deepEqual((await request(`/api/stores/${f.row.id}/orders`)).data.items, []);
    });
    await withApi(f, async (request, statements) => {
      assert.equal((await request(path)).status, 402); assert.equal(statements.length, 0);
      const response = await request(setupPath); assert.equal(response.status, 402);
      assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.equal(statements.length, 0);
    }, { paid: false });
    await withApi(f, async (request, statements) => {
      assert.equal((await request(path)).status, 404);
      const response = await request(setupPath); assert.equal(response.status, 404);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(Object.hasOwn(response.data, 'checks'), false);
      assert.equal(statements.some(sql => sql.startsWith('WITH scoped AS')), false);
    }, { userId: f.foreignOwner });
    await f.pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.entitlement]);
    await withApi(f, async (request, statements) => {
      const response = await request(setupPath); assert.equal(response.status, 404);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(Object.hasOwn(response.data, 'checks'), false);
      assert.equal(statements.some(sql => sql.startsWith('WITH scoped AS')), false);
    });
  });

  await t.test('setup-check rechecks both current lease deadlines after successful sandbox facts before responding', async t => {
    for (const deadline of ['verification_expires_at', 'paid_until']) await t.test(deadline, async t => {
      const f = await fixture(t); await f.cart({ captured: true, actual: '92', state: 'order_created' });
      let factsRead = false;
      await withApi(f, async (request, statements) => {
        const response = await request(`/api/stores/${f.row.id}/setup-check`);
        assert.equal(factsRead, true); assert.equal(response.status, 404);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(Object.keys(response.data).sort(), ['error', 'message']);
        assert.equal(response.data.error, 'not_found');
        assert.doesNotMatch(JSON.stringify(response.data), /SECRET_|sandbox-capture|sandbox-fees|sandbox-order|checks|storeId/);
        assert.equal(statements.filter(sql => sql.startsWith('WITH scoped AS')).length, 1);
        assert.match(statements.at(-1), /^SELECT s\.\*/);
      }, { afterFacts: async () => {
        factsRead = true;
        await f.pool.query(`UPDATE mulch_entitlements SET ${deadline}=clock_timestamp()-interval '1 second' WHERE id=$1`, [f.entitlement]);
      } });
    });
  });

  await t.test('production-off API omits optional report and never queries sandbox sales tables', async t => {
    const f = await fixture(t); await f.cart({ captured: true, actual: '92', state: 'order_created' });
    await withApi(f, async (request, statements) => {
      assert.equal((await request(`/api/stores/${f.row.id}/sandbox-sales`)).status, 404);
      const bootstrap = await request(`/api/stores/${f.row.id}/bootstrap`); assert.equal(bootstrap.status, 200);
      assert.equal(Object.hasOwn(bootstrap.data, 'sandboxSales'), false);
      assert.equal(bootstrap.data.analytics.revenueMinor, '0');
      const setup = await request(`/api/stores/${f.row.id}/setup-check`); assert.equal(setup.status, 200);
      assert.equal(setup.data.storeId, f.row.id); assert.equal(setup.headers.get('cache-control'), 'private, no-store');
      assert.equal(setup.data.checks.some(item => item.id.startsWith('sandbox-')), false);
      for (const id of ['payments', 'review', 'runtime']) assert.equal(setup.data.checks.find(item => item.id === id).status, 'blocked');
      assert.deepEqual((await request(`/api/stores/${f.row.id}/orders`)).data.items, []);
      for (const sql of statements) assert.doesNotMatch(sql, /mulch_sandbox_(cart|merchant)/);
    }, { enabled: false });
  });
});
